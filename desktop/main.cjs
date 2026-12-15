const { app, BrowserWindow, dialog, Menu, Tray, WebContentsView, ipcMain, nativeTheme, net, protocol, session, shell } = require("electron");
const path = require("node:path");
const crypto = require("node:crypto");
const { initializeDesktopEdition } = require('./desktop-edition.cjs');
const desktopEdition = initializeDesktopEdition(app, require('./package.json'));
const { smokeUserDataPath, productName, edition } = desktopEdition;
const { acquireDesktopInstance } = require("./single-instance.cjs");
const desktopInstance = acquireDesktopInstance(app);
if (!desktopInstance.acquired) {
  // Stop evaluating this module: even top-level preferences/services must not load.
  app.exit(0);
  return;
}
let autoUpdater;
const { createUpdateInstaller } = require('./update-install.cjs');
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { createRuntimeDiagnostics } = require('./runtime-diagnostics.cjs');
const diagnostics = createRuntimeDiagnostics({ userDataPath: app.getPath('userData'), version: app.getVersion() });
let diagnosticTimer;
function recordRuntimeSample() {
  try {
    const metrics = new Map(app.getAppMetrics().map(metric => [metric.pid, metric]));
    const targets = [['main', process.pid], ['shell', mainWindow?.webContents.getOSProcessId()],
      ...[...views].filter(([, view]) => !view.webContents.isDestroyed()).map(([page, view]) => [page, view.webContents.getOSProcessId()])];
    for (const [page, pid] of targets) {
      const metric = metrics.get(pid);
      if (metric) diagnostics.record('sample', { page, workingSetKiB: metric.memory?.workingSetSize,
        privateKiB: metric.memory?.privateBytes, peakWorkingSetKiB: metric.memory?.peakWorkingSetSize, cpuPercent: metric.cpu?.percentCPUUsage });
    }
  } catch { /* Technical diagnostics cannot interrupt business work. */ }
}
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { normalizeAllowedRemoteUrl, resolveRemotePopup } = require("./remote-navigation.cjs");
const { isAllowedWorkspaceUrl } = require("./workspace-navigation.cjs");
const { createInboxServiceController, installExtensionInboxTransport } = require("./inbox-service.cjs");
const { createDesktopLifecycle, createStartupState } = require('./desktop-lifecycle.cjs');
const { createWorkspaceRecovery } = require('./workspace-recovery.cjs');
const { createRemoteViewLoader } = require('./remote-view-loader.cjs');
const { createWorkspaceErpCollector } = require('./erp-workspace-collector.cjs');
const { registerWorkspaceSystemIpc } = require('./workspace-system-ipc.cjs');
const { navigationState, navigateHistory } = require("./navigation-history.cjs");
const { cleanupRuntimeExtensionStagingSync, extensionStorageConfig, prepareRuntimeExtension, runtimeRoot } = require("./extension-runtime.cjs");
const { createInboxPopoverLifecycle } = require("./inbox-popover-lifecycle.cjs");
const { enforceWorkspaceContext, normalizeInboxRequest, normalizeWorkspaceContext } = require("./inbox-ipc.cjs");
const {
  createWorkspaceContextCoordinator,
  configurationHttpResult,
  extensionLoadFailureState,
  normalizeConfigurationResult,
} = require("./workspace-context.cjs");
const {
  PRODUCTION_FEED_CONFIG,
  createInitialUpdateState,
  createUpdateRuntime,
  normalizeReleaseUrl,
} = require("./update-runtime.cjs");
const {
  ERP_ZOOM_MIN,
  ERP_ZOOM_MAX,
  ERP_ZOOM_STEP,
  loadAppearancePreference,
  loadErpZoomPreference,
  normalizeErpZoomPercent,
  saveAppearancePreference,
  saveErpZoomPreference,
} = require("./desktop-preferences.cjs");

const SHELL_TOP_HEIGHT = 80;
const DESKTOP_ICON_PATH = path.join(__dirname, "assets", desktopEdition.iconFile);
const UPDATE_POPOVER_MIN_HEIGHT = 132;
const UPDATE_POPOVER_MAX_HEIGHT = 440;
const UPDATE_POPOVER_WIDTH = 376;
const DEV_URL = process.env.SHOPEERS_DESKTOP_DEV_URL;
const VISUAL_SMOKE = process.env.SHOPEERS_DESKTOP_VISUAL_SMOKE === "1";
const visualDimension = (name, fallback, min, max) => VISUAL_SMOKE
  ? Math.max(min, Math.min(max, Number(process.env[name]) || fallback))
  : fallback;
const views = new Map();
const attachedViews = new Set();
const tabState = {
  workspace: { id: "workspace", title: productName, status: "ready", url: DEV_URL || "" },
  erp: { id: "erp", title: "ERP", status: "idle", extension: { status: "deferred" }, url: "https://www.zhuolinkeji.cn/" },
};
let mainWindow;
let desktopLifecycle;
let lifecycleNotice = '';
const startup = createStartupState({ changed: () => { resizeViews(); publishState(); } });
let updatePopoverWindow;
let activeTab = "workspace";
const workspaceRecovery = createWorkspaceRecovery({
  getContents: () => views.get('workspace')?.webContents,
  isForeground: () => activeTab === 'workspace' && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) && !desktopLifecycle?.getState().quitting,
  onFailure: message => { setStatus('workspace', { status: 'error', error: message }); startup.fail(message); },
  onRecovered: () => { setStatus('workspace', { status: 'ready', error: null }); startup.ready(); },
});
let lastWorkspaceUrl = DEV_URL || 'shopeers://workstation/';
let inboxService;
let inboxStartup = null;
const inboxCapability = crypto.randomBytes(32).toString("base64url");
const workspaceContextCoordinator = createWorkspaceContextCoordinator();
let activeWorkspaceContext = null;
const remoteExtensions = { erp: "erp-assistant-extension" };
const remotePartitions = { erp: 'persist:erp' };
const canCreateRemoteView = () => Boolean(mainWindow && !mainWindow.isDestroyed() && !desktopLifecycle?.getState().quitting);
const remoteViewLoader = createRemoteViewLoader({
  getView: tabId => views.get(tabId), canCreate: canCreateRemoteView,
  build: tabId => buildRemoteView(tabId, remotePartitions[tabId], remoteExtensions[tabId]),
  discard: discardRemoteView,
});
let collectorCookieSession;
const workspaceErpCollector = createWorkspaceErpCollector({
  getContext: () => workspaceContextCoordinator.getCommittedContext(),
  requestInbox: input => inboxService.requestInbox(input),
  createView: async url => {
    const foreground = await remoteViewLoader.ensure('erp');
    const targetSession = foreground.webContents.session;
    if (!collectorCookieSession) {
      collectorCookieSession = targetSession;
      targetSession.cookies.on('changed', (_event, cookie) => {
        if (!/(^|\.)zhuolinkeji\.cn$/i.test(cookie.domain || '') || !/(jwt|token|session|auth|user|tenant|company|org)/i.test(cookie.name)) return;
        // Observe the change at the time it happens. A delayed login callback
        // could otherwise invalidate the executor that has just claimed.
        void workspaceErpCollector.sessionChanged().catch(() => {});
      });
    }
    const view = new WebContentsView({ webPreferences: { session: targetSession, backgroundThrottling: false, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
    view.setBounds({ x: 0, y: 0, width: 1280, height: 900 });
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const name of ['will-navigate','will-redirect']) view.webContents.on(name, (event,target) => { if (!normalizeAllowedRemoteUrl('erp', typeof target === 'string' ? target : target.url)) event.preventDefault(); });
    try { await view.webContents.loadURL(url); return view; }
    catch (error) { if (!view.webContents.isDestroyed()) view.webContents.close(); throw error; }
  },
});
let shutdownPromise = null;
let shutdownComplete = false;
let shellAppearance = loadAppearancePreference({
  userDataPath: app.getPath("userData"),
  fallback: nativeTheme.shouldUseDarkColors ? "dark" : "light",
});
const updatePopoverLifecycle = createInboxPopoverLifecycle();
let updatePopoverToggleIntentAt = 0;
let updatePopoverHeight = UPDATE_POPOVER_MIN_HEIGHT;
let updatePopoverAnchor = { x: 132, y: 4, width: 70, height: 28 };
let erpZoomPercent = loadErpZoomPreference({ userDataPath: app.getPath("userData") });
const smokeReportPath = process.env.SHOPEERS_DESKTOP_SMOKE_REPORT;
const hiddenSmoke = Boolean(smokeUserDataPath) && process.env.SHOPEERS_DESKTOP_SMOKE_HIDDEN === "1";
const smokeRequiresUpdateCheck = process.env.SHOPEERS_DESKTOP_SMOKE_REQUIRE_UPDATE_CHECK === "1";
const smokeRequiresErpV2 = process.env.SHOPEERS_DESKTOP_SMOKE_ERP_V2 === "1";
const updateSmokeReportPath = process.env.SHOPEERS_DESKTOP_UPDATE_SMOKE_REPORT;
let updateRuntime = null;
let updateState = createInitialUpdateState({ currentVersion: app.getVersion(), enabled: app.isPackaged, edition });
let updateInstallInvocationCount = 0;
let updateInstallPromise = null;
let updateInstaller = createUpdateInstaller({ executable: process.execPath, userDataPath: app.getPath('userData'), edition });
let inboxState = {
  status: "stopped",
  ownership: "none",
  port: desktopEdition.inboxPort,
  message: "ERP 收件服务尚未启动",
  flow: { status: "idle", tone: "muted", label: "等待 ERP 请求", message: "收件服务尚未启动。" },
};
let erpNavigationStartedAt = 0;

function assistantInboxState() {
  return {
    ...inboxState,
    workspaceId: activeWorkspaceContext?.workspaceId || null,
    extensionLoadState: tabState.erp.extension?.status,
    pageStatus: tabState.erp.status,
    navigationStartedAt: erpNavigationStartedAt,
  };
}

protocol.registerSchemesAsPrivileged([{
  scheme: "shopeers",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

function projectPath(...parts) {
  return app.isPackaged ? path.join(process.resourcesPath, ...parts) : path.join(__dirname, "..", ...parts);
}

function openInExternalChrome(url) {
  const candidates = process.platform === "win32" ? [
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
  ] : [];
  const chrome = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (chrome) {
    spawn(chrome, ["--new-window", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    return Promise.resolve({ browser: "chrome" });
  }
  return shell.openExternal(url).then(() => ({ browser: "default" }));
}

function setStatus(tabId, patch) {
  Object.assign(tabState[tabId], patch);
  if (tabId !== 'workspace' && patch.status) resizeViews();
  publishState();
}

function publishNavigationState(webContents) {
  if (!webContents || webContents.isDestroyed()) return;
  publishState();
}

function publicState() {
  const tabs = {};
  for (const [id, state] of Object.entries(tabState)) {
    const view = views.get(id);
    const contents = view?.webContents;
    const alive = contents && !contents.isDestroyed();
    const history = navigationState(alive ? contents : null);
    tabs[id] = {
      ...state,
      url: (alive ? contents.getURL() : '') || state.url,
      ...history,
    };
  }
  return {
    activeTab,
    tabs,
    update: { ...updateState },
    inbox: assistantInboxState(),
    updatePopoverOpen: Boolean(updatePopoverWindow && !updatePopoverWindow.isDestroyed()),
    appearance: shellAppearance,
    startup: startup.getState(),
    lifecycleNotice,
    version: app.getVersion(),
    productName,
    iconFile: desktopEdition.iconFile,
    erpZoom: { percent: erpZoomPercent, min: ERP_ZOOM_MIN, max: ERP_ZOOM_MAX, step: ERP_ZOOM_STEP },
  };
}

function publishState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const state = publicState();
  mainWindow.webContents.send("desktop:state", state);
  if (updatePopoverWindow && !updatePopoverWindow.isDestroyed() && !updatePopoverWindow.webContents.isDestroyed()) {
    updatePopoverWindow.webContents.send("desktop:update-popover-state", state);
  }
}

function reportPreferenceWriteFailure(preference, error) {
  const detail = error?.message || String(error);
  console.warn(`桌面${preference}偏好暂未保存，当前会话设置仍然有效：${detail}`);
}

function resizeViews() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  for (const [id, view] of views) {
    if (!view.webContents || view.webContents.isDestroyed()) continue;
    const shouldAttach = id === activeTab && (id === 'workspace' ? startup.getState().status === 'ready' : tabState[id].status === 'ready');
    const isAttached = attachedViews.has(id);
    if (shouldAttach && !isAttached) {
      mainWindow.contentView.addChildView(view);
      attachedViews.add(id);
    } else if (!shouldAttach && isAttached) {
      view.setVisible(false);
      mainWindow.contentView.removeChildView(view);
      attachedViews.delete(id);
    }
    if (shouldAttach) {
      const contentTop = SHELL_TOP_HEIGHT;
      view.setBounds({
        x: 0,
        y: contentTop,
        width,
        height: Math.max(0, height - contentTop),
      });
      view.setVisible(true);
    }
  }
}

function updatePopoverSnapshot() {
  const popup = updatePopoverWindow;
  return {
    open: Boolean(popup && !popup.isDestroyed()),
    visible: Boolean(popup && !popup.isDestroyed() && popup.isVisible()),
    focused: Boolean(popup && !popup.isDestroyed() && popup.isFocused()),
    generation: popup?.__updatePopoverGeneration || null,
    windowCount: BrowserWindow.getAllWindows().length,
  };
}

function focusUpdateStatus() {
  if (hiddenSmoke || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.focus();
  mainWindow.webContents.executeJavaScript("document.querySelector('#update-status')?.focus()", true).catch(() => {});
}

function normalizeUpdatePopoverAnchor(anchor) {
  const [windowWidth] = mainWindow?.getContentSize?.() || [1024];
  const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  return {
    x: Math.max(8, Math.min(windowWidth - 40, number(anchor?.x, updatePopoverAnchor.x))),
    y: Math.max(0, Math.min(36, number(anchor?.y, updatePopoverAnchor.y))),
    width: Math.max(24, Math.min(140, number(anchor?.width, updatePopoverAnchor.width))),
    height: Math.max(24, Math.min(36, number(anchor?.height, updatePopoverAnchor.height))),
  };
}

function positionUpdatePopover() {
  if (!mainWindow || mainWindow.isDestroyed() || !updatePopoverWindow || updatePopoverWindow.isDestroyed()) return;
  const [windowWidth, windowHeight] = mainWindow.getContentSize();
  const [screenX, screenY] = mainWindow.getPosition();
  const width = Math.min(UPDATE_POPOVER_WIDTH, Math.max(280, windowWidth - 24));
  const targetX = updatePopoverAnchor.x + updatePopoverAnchor.width - width;
  updatePopoverWindow.setBounds({
    x: screenX + Math.max(8, Math.min(windowWidth - width - 8, targetX)),
    y: screenY + Math.max(4, Math.min(windowHeight - updatePopoverHeight - 8, updatePopoverAnchor.y + updatePopoverAnchor.height + 4)),
    width,
    height: updatePopoverHeight,
  });
}

function closeUpdatePopover({ returnFocus = true } = {}) {
  const popup = updatePopoverWindow;
  const generation = popup?.__updatePopoverGeneration;
  updatePopoverToggleIntentAt = 0;
  updatePopoverWindow = null;
  updatePopoverLifecycle.close(generation);
  if (popup && !popup.isDestroyed()) {
    popup.removeAllListeners("blur");
    popup.close();
  }
  publishState();
  if (returnFocus) focusUpdateStatus();
  return { ok: true, open: false };
}

function openUpdatePopover(anchor) {
  updatePopoverAnchor = normalizeUpdatePopoverAnchor(anchor);
  if (updatePopoverWindow && !updatePopoverWindow.isDestroyed()) {
    closeUpdatePopover();
    return { ok: true, open: false };
  }
  updatePopoverToggleIntentAt = 0;
  updatePopoverHeight = UPDATE_POPOVER_MIN_HEIGHT;
  updatePopoverWindow = new BrowserWindow({
    parent: mainWindow,
    width: UPDATE_POPOVER_WIDTH,
    height: updatePopoverHeight,
    minWidth: 280,
    maxWidth: UPDATE_POPOVER_WIDTH,
    minHeight: UPDATE_POPOVER_MIN_HEIGHT,
    maxHeight: UPDATE_POPOVER_MAX_HEIGHT,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: true,
    skipTaskbar: true,
    show: false,
    title: productName + " 更新",
    backgroundColor: shellAppearance === "dark" ? "#18212c" : "#ffffff",
    titleBarStyle: "hidden",
    webPreferences: {
      preload: path.join(__dirname, "update-popover-preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  const popup = updatePopoverWindow;
  const generation = updatePopoverLifecycle.open();
  popup.__updatePopoverGeneration = generation;
  popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  popup.webContents.on("will-navigate", (event) => event.preventDefault());
  popup.on("blur", () => {
    setTimeout(() => {
      if (updatePopoverWindow !== popup || !updatePopoverLifecycle.isCurrent(generation) || popup.isDestroyed() || popup.isFocused()) return;
      if (Date.now() - updatePopoverToggleIntentAt < 300) return;
      closeUpdatePopover();
    }, 50);
  });
  popup.on("closed", () => {
    if (updatePopoverWindow === popup && updatePopoverLifecycle.isCurrent(generation)) {
      updatePopoverLifecycle.close(generation);
      updatePopoverWindow = null;
      publishState();
      focusUpdateStatus();
    }
  });
  popup.webContents.on("did-finish-load", () => {
    if (updatePopoverWindow !== popup || !updatePopoverLifecycle.isCurrent(generation) || popup.isDestroyed()) return;
    positionUpdatePopover();
    popup.webContents.send("desktop:update-popover-state", publicState());
    if (!hiddenSmoke) {
      popup.show();
      popup.focus();
    }
  });
  popup.loadFile(path.join(__dirname, "update-popover.html"), { query: { appearance: shellAppearance } });
  positionUpdatePopover();
  publishState();
  return { ok: true, open: true };
}

async function shutdownDesktop() {
  clearInterval(diagnosticTimer);
  diagnostics.record('shutdown', { page: 'main' });
  remoteViewLoader.stop();
  workspaceErpCollector.dispose();
  desktopLifecycle?.dispose();
  workspaceRecovery.dispose();
  startup.dispose();
  updateRuntime?.stop();

  const service = inboxService;
  inboxService = null;
  await service?.stop({ wait: true });

  const updatePopup = updatePopoverWindow;
  updatePopoverWindow = null;
  if (updatePopup && !updatePopup.isDestroyed()) updatePopup.destroy();

  for (const [tabId, view] of views) {
    if (attachedViews.has(tabId) && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.contentView.removeChildView(view); } catch (_) { /* already detached */ }
    }
    if (!view.webContents.isDestroyed()) view.webContents.destroy();
  }
  attachedViews.clear();
  views.clear();
  cleanupRuntimeExtensionStagingSync({ userDataPath: app.getPath("userData") });
}

async function runErpIndicatorSmoke() {
  const before = BrowserWindow.getAllWindows().length;
  const dom = await mainWindow.webContents.executeJavaScript(`(() => {
    const indicator = document.querySelector('#inbox-status');
    for (const type of ['pointerdown', 'click', 'mouseenter', 'focus', 'keydown', 'mouseleave'])
      indicator.dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { key: 'Enter', bubbles: true }) : new Event(type, { bubbles: true }));
    return { passive: indicator.tagName === 'DIV' && indicator.tabIndex === -1,
      noTooltip: !indicator.title && !indicator.hasAttribute('aria-haspopup') && !indicator.hasAttribute('aria-expanded'),
      noPanel: !document.querySelector('#erp-status-hint, #erp-ready-notice'), tone: indicator.dataset.status };
  })()`);
  await new Promise(resolve => setTimeout(resolve, 200));
  const windowCount = BrowserWindow.getAllWindows().length;
  return { ok: dom.passive && dom.noTooltip && dom.noPanel && windowCount === before, ...dom, windowCount };
}

async function runUpdatePopoverDomClickSmoke() {
  if (hiddenSmoke) return { ok: null, skipped: true, reason: "Hidden QA does not validate native popup visibility or focus." };
  const trace = [];
  const waitFor = async (predicate, timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return Boolean(predicate());
  };
  const record = (action, extra = {}) => trace.push({ action, ...extra, ...updatePopoverSnapshot(), stateOpen: publicState().updatePopoverOpen });
  const clickStatus = (delayAfterPointerDown = 0) => mainWindow.webContents.executeJavaScript(`(async () => {
    const button = document.querySelector("#update-status");
    if (!button) return { ok: false, error: "#update-status not found" };
    button.focus();
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    if (${delayAfterPointerDown} > 0) await new Promise((resolve) => setTimeout(resolve, ${delayAfterPointerDown}));
    button.click();
    return { ok: true };
  })()`, true);

  const staleOpen = openUpdatePopover({ x: 118, y: 4, width: 70, height: 28 });
  record("stale-open", { result: staleOpen });
  const staleClose = closeUpdatePopover({ returnFocus: false });
  record("stale-close-before-load", { result: staleClose });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const staleClosed = !updatePopoverSnapshot().open;

  const firstClick = await clickStatus();
  record("dom-first-click", { ipc: firstClick });
  const firstShown = await waitFor(() => updatePopoverSnapshot().visible);
  record("dom-first-shown", { firstShown });
  updatePopoverWindow?.blur();
  record("dom-before-second-click-after-blur");
  const secondClick = await clickStatus(75);
  record("dom-second-click", { ipc: secondClick });
  await new Promise((resolve) => setTimeout(resolve, 650));
  const final = updatePopoverSnapshot();
  record("dom-final", { final });
  closeUpdatePopover({ returnFocus: false });
  return {
    ok: staleClosed && firstShown && !final.open && !final.visible && final.windowCount <= 1,
    staleClosed,
    firstShown,
    final,
    trace,
  };
}

async function setActiveTab(tabId) {
  if (!Object.hasOwn(tabState, tabId)) return { ok: false, error: "未知标签" };
  activeTab = tabId;
  workspaceRecovery.pause();
  resizeViews();
  publishState();
  restoreWorkspaceSurface();
  if (tabId !== 'workspace') {
    try {
      await remoteViewLoader.ensure(tabId);
      // Initialization may finish after the user has selected another tab.
      // resizeViews always follows the current selection, never this request.
      resizeViews();
      publishState();
    } catch (error) {
      if (canCreateRemoteView()) setStatus(tabId, { status: 'error', error: error.message });
      return { ok: false, error: error.message };
    }
  }
  return { ok: true };
}

function discardRemoteView(tabId) {
  const view = views.get(tabId);
  if (!view) return;
  const targetSession = view.webContents.isDestroyed() ? null : view.webContents.session;
  if (attachedViews.delete(tabId) && mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view);
  if (!view.webContents.isDestroyed()) view.webContents.close();
  const extensionId = tabState[tabId].extension?.id;
  if (extensionId) {
    targetSession?.extensions.removeExtension(extensionId);
    const { id, ...extension } = tabState[tabId].extension;
    tabState[tabId].extension = extension;
  }
  views.delete(tabId);
  workspaceContextCoordinator.forget(tabId);
}

function restoreWorkspaceSurface() {
  if (activeTab !== 'workspace' || (startup.getState().status !== 'ready' && !workspaceRecovery.needsRecovery())) return;
  resizeViews();
  workspaceRecovery.check();
}

function retryWorkspace() {
  workspaceRecovery.reset();
  const contents = views.get('workspace')?.webContents;
  startup.start();
  if (!contents || contents.isDestroyed()) {
    const previous = views.get('workspace');
    if (previous && attachedViews.has('workspace')) {
      mainWindow.contentView.removeChildView(previous);
      attachedViews.delete('workspace');
    }
    createWorkspaceView(lastWorkspaceUrl);
  } else {
    const current = contents.getURL();
    const target = isAllowedWorkspaceUrl(current, DEV_URL || '') ? current : lastWorkspaceUrl;
    contents.loadURL(target).catch(error => startup.fail(`工作站加载失败：${error.message}。请重试。`));
  }
  return { ok: true };
}

function hardenSession(targetSession) {
  targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  targetSession.setPermissionCheckHandler(() => false);
}

async function buildRemoteView(tabId, partition, extensionDirectory) {
  setStatus(tabId, { status: 'loading', error: null, extension: { status: 'loading' } });
  const tabSession = session.fromPartition(partition, { cache: true });
  hardenSession(tabSession);
  if (tabId === 'erp') installExtensionInboxTransport(tabSession, () => inboxService);
  const view = new WebContentsView({
    webPreferences: {
      session: tabSession,
      // ERP collection and connection heartbeats continue when another
      // workspace tab is selected or the workstation is in the tray.
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  views.set(tabId, view);
  resizeViews();
  if (tabId === 'erp') view.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (!isMainFrame) return;
    erpNavigationStartedAt = Date.now();
    inboxState = { ...inboxState, latestExtension: null };
    publishState();
  });
  if (tabId === "erp") view.webContents.setZoomFactor(erpZoomPercent / 100);

  view.webContents.setWindowOpenHandler(({ url }) => {
    const decision = resolveRemotePopup(tabId, url);
    if (decision.action === "navigate") {
      setImmediate(() => navigateRemoteView(tabId, decision.url, "新窗口"));
    } else {
      setStatus(tabId, { notice: `已阻止站外新窗口：${url}` });
    }
    return { action: "deny" };
  });
  view.webContents.on("will-navigate", (event, target) => {
    const url = typeof target === "string" ? target : target.url;
    const normalized = normalizeAllowedRemoteUrl(tabId, url);
    if (!normalized) {
      event.preventDefault();
      setStatus(tabId, { blockedUrl: url, notice: `已阻止站外跳转：${url}` });
    } else if (normalized !== url) {
      event.preventDefault();
      setImmediate(() => navigateRemoteView(tabId, normalized, "安全跳转"));
    }
  });
  view.webContents.on("will-redirect", (event, target) => {
    const url = typeof target === "string" ? target : target.url;
    const normalized = normalizeAllowedRemoteUrl(tabId, url);
    if (!normalized) {
      event.preventDefault();
      setStatus(tabId, { blockedUrl: url, notice: `已阻止站外登录跳转：${url}` });
    } else if (normalized !== url) {
      event.preventDefault();
      setImmediate(() => navigateRemoteView(tabId, normalized, "登录跳转"));
    }
  });
  view.webContents.on("did-navigate", (_event, url) => {
    setStatus(tabId, { status: "ready", url, error: null, notice: null });
  });
  view.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) setStatus(tabId, { status: "ready", url, error: null, notice: null });
  });
  view.webContents.on("did-stop-loading", () => publishNavigationState(view.webContents));
  view.webContents.on("did-finish-load", () => {
    if (tabId === "erp") view.webContents.setZoomFactor(erpZoomPercent / 100);
  });
  view.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) {
      setStatus(tabId, { status: "error", url: validatedURL, error: `页面加载失败：${errorDescription} (${errorCode})` });
    }
  });
  view.webContents.on("render-process-gone", (_event, details) => {
    diagnostics.record('render-process-gone', { page: tabId, reason: details.reason, exitCode: details.exitCode });
    setStatus(tabId, { status: "error", error: `内置页面进程已退出：${details.reason}` });
  });

  await loadExtension(tabId, tabSession, extensionDirectory);
  if (desktopLifecycle?.getState().quitting || view.webContents.isDestroyed()) return view;
  navigateRemoteView(tabId, tabState[tabId].url, "初始页面");
  return view;
}

function navigateRemoteView(tabId, rawUrl, source = "地址栏") {
  const url = normalizeAllowedRemoteUrl(tabId, rawUrl);
  const view = views.get(tabId);
  if (!url || !view) return { ok: false, error: "只允许当前标签的受控站内地址" };
  setStatus(tabId, { status: "loading", url, error: null, notice: `${source}正在加载` });
  view.webContents.loadURL(url).catch((error) => {
    setStatus(tabId, { status: "error", url, error: `页面无法打开：${error.message}`, notice: null });
  });
  return { ok: true, url };
}

async function loadExtension(tabId, tabSession, extensionDirectory) {
  const extension = { status: "loading", path: extensionDirectory, message: null };
  setStatus(tabId, { extension });
  let nextExtension;
  try {
    const runtimeDirectory = await prepareRuntimeExtension({
      sourceDirectory: projectPath("integrations", extensionDirectory),
      port: inboxState.port,
      runtimeId: tabId,
      userDataPath: app.getPath("userData"),
    });
    if (!canCreateRemoteView()) throw new Error('工作站正在退出。');
    const loaded = await tabSession.extensions.loadExtension(runtimeDirectory, { allowFileAccess: true });
    if (!canCreateRemoteView()) throw new Error('工作站正在退出。');
    nextExtension = { ...extension, status: "loaded", id: loaded.id, name: loaded.name, path: runtimeDirectory };
    setStatus(tabId, { extension: nextExtension });
    // Join the same queue as workspace changes. Resolve both context and
    // targets inside it so a cold/late page never installs stale credentials.
    const result = await workspaceContextCoordinator.configureCurrent(extensionTargets, configureExtensionTarget);
    activeWorkspaceContext = workspaceContextCoordinator.getCommittedContext();
    if (!result.ok || !result.committedContext) throw new Error('工作区安全配置尚未就绪，请返回工作站后重试。');
  } catch (error) {
    if (nextExtension) {
      workspaceContextCoordinator.forget(tabId);
      activeWorkspaceContext = workspaceContextCoordinator.getCommittedContext();
      setStatus(tabId, { extension: extensionLoadFailureState(extension, nextExtension, error) });
    } else {
      setStatus(tabId, { extension: extensionLoadFailureState(extension, null, error) });
    }
    throw error;
  }
}

async function configureExtensionStorage(tabId, tabSession, extensionId, context) {
  if (!canCreateRemoteView()) throw new Error('工作站正在退出。');
  if (!tabSession || !extensionId || !context?.workspaceId) throw new Error("缺少受控工作区上下文，扩展收件配置已拒绝。");
  const popupPath = tabId === "erp" ? "popup/popup.html" : "popup.html";
  const configWindow = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      session: tabSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  try {
    await configWindow.loadURL(`chrome-extension://${extensionId}/${popupPath}`);
    const serialized = JSON.stringify(extensionStorageConfig({
      port: inboxState.port,
      capability: inboxCapability,
      workspaceId: context.workspaceId,
    }));
    const configured = await configWindow.webContents.executeJavaScript(
      `(async () => { await chrome.storage.local.set(${serialized}); return true; })()`,
      true,
    );
    if (configured !== true) throw new Error("扩展安全收件配置未确认写入。");
  } finally {
    if (!configWindow.isDestroyed()) configWindow.destroy();
  }
}

function extensionTargets() {
  return ["erp"].map((tabId) => {
    const extension = tabState[tabId].extension;
    const view = views.get(tabId);
    if (!extension?.id && (!view || extension?.status === 'loading')) return { tabId, deferred: true };
    return {
      tabId,
      extension,
      extensionId: extension?.id,
      session: view?.webContents?.session,
    };
  });
}

async function configureExtensionTarget(target, targetContext) {
  try {
    await configureExtensionStorage(target.tabId, target.session, target.extensionId, targetContext);
    setStatus(target.tabId, { extension: { ...target.extension, status: "loaded", message: null } });
  } catch (error) {
    setStatus(target.tabId, { extension: { ...target.extension, status: "failed", message: `安全收件配置失败：${error.message}` } });
    throw error;
  }
}

async function configureLoadedExtensions(context) {
  if (activeWorkspaceContext?.workspaceId && activeWorkspaceContext.workspaceId !== context.workspaceId) await workspaceErpCollector.stop('workspace_changed');
  const result = await workspaceContextCoordinator.apply(context, extensionTargets, configureExtensionTarget);
  if (result.ok) activeWorkspaceContext = result.committedContext;
  else activeWorkspaceContext = workspaceContextCoordinator.getCommittedContext();
  return normalizeConfigurationResult(result);
}

function createWorkspaceView(url) {
  setStatus("workspace", { status: "loading", url, error: null });
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, "workspace-preload.cjs"),
      additionalArguments: [`--shopeers-version=${app.getVersion()}`, `--shopeers-appearance=${shellAppearance}`, `--shopeers-edition=${edition}`],
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  views.set("workspace", view);
  view.webContents.on("did-start-navigation", (_event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame && isAllowedWorkspaceUrl(url, DEV_URL || '')) {
      if (!_isInPlace) { workspaceRecovery.reset(); startup.start(); }
      setStatus("workspace", { status: "loading", url, error: null, notice: null });
    }
  });
  const blockDisallowedNavigation = (event, targetUrl) => {
    if (isAllowedWorkspaceUrl(targetUrl, DEV_URL || "")) return;
    event.preventDefault();
    setStatus("workspace", { status: "error", blockedUrl: targetUrl, error: "已阻止工作站主框架跳转到非受控地址。" });
  };
  view.webContents.on("will-navigate", (event, targetUrl) => blockDisallowedNavigation(event, targetUrl));
  view.webContents.on("will-redirect", (event, targetUrl) => blockDisallowedNavigation(event, targetUrl));
  view.webContents.on("did-navigate", (_event, url) => {
    // did-navigate is already a main-frame-only event (no isMainFrame argument).
    if (isAllowedWorkspaceUrl(url, DEV_URL || '')) lastWorkspaceUrl = url;
    setStatus("workspace", { status: "ready", url, error: null, notice: null });
  });
  view.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) {
      if (isAllowedWorkspaceUrl(url, DEV_URL || '')) lastWorkspaceUrl = url;
      setStatus("workspace", { status: "ready", url, error: null, notice: null });
    }
  });
  view.webContents.on("did-stop-loading", () => publishNavigationState(view.webContents));
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://127.0.0.1") || url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  view.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) {
      setStatus("workspace", { status: "error", url: validatedURL, error: `工作站加载失败：${errorDescription}` });
      startup.fail(`工作站加载失败：${errorDescription}。请重试或退出。`);
    }
  });
  view.webContents.on('render-process-gone', (_event, details) => {
    diagnostics.record('render-process-gone', { page: 'workspace', reason: details.reason, exitCode: details.exitCode });
    workspaceRecovery.pause();
    setStatus('workspace', { status: 'error', error: '工作站进程已退出' });
    startup.fail('工作站进程已退出，请重试恢复页面。');
  });
  view.webContents.on('destroyed', () => {
    if (views.get('workspace') !== view || desktopLifecycle?.getState().quitting) return;
    workspaceRecovery.pause();
    setStatus('workspace', { status: 'error', error: '工作站页面已关闭' });
    startup.fail('工作站页面已关闭，请重试恢复页面。');
  });
  view.webContents.on('unresponsive', () => {
    diagnostics.record('unresponsive', { page: 'workspace' });
    recordRuntimeSample();
    if (activeTab === 'workspace' && startup.getState().status === 'ready') workspaceRecovery.check();
  });
  view.webContents.loadURL(url).then(() => setStatus("workspace", { status: "ready", url })).catch((error) => {
    setStatus("workspace", { status: "error", error: error.message });
  });
}

async function requestJson(pathname, options = {}) {
  if (!inboxService) throw Object.assign(new Error('本机收件服务尚未就绪，请稍后重试。'), { code: 'INBOX_SERVICE_UNAVAILABLE', status: 503 });
  return inboxService.requestInbox({ route: pathname, method: options.method || 'GET',
    query: options.query, body: options.body ?? null });
}

async function runErpV2SmokeFixture() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const requestId = `DESKTOP-SMOKE-${suffix}`;
  const platformSku = `DESKTOP-SKU-${suffix}`;
  const platformSkc = `DESKTOP-SKC-${suffix}`;
  const warehouseSku = `DESKTOP-WH-${suffix}`;
  const ledgerId = `DESKTOP-LEDGER-${suffix}`;
  const workspaceId = "workspace-default";
  const extensionConfiguration = await configureLoadedExtensions({ workspaceId, memberId: "desktop-smoke-member", visibility: "workspace" });
  const extensionConfigurationResponse = configurationHttpResult(extensionConfiguration);
  if (extensionConfigurationResponse.status !== 200) throw new Error(`Packaged smoke 扩展安全配置失败：${extensionConfigurationResponse.failures.join(",") || "没有可确认的已加载扩展"}`);
  await Promise.all(['erp'].map(tabId => remoteViewLoader.ensure(tabId)));
  const selectionStatusProbe = await requestJson("/selection/v1/status");
  const requestedAt = new Date().toISOString();
  const expectedSkus = [{ platformSku, platformSkc, warehouseSku }];
  await requestJson("/erp/v1/requests", {
    method: "POST",
    body: {
      request: {
        id: requestId,
        workspaceId,
        ledgerId,
        ledgerPeriod: "2026-08",
        requestedAt,
        platformSkcs: [{ platformSkc }],
      },
      expectedSkus,
    },
  });
  const deliveryCapturedAt = new Date(Date.now() + 100).toISOString();
  const bridgePath = tabState.erp.extension?.path && path.join(tabState.erp.extension.path, "src", "shopeers-bridge.js");
  if (!bridgePath || !fs.existsSync(bridgePath)) throw new Error("Packaged smoke 找不到 ERP 运行时 bridge。");
  const requestContextPath = tabState.erp.extension?.path && path.join(tabState.erp.extension.path, "src", "request-context.js");
  if (!requestContextPath || !fs.existsSync(requestContextPath)) throw new Error("Packaged smoke 找不到 ERP 请求上下文模块。");
  const listeners = new Map();
  let runtimeMessageHandler = null;
  const storage = new Map();
  storage.set("shopeersErpInboxBaseUrl", `http://127.0.0.1:${inboxState.port}`);
  storage.set("shopeersErpInboxCapability", inboxCapability);
  storage.set("shopeersErpWorkspaceId", workspaceId);
  const localStorage = {
    getItem: (key) => storage.get(String(key)) ?? null,
    setItem: (key, value) => storage.set(String(key), String(value)),
    removeItem: (key) => storage.delete(String(key)),
  };
  const windowMock = {
    localStorage,
    dispatchEvent: () => true,
    location: { href: "https://www.zhuolinkeji.cn/view/system/purchaseOrderModule/purchasingManagement.html" },
    addEventListener: (type, listener) => listeners.set(type, listener),
    setTimeout,
    clearTimeout,
  };
  const chromeMock = {
    storage: { local: {
      get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, storage.get(key)])),
      set: async (values) => { for (const [key, value] of Object.entries(values || {})) storage.set(key, value); },
      remove: async (keys) => { for (const key of (Array.isArray(keys) ? keys : [])) storage.delete(key); },
    } },
    runtime: {
      onMessage: { addListener: (listener) => { runtimeMessageHandler = listener; } },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      getManifest: () => JSON.parse(fs.readFileSync(path.join(tabState.erp.extension.path, "manifest.json"), "utf8")),
      lastError: null,
      sendMessage: (message, callback) => {
        if (typeof runtimeMessageHandler !== "function") {
          callback?.({ ok: false, status: "failed", message: "后台未就绪" });
          return;
        }
        let responded = false;
        const sendResponse = (value) => { responded = true; callback?.(value); };
        Promise.resolve(runtimeMessageHandler(message, {
          tab: { url: windowMock.location.href },
          frameId: 0,
        }, sendResponse)).then((keepAlive) => {
          if (keepAlive !== true && !responded) sendResponse({ ok: false, status: "failed", message: "后台无响应" });
        }).catch((error) => sendResponse({ ok: false, status: "failed", message: error.message }));
      },
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
  };
  const context = vm.createContext({
    __SHOPEERS_ERP_BACKGROUND_TEST__: true,
    window: windowMock,
    localStorage,
    document: { body: null, documentElement: { dataset: {} }, getElementById: () => null },
    navigator: {
      userAgent: "Lworkstation packaged smoke",
      locks: {
        request: async (_name, _options, callback) => callback({ name: "packaged-smoke-lock" }),
      },
    },
    URL,
    AbortController,
    TextEncoder,
    crypto: crypto.webcrypto,
    chrome: chromeMock,
    fetch: (url, options) => net.fetch(url, options),
    console,
    setTimeout,
    clearTimeout,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
    },
  });
  vm.runInContext(fs.readFileSync(requestContextPath, "utf8"), context, { filename: requestContextPath });
  const backgroundPath = tabState.erp.extension?.path && path.join(tabState.erp.extension.path, "src", "background.js");
  if (!backgroundPath || !fs.existsSync(backgroundPath)) throw new Error("Packaged smoke 找不到 ERP 运行时后台模块。");
  vm.runInContext(fs.readFileSync(backgroundPath, "utf8"), context, { filename: backgroundPath });
  vm.runInContext(fs.readFileSync(bridgePath, "utf8"), context, { filename: bridgePath });
  const bridge = context.window.ShopeersErpDeliveryBridge;
  if (!bridge || typeof bridge.submit !== "function") throw new Error("ERP 运行时 bridge 未加载提交接口。");
  const preview = await bridge.previewContext({ querySkcs: [platformSkc], queryCapturedAt: deliveryCapturedAt });
  if (!preview?.ok || preview.requestId !== requestId) throw new Error(`Packaged smoke 未绑定原登记请求：${preview?.code || preview?.message || "无响应"}`);
  const checkpoint = await bridge.collectionCheckpoint({
    action: "save", requestId: preview.requestId, requestSnapshot: preview.requestSnapshot,
    filters: { sku: platformSkc }, queryCapturedAt: deliveryCapturedAt, completedTargets: [],
  });
  if (!checkpoint?.ok || !checkpoint.checkpoint?.resultDeliveryId) throw new Error(`Packaged smoke 未保存采集检查点：${checkpoint?.code || checkpoint?.message || "无响应"}`);
  const deliveryResult = await bridge.submit({
      resultDeliveryId: checkpoint.checkpoint.resultDeliveryId,
      requestId,
      ledgerId,
      workspaceId,
      expectedSkus,
      querySkcs: [platformSkc],
      queryCapturedAt: deliveryCapturedAt,
      registeredBefore: deliveryCapturedAt,
      results: [{
        platformSkc,
        warehouseSku,
        mappings: [{ platformSku, platformSkc }],
        name: "桌面 v2 烟测商品",
        unitCost: 5.5,
        totalQty: 2,
        totalPrice: 11,
        selectedRecordIds: [`RECORD-${suffix}`],
      }],
      meta: { requestId, ledgerId, workspaceId, expectedSkus, querySkcs: [platformSkc], queryCapturedAt: deliveryCapturedAt, registeredBefore: deliveryCapturedAt, sourceFormat: "desktop-packaged-smoke", evidenceComplete: true },
      warehouseEvidence: {
        formatVersion: 2,
        warehouses: [{
          warehouseSku,
          evidenceComplete: true,
          purchaseRecords: [{
            recordId: `RECORD-${suffix}`,
            warehouseSku,
            productName: "桌面 v2 烟测商品",
            quantity: 2,
            unitPrice: 5.5,
            totalPrice: 11,
            purchaseDate: "2026-07-15",
            eligible: true,
            selectedForPreview: true,
          }],
          excludedRecords: [],
          sourceWarnings: [],
        }],
        excludedOrders: [],
        excludedDetails: [],
        detailFailures: [],
        mappingFailures: [],
      },
    });
  if (!deliveryResult?.ok || deliveryResult.requestId !== requestId || deliveryResult.ledgerId !== ledgerId) throw new Error(`Packaged smoke 原请求回传失败：${deliveryResult?.code || deliveryResult?.message || "登记范围不一致"}`);
  const deadline = Date.now() + 15000;
  let status;
  do {
    await new Promise((resolve) => setTimeout(resolve, 250));
    status = await requestJson("/erp/v1/status");
  } while (status.latestBatch?.requestId !== requestId && Date.now() < deadline);
  while (status.latestBatch?.status !== "acknowledged" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    status = await requestJson("/erp/v1/status");
  }
  return {
    ok: status.latestBatch?.requestId === requestId && status.latestBatch?.status === "acknowledged",
    requestId,
    transport: "runtime-extension-bridge",
    delivery: deliveryResult,
    selectionStatusProbe: {
      ok: selectionStatusProbe?.ok === true,
      application: selectionStatusProbe?.application || null,
    },
    status,
  };
}

async function writeUpdateSmokeReport() {
  if (!updateSmokeReportPath) return;
  const phase = process.env.SHOPEERS_DESKTOP_UPDATE_SMOKE_PHASE || "postpone";
  const trace = [];
  const record = (action, extra = {}) => {
    trace.push({ action, at: Date.now(), state: updateRuntime?.snapshot() || { ...updateState }, ...extra });
    fs.writeFileSync(updateSmokeReportPath, JSON.stringify({ completed: false, phase, trace }, null, 2), "utf8");
  };
  const waitForState = async (predicate, timeout = 45000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const state = updateRuntime?.snapshot() || updateState;
      if (predicate(state)) return state;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return updateRuntime?.snapshot() || updateState;
  };

  const startup = await waitForState((state) => ["error", "available", "current"].includes(state.status));
  record("startup-check-settled");
  let retryCheck = null;
  if (startup.status === "error") {
    retryCheck = await checkForDesktopUpdates();
    record("manual-check-retry", { result: retryCheck });
  }
  const available = await waitForState((state) => state.status === "available");
  record("available-held");
  await new Promise((resolve) => setTimeout(resolve, 350));
  record("before-explicit-download");

  let canceled = null;
  let firstDownloadResult = null;
  if (phase === "postpone") {
    const firstDownload = downloadDesktopUpdate();
    record("first-download-requested");
    const progressing = await waitForState((state) => state.status === "downloading" && state.progress > 0);
    record("first-download-progress", { progress: progressing.progress });
    canceled = cancelDesktopUpdate();
    record("first-download-cancel", { result: canceled });
    firstDownloadResult = await firstDownload;
    await waitForState((state) => state.status === "canceled");
    record("first-download-canceled", { result: firstDownloadResult });
  }

  const downloadResult = await downloadDesktopUpdate();
  const downloaded = await waitForState((state) => state.status === "downloaded", 90000);
  record("download-complete", { result: downloadResult });
  let postponeResult = null;
  let installResult = null;
  const installCountBeforeAction = updateInstallInvocationCount;
  if (phase === "postpone") {
    postponeResult = postponeDesktopUpdate();
    record("postpone", { result: postponeResult });
  } else {
    installResult = await installDownloadedUpdate();
    record("explicit-install", { result: installResult });
  }

  const report = {
    ok: available.status === "available"
      && downloaded.status === "downloaded"
      && (phase !== "postpone" || (canceled?.ok && firstDownloadResult?.canceled && postponeResult?.ok && updateInstallInvocationCount === 0))
      && (phase !== "install" || (installResult?.installInvoked && updateInstallInvocationCount === 1)),
    phase,
    packaged: app.isPackaged,
    currentVersion: app.getVersion(),
    feedUrl: updateRuntime?.feedUrl || null,
    updaterOptions: {
      autoDownload: autoUpdater.autoDownload,
      autoInstallOnAppQuit: autoUpdater.autoInstallOnAppQuit,
      allowPrerelease: autoUpdater.allowPrerelease,
      channel: autoUpdater.channel,
      disableDifferentialDownload: autoUpdater.disableDifferentialDownload,
    },
    smokeCache: {
      electron: app.getPath("cache"),
      localAppData: process.env.LOCALAPPDATA || null,
    },
    startupStatus: startup.status,
    retryCheck,
    availableHeldMs: 350,
    canceled,
    firstDownloadResult,
    downloadResult,
    postponeResult,
    installResult,
    installCountBeforeAction,
    installInvocationCount: updateInstallInvocationCount,
    finalState: updateRuntime?.snapshot() || updateState,
    trace,
  };
  fs.writeFileSync(updateSmokeReportPath, JSON.stringify(report, null, 2), "utf8");
  app.quit();
}

async function writeSmokeReport() {
  if (!smokeReportPath) return;
  const deadline = Date.now() + 20000;
  const workspace = views.get("workspace")?.webContents;
  while (workspace?.isLoadingMainFrame() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  while (smokeRequiresUpdateCheck && ["idle", "checking"].includes(updateState.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  let erpV2Fixture = null;
  if (smokeRequiresErpV2) {
    erpV2Fixture = await runErpV2SmokeFixture();
    await inboxService?.refresh();
  }
  const erpIndicatorSmoke = await runErpIndicatorSmoke();
  const updatePopoverDomClickSmoke = await runUpdatePopoverDomClickSmoke();
  const tabSwitches = [];
  for (const tabId of ["erp", "workspace"]) {
    await setActiveTab(tabId);
    // The ERP view is created lazily. Its initialization promise does not wait
    // for navigation, so smoke must observe readiness before checking layout.
    const contents = views.get(tabId)?.webContents;
    while (contents && !contents.isDestroyed()
      && (tabState[tabId].status !== "ready" || contents.isLoadingMainFrame())
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    resizeViews();
    tabSwitches.push({
      activeTab,
      attachedViews: [...attachedViews],
      bounds: views.get(tabId)?.getBounds() || null,
      zoomFactor: views.get(tabId)?.webContents.getZoomFactor() || null,
    });
  }
  const state = publicState();
  const extensionFileText = (extensionPath, relativePath) => {
    try { return fs.readFileSync(path.join(extensionPath, relativePath), "utf8"); } catch (_) { return ""; }
  };
  const erpBridgeText = extensionFileText(state.tabs.erp.extension?.path, path.join("src", "shopeers-bridge.js"));
  const erpBackgroundText = extensionFileText(state.tabs.erp.extension?.path, path.join("src", "background.js"));
  const isolatedViews = tabSwitches.every((entry) => entry.attachedViews.length === 1 && entry.attachedViews[0] === entry.activeTab);
  const report = {
    ok: state.tabs.workspace.status === "ready" && Boolean(state.tabs.workspace.url) && isolatedViews && erpIndicatorSmoke.ok && (hiddenSmoke ? updatePopoverDomClickSmoke.skipped : updatePopoverDomClickSmoke.ok) && (!smokeRequiresErpV2 || erpV2Fixture?.ok),
    hiddenMode: hiddenSmoke,
    visibleWindowCount: BrowserWindow.getAllWindows().filter(window => window.isVisible()).length,
    packaged: app.isPackaged,
    applicationName: app.getName(),
    executableName: path.basename(process.execPath),
    edition,
    userDataPath: app.getPath('userData'),
    sessionDataPath: app.getPath('sessionData'),
    backupDirectory: desktopEdition.backupDirectory,
    packagedResources: {
      desktopIcon: fs.existsSync(DESKTOP_ICON_PATH),
      shell: fs.existsSync(path.join(__dirname, "shell.html")),
      workspacePreload: fs.existsSync(path.join(__dirname, "workspace-preload.cjs")),
    },
    version: state.version,
    electron: process.versions.electron,
    workspace: state.tabs.workspace,
    erp: state.tabs.erp,
    update: state.update,
    updateFeedConfig: updateRuntime?.feedConfig ?? null,
    updateInstallInvocationCount,
    inbox: state.inbox,
    erpZoom: state.erpZoom,
    extensionRuntime: {
      port: inboxState.port,
      root: runtimeRoot({ userDataPath: app.getPath("userData") }),
      erpPath: state.tabs.erp.extension?.path || null,
      erpBridgeDynamic: erpBridgeText.includes(`127.0.0.1:${inboxState.port}`),
      erpBridgeHardcoded: erpBridgeText.includes("127.0.0.1:8790/erp/v1/cost-results"),
      erpStorageKey: erpBridgeText.includes("__SHOPEERS_ERP_INBOX_BASE_URL__") && erpBackgroundText.includes("shopeersErpInboxBaseUrl"),
      storageConfigured: workspaceContextCoordinator.getState(["erp"].map((tabId) => ({
        tabId,
        extensionId: tabState[tabId].extension?.id,
        session: views.get(tabId)?.webContents?.session,
      }))).storageConfigured,
    },
    erpV2Fixture,
    erpIndicatorSmoke,
    updatePopoverDomClickSmoke,
    tabSwitches,
  };
  fs.writeFileSync(smokeReportPath, JSON.stringify(report, null, 2), "utf8");
  app.quit();
}

function readUpdateSettings({ allowLoopback = false } = {}) {
  if (allowLoopback && process.env.SHOPEERS_DESKTOP_UPDATE_URL) {
    return {
      enabled: true,
      feedConfig: {
        provider: "generic",
        url: process.env.SHOPEERS_DESKTOP_UPDATE_URL,
        channel: ["beta", "rc", "beta-sidecar"].includes(process.env.SHOPEERS_DESKTOP_UPDATE_CHANNEL) ? process.env.SHOPEERS_DESKTOP_UPDATE_CHANNEL : "latest",
      },
    };
  }
  // Smoke/QA without an explicit loopback feed must never reach public updates.
  if (allowLoopback || smokeUserDataPath || smokeReportPath || VISUAL_SMOKE) return { enabled: false, feedConfig: null };
  const configPath = app.isPackaged
    ? path.join(process.resourcesPath, "update-config.json")
    : path.join(__dirname, "update-config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return { enabled: config.enabled === true, feedConfig: config };
  } catch (_) {
    return { enabled: false, feedConfig: PRODUCTION_FEED_CONFIG };
  }
}

function configureAutoUpdater() {
  // Start the local shell and workspace before loading the updater and its providers.
  const updater = require("electron-updater");
  autoUpdater = updater.autoUpdater;
  const allowLoopback = process.env.SHOPEERS_DESKTOP_UPDATE_SMOKE === "1";
  const settings = readUpdateSettings({ allowLoopback });
  updateRuntime = createUpdateRuntime({
    edition,
    updater: autoUpdater,
    CancellationToken: updater.CancellationToken,
    currentVersion: app.getVersion(),
    enabled: app.isPackaged && settings.enabled,
    feedConfig: settings.feedConfig,
    allowLoopback,
    onState: (state) => {
      updateState = state;
      publishState();
    },
  });
  updateState = updateRuntime.snapshot();
  publishState();
  if (app.isPackaged) updateRuntime.start();
}

function isUpdateSender(event) {
  return event.sender === mainWindow?.webContents || event.sender === updatePopoverWindow?.webContents;
}

function checkForDesktopUpdates() {
  return updateRuntime?.check({ silent: false }) || Promise.resolve({ ok: false, error: "更新服务尚未初始化" });
}

function downloadDesktopUpdate() {
  return updateRuntime?.download() || Promise.resolve({ ok: false, error: "更新服务尚未初始化" });
}

function cancelDesktopUpdate() {
  return updateRuntime?.cancel() || { ok: false, error: "更新服务尚未初始化" };
}

function postponeDesktopUpdate() {
  const result = updateRuntime?.postpone() || { ok: false, error: "更新服务尚未初始化" };
  if (result.ok) closeUpdatePopover();
  return result;
}

function openDesktopReleaseNotes() {
  const releaseUrl = normalizeReleaseUrl(updateState.release?.releaseUrl);
  if (!releaseUrl) return Promise.resolve({ ok: false, error: "当前没有可打开的发布说明" });
  return shell.openExternal(releaseUrl).then(() => ({ ok: true })).catch(() => ({ ok: false, error: "无法打开发布说明" }));
}

async function installDownloadedUpdate() {
  if (updateInstallPromise) return updateInstallPromise;
  if (!updateRuntime?.canInstall()) return { ok: false, error: "更新尚未下载完成" };
  updateInstallInvocationCount += 1;
  if (process.env.SHOPEERS_DESKTOP_UPDATE_SMOKE === "1") return { ok: true, installInvoked: true, smoke: true };
  updateRuntime.beginInstall();
  updateInstallPromise = (async () => {
    try {
      await updateInstaller.prepare(autoUpdater, scope => updateRuntime.beginInstall(scope === 'machine'
        ? '正在请求管理员授权，请在 Windows 授权窗口中确认' : '正在准备当前用户安装，请稍候'));
      desktopLifecycle?.beginQuit();
      closeUpdatePopover({ returnFocus: false });
      updateInstaller.record('quit-requested', { version: updateState.availableVersion });
      // The normal before-quit handler drains services and handles cleanup
      // failures; the installer waits for this exact process to finish.
      app.quit();
      return { ok: true, installInvoked: true };
    } catch (error) {
      updateRuntime.installFailed(error);
      return { ok: false, error: updateRuntime.snapshot().message };
    } finally { updateInstallPromise = null; }
  })();
  return updateInstallPromise;
}

function registerProductionFrontend() {
  const root = projectPath("frontend");
  protocol.handle("shopeers", (request) => {
    const requestPath = decodeURIComponent(new URL(request.url).pathname);
    const candidate = path.resolve(root, `.${requestPath}`);
    const relative = path.relative(root, candidate);
    const isInsideRoot = !relative.startsWith("..") && !path.isAbsolute(relative);
    const file = isInsideRoot && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : path.join(root, "index.html");
    return net.fetch(pathToFileURL(file).href);
  });
}

async function createWindow() {
  if (!DEV_URL) registerProductionFrontend();
  const workspaceUrl = DEV_URL || "shopeers://workstation/";
  tabState.workspace.url = workspaceUrl;
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: visualDimension("SHOPEERS_DESKTOP_VISUAL_WIDTH", 1440, 980, 1920),
    height: visualDimension("SHOPEERS_DESKTOP_VISUAL_HEIGHT", 960, 700, 1200),
    minWidth: 980,
    minHeight: 700,
    title: productName,
    icon: DESKTOP_ICON_PATH,
    backgroundColor: shellAppearance === "dark" ? "#121821" : "#f6f7f9",
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: shellAppearance === "dark" ? "#161c24" : "#f7f9fc",
      symbolColor: shellAppearance === "dark" ? "#d7e0ea" : "#566273",
      height: 36,
    },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  const shellReady = mainWindow.loadFile(path.join(__dirname, "shell.html"), { query: { appearance: shellAppearance } });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    diagnostics.record('render-process-gone', { page: 'shell', reason: details.reason, exitCode: details.exitCode });
  });
  desktopLifecycle = createDesktopLifecycle({ app, window: mainWindow, Tray, Menu, icon: DESKTOP_ICON_PATH, productName,
    userDataPath: app.getPath('userData'),
    canRestore: () => !hiddenSmoke,
    onHide: () => { closeUpdatePopover({ returnFocus: false }); },
    onError: message => { lifecycleNotice = message; publishState(); },
    onChanged: state => {
      const contents = views.get('workspace')?.webContents;
      if (contents && !contents.isDestroyed()) contents.send('workspace:close-behavior', state);
    },
  });
  mainWindow.on('resize', () => { resizeViews(); positionUpdatePopover(); });
  for (const event of ['restore', 'show', 'focus']) mainWindow.on(event, restoreWorkspaceSurface);
  for (const event of ['minimize', 'hide']) mainWindow.on(event, () => workspaceRecovery.pause());
  mainWindow.on('move', () => { positionUpdatePopover(); });
  mainWindow.on('closed', () => {
    closeUpdatePopover({ returnFocus: false });
    mainWindow = null;
  });
  startup.start();
  const inboxScript = app.isPackaged
    ? path.join(process.resourcesPath, "runtime", "erp-inbox-server.mjs")
    : projectPath("tools", "erp-inbox-server.mjs");
  inboxService = createInboxServiceController({
    executable: process.execPath,
    scriptPath: inboxScript,
    spoolPath: desktopEdition.spoolPath,
    port: inboxState.port,
    capability: inboxCapability,
    runAsNode: true,
    onChange: () => {
      const contents = views.get('workspace')?.webContents;
      if (contents && !contents.isDestroyed()) contents.send('workspace:inbox-changed');
    },
    onState: (state) => {
      const availabilityChanged = inboxState.status !== state.status;
      inboxState = state;
      publishState();
      if (availabilityChanged) {
        const contents = views.get('workspace')?.webContents;
        if (contents && !contents.isDestroyed()) contents.send('workspace:inbox-changed');
      }
    },
  });
  // Local navigation and the shell do not depend on the ERP port probe or child startup.
  inboxStartup = inboxService.start().finally(() => { inboxStartup = null; });
  createWorkspaceView(workspaceUrl);
  await Promise.all([inboxStartup, shellReady.then(() => {
    if (desktopLifecycle.getState().quitting || !mainWindow || mainWindow.isDestroyed()) return;
    if (!hiddenSmoke) mainWindow.show();
    desktopInstance.windowReady(hiddenSmoke ? null : mainWindow);
    resizeViews();
    publishState();
  })]);
  if (desktopLifecycle.getState().quitting || !mainWindow || mainWindow.isDestroyed()) return;
  configureAutoUpdater();
  if (updateSmokeReportPath) {
    await writeUpdateSmokeReport();
    return;
  }
  resizeViews();
  publishState();
  await writeSmokeReport();
}

registerWorkspaceSystemIpc({ ipcMain, diagnostics, getContents: () => views.get('workspace')?.webContents,
  transferDirectory: path.join(app.getPath('userData'), 'runtime', 'backup-staging'),
  getWindow: () => mainWindow, getLifecycle: () => desktopLifecycle, dialog, devUrl: DEV_URL,
  backupDirectory: desktopEdition.backupDirectory, manualBackupDirectory: edition === 'beta' ? desktopEdition.backupDirectory : undefined,
  productName, getInboxService: () => inboxService });
ipcMain.handle("desktop:get-state", () => publicState());
ipcMain.handle('desktop:startup-action', (event, action) => {
  if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
  if (action === 'quit') { desktopLifecycle?.quit(); return { ok: true }; }
  if (action === 'retry') return retryWorkspace();
  return { ok: false };
});
ipcMain.on('workspace:ready', event => {
  if (event.sender === views.get('workspace')?.webContents && event.senderFrame === event.sender.mainFrame) {
    startup.ready();
    restoreWorkspaceSurface();
  }
});
ipcMain.on('workspace:probe-result', (event, payload) => {
  if (event.sender === views.get('workspace')?.webContents && event.senderFrame === event.sender.mainFrame) workspaceRecovery.acknowledge(event.sender, payload);
});
const trustedWorkspaceFrame = event => event.sender === views.get('workspace')?.webContents && event.senderFrame === event.sender.mainFrame;
ipcMain.handle('workspace:start-erp-collection', async (event,input) => {
  if (inboxStartup) await inboxStartup;
  if (!trustedWorkspaceFrame(event)) return { ok: false, error: '仅允许工作台发起采集。' };
  try { return { ok: true, ...await workspaceErpCollector.start(input) }; }
  catch (error) { return { ok: false, error: error.message, code: error.code }; }
});
ipcMain.handle('workspace:get-erp-collection', event => trustedWorkspaceFrame(event) ? { ok: true, ...workspaceErpCollector.snapshot() } : { ok: false });
ipcMain.handle('workspace:open-erp-login', async event => {
  if (!trustedWorkspaceFrame(event)) return { ok: false };
  await remoteViewLoader.ensure('erp');
  setActiveTab('erp');
  return { ok: true };
});
ipcMain.handle("desktop:request-inbox", async (event, input) => {
  // Validate the current sender and committed workspace after any startup wait.
  if (inboxStartup) await inboxStartup;
  if (!trustedWorkspaceFrame(event)) {
    return { status: 403, body: { error: "UNTRUSTED_INBOX_SENDER", message: "仅允许工作站页面访问本机收件接口。" } };
  }
  let request;
  try {
    request = normalizeInboxRequest(input);
  } catch (error) {
    return { status: error.status || 400, body: { error: error.code || "INVALID_INBOX_REQUEST", message: error.message } };
  }
  if (request.route === "/erp/v1/workspace-context" && request.method === "POST") {
    let context;
    try {
      context = normalizeWorkspaceContext(request.body?.value);
    } catch (error) {
      return { status: error.status || 400, body: { error: error.code || "INVALID_WORKSPACE_CONTEXT", message: error.message } };
    }
    const configuration = await configureLoadedExtensions(context);
    const configurationResponse = configurationHttpResult(configuration);
    if (configurationResponse.status !== 200) return configurationResponse;
    return { status: 200, body: { ok: true, context } };
  }
  try {
    request = enforceWorkspaceContext(request, workspaceContextCoordinator.getCommittedContext());
  } catch (error) {
    return { status: error.status || 400, body: { error: error.code || "INVALID_INBOX_REQUEST", message: error.message } };
  }
  let responseBody;
  try {
    responseBody = await requestJson(request.route, {
      method: request.method,
      query: request.query,
      body: request.body?.value ?? null,
    });
  } catch (error) {
    return {
      status: Number(error.status) || 502,
      body: { error: error.code || "INBOX_REQUEST_FAILED", message: error.message || "本机收件请求失败。" },
    };
  }
  return { status: 200, body: responseBody };
});
ipcMain.handle('desktop:toggle-accounting', event => {
  if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
  const workspace = views.get('workspace')?.webContents;
  if (!workspace || workspace.isDestroyed()) return { ok: false };
  workspace.send('workspace:toggle-accounting');
  return { ok: true };
});
ipcMain.handle("desktop:switch-tab", (_event, tabId) => setActiveTab(tabId));
ipcMain.on("desktop:update-popover-toggle-intent", (event) => {
  if (event.sender !== mainWindow?.webContents) return;
  updatePopoverToggleIntentAt = Date.now();
});
ipcMain.handle("desktop:toggle-update-popover", (event, anchor) => {
  if (event.sender !== mainWindow?.webContents) return { ok: false, error: "无效的壳层请求" };
  return openUpdatePopover(anchor);
});
ipcMain.handle("desktop:get-update-popover-state", (event) => {
  if (event.sender !== updatePopoverWindow?.webContents) return { ok: false, error: "无效的更新浮窗请求" };
  return publicState();
});
ipcMain.handle("desktop:close-update-popover", (event) => {
  if (event.sender !== updatePopoverWindow?.webContents) return { ok: false, error: "无效的更新浮窗请求" };
  return closeUpdatePopover();
});
ipcMain.handle("desktop:resize-update-popover", (event, requestedHeight) => {
  if (event.sender !== updatePopoverWindow?.webContents) return { ok: false, error: "无效的更新浮窗请求" };
  updatePopoverHeight = Math.min(UPDATE_POPOVER_MAX_HEIGHT, Math.max(UPDATE_POPOVER_MIN_HEIGHT, Math.ceil(Number(requestedHeight) || 0)));
  positionUpdatePopover();
  return { ok: true, height: updatePopoverHeight };
});
ipcMain.handle("desktop:back", () => {
  if (activeTab === "workspace") return { ok: false, error: "工作站使用页面内导航" };
  const view = views.get(activeTab);
  const result = navigateHistory(view?.webContents, "back");
  setTimeout(publishState, result.ok ? 50 : 0);
  return result;
});
ipcMain.handle("desktop:forward", () => {
  if (activeTab === "workspace") return { ok: false, error: "工作站使用页面内导航" };
  const view = views.get(activeTab);
  const result = navigateHistory(view?.webContents, "forward");
  setTimeout(publishState, result.ok ? 50 : 0);
  return result;
});
ipcMain.handle("desktop:refresh", async () => {
  if (activeTab === 'workspace') return retryWorkspace();
  const tabId = activeTab;
  const existing = views.get(tabId);
  if (remoteViewLoader.isPending(tabId)) { await remoteViewLoader.ensure(tabId); return { ok: true }; }
  if (!existing || existing.webContents.isDestroyed()) return setActiveTab(tabId);
  if (tabState[tabId].extension?.status === 'failed') await loadExtension(tabId, existing.webContents.session, remoteExtensions[tabId]);
  existing.webContents.reload();
  return { ok: true };
});
ipcMain.handle("desktop:open-external", () => {
  if (activeTab === "workspace") return { ok: false, error: "工作站页面不能外部打开" };
  const url = views.get(activeTab)?.webContents.getURL();
  if (!url || !normalizeAllowedRemoteUrl(activeTab, url)) return { ok: false, error: "当前地址不允许外部打开" };
  return openInExternalChrome(url).then((result) => ({ ok: true, ...result }));
});
ipcMain.handle("desktop:adjust-erp-zoom", (event, delta) => {
  if (event.sender !== mainWindow?.webContents) return { ok: false, error: "无效的壳层请求" };
  if (activeTab !== "erp") return { ok: false, error: "ERP 缩放仅在 ERP 标签可用" };
  const adjustment = Number(delta);
  if (![ERP_ZOOM_STEP, -ERP_ZOOM_STEP].includes(adjustment)) return { ok: false, error: "无效的 ERP 缩放步进" };
  const next = normalizeErpZoomPercent(erpZoomPercent + adjustment);
  erpZoomPercent = next;
  const view = views.get("erp");
  if (view && !view.webContents.isDestroyed()) view.webContents.setZoomFactor(erpZoomPercent / 100);
  let persistenceError = null;
  try {
    saveErpZoomPreference({ userDataPath: app.getPath("userData"), percent: erpZoomPercent });
  } catch (error) {
    persistenceError = error;
    reportPreferenceWriteFailure("ERP 缩放", error);
  }
  publishState();
  if (persistenceError) {
    return { ok: false, percent: erpZoomPercent, error: "缩放已应用，但暂时无法保存；下次启动可能恢复原设置" };
  }
  return { ok: true, percent: erpZoomPercent };
});
ipcMain.handle("desktop:check-update", (event) => isUpdateSender(event) ? checkForDesktopUpdates() : { ok: false, error: "无效的更新请求" });
ipcMain.handle("desktop:download-update", (event) => isUpdateSender(event) ? downloadDesktopUpdate() : { ok: false, error: "无效的更新请求" });
ipcMain.handle("desktop:cancel-update", (event) => isUpdateSender(event) ? cancelDesktopUpdate() : { ok: false, error: "无效的更新请求" });
ipcMain.handle("desktop:postpone-update", (event) => isUpdateSender(event) ? postponeDesktopUpdate() : { ok: false, error: "无效的更新请求" });
ipcMain.handle("desktop:install-update", (event) => isUpdateSender(event) ? installDownloadedUpdate() : { ok: false, error: "无效的更新请求" });
ipcMain.handle("desktop:open-release-notes", (event) => isUpdateSender(event) ? openDesktopReleaseNotes() : { ok: false, error: "无效的更新请求" });
ipcMain.handle("desktop:retry-extension", async (_event, tabId) => {
  if (!Object.hasOwn(remoteExtensions, tabId)) return { ok: false, error: "该标签没有扩展" };
  const existed = views.has(tabId) && !remoteViewLoader.isPending(tabId);
  const view = await remoteViewLoader.ensure(tabId);
  if (existed) await loadExtension(tabId, view.webContents.session, remoteExtensions[tabId]);
  return { ok: true };
});

ipcMain.on("workspace:appearance", (event, appearance) => {
  if (event.sender !== views.get("workspace")?.webContents || event.senderFrame !== event.sender.mainFrame) return;
  shellAppearance = appearance === "dark" ? "dark" : "light";
  try {
    saveAppearancePreference({ userDataPath: app.getPath("userData"), appearance: shellAppearance });
  } catch (error) {
    reportPreferenceWriteFailure("外观", error);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitleBarOverlay({
      color: shellAppearance === "dark" ? "#161c24" : "#f7f9fc",
      symbolColor: shellAppearance === "dark" ? "#d7e0ea" : "#566273",
    });
    mainWindow.setBackgroundColor(shellAppearance === "dark" ? "#121821" : "#f6f7f9");
  }
  if (updatePopoverWindow && !updatePopoverWindow.isDestroyed()) {
    updatePopoverWindow.setBackgroundColor(shellAppearance === "dark" ? "#18212c" : "#ffffff");
  }
  publishState();
});

app.on('child-process-gone', (_event, details) => {
  diagnostics.record('child-process-gone', { page: details.type === 'GPU' ? 'gpu' : 'utility', reason: details.reason, exitCode: details.exitCode });
});
app.whenReady().then(() => {
  diagnostics.record('startup', { page: 'main' });
  diagnosticTimer = setInterval(recordRuntimeSample, 30000);
  diagnosticTimer.unref();
});
app.whenReady().then(createWindow).catch((error) => {
  if (desktopLifecycle?.getState().quitting) { app.quit(); return; }
  console.error("桌面应用启动失败：", error);
  if (!hiddenSmoke) dialog.showErrorBox(productName + " 无法启动", error?.message || String(error));
  else if (smokeReportPath) {
    try { fs.writeFileSync(smokeReportPath, JSON.stringify({ ok: false, hiddenMode: true, startupError: error?.message || String(error) }), "utf8"); }
    catch (reportError) { console.error("隐藏验收失败报告无法保存：", reportError); }
  }
  app.quit();
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", (event) => {
  desktopLifecycle?.beginQuit();
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownPromise) return;
  shutdownPromise = shutdownDesktop()
    .catch((error) => console.error("桌面退出清理失败：", error))
    .finally(() => {
      shutdownComplete = true;
      app.quit();
    });
});
