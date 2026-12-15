const { contextBridge, ipcRenderer } = require("electron");

const versionArgument = process.argv.find((argument) => argument.startsWith("--shopeers-version="));
const version = versionArgument?.slice("--shopeers-version=".length) || "浏览器环境";
const savedAppearance = process.argv.find(argument => argument.startsWith('--shopeers-appearance='))?.split('=')[1] === 'dark' ? 'dark' : 'light';
let backupSequence = 0;

async function saveBackup({ fileName, json, transferId, header, sequence } = {}, onCaptured) {
  const input = transferId ? { fileName, transferId, header, sequence } : { fileName, json };
  if (typeof onCaptured !== 'function') return ipcRenderer.invoke('workspace:save-backup', input);
  const captureId = ++backupSequence;
  const listener = (_event, completedId) => {
    if (completedId === captureId) onCaptured();
  };
  ipcRenderer.on('workspace:backup-captured', listener);
  try { return await ipcRenderer.invoke('workspace:save-backup', input, captureId); }
  finally { ipcRenderer.removeListener('workspace:backup-captured', listener); }
}

function reportAppearance(value) {
  ipcRenderer.send("workspace:appearance", value === "dark" ? "dark" : "light");
}

if (typeof document !== "undefined") {
  ipcRenderer.on('workspace:probe', (_event, token) => {
    if (typeof token !== 'string' || token.length > 64) return;
    // This reply stays in the isolated preload; the remote tabs cannot forge it.
    const root = document.querySelector('#root');
    ipcRenderer.send('workspace:probe-result', { token, ready: Boolean(root?.childElementCount) });
  });
  const attachAppearanceObserver = () => {
    const ready = () => {
      const root = document.querySelector('#root');
      if (!root || !root.querySelector('.app-shell, form, [role="alert"], button') || root.querySelector('.boot-loader, .route-loader[role="status"]')) return;
      ipcRenderer.send('workspace:ready');
      readiness.disconnect();
    };
    const readiness = new MutationObserver(ready);
    readiness.observe(document.body, { childList: true, subtree: true });
    ready();
    const report = () => reportAppearance(document.documentElement?.dataset.appearance);
    report();
    if (document.documentElement) {
      new MutationObserver(report).observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", attachAppearanceObserver, { once: true });
  else attachAppearanceObserver();
}

contextBridge.exposeInMainWorld("shopeersDesktopRuntime", Object.freeze({
  desktop: true,
  edition: process.argv.includes('--shopeers-edition=beta') ? 'beta' : 'stable',
  version,
  appearance: savedAppearance,
  onInboxChanged: callback => {
    const listener = () => callback();
    ipcRenderer.on('workspace:inbox-changed', listener);
    return () => ipcRenderer.removeListener('workspace:inbox-changed', listener);
  },
  onAccountingToggle: callback => {
    const listener = () => callback();
    ipcRenderer.on('workspace:toggle-accounting', listener);
    return () => ipcRenderer.removeListener('workspace:toggle-accounting', listener);
  },
  startErpCollection: input => ipcRenderer.invoke('workspace:start-erp-collection', input),
  getErpCollection: () => ipcRenderer.invoke('workspace:get-erp-collection'),
  openErpLogin: () => ipcRenderer.invoke('workspace:open-erp-login'),
  saveBackup,
  backupChunk: input => ipcRenderer.invoke('workspace:backup-chunk', input),
  clearInboxData: ({confirmation}={}) => ipcRenderer.invoke('workspace:clear-inbox-data',{confirmation}),
  prepareInboxRestore: ({snapshot,currentWorkspace,targetWorkspace}={}) => ipcRenderer.invoke('workspace:prepare-inbox-restore',{snapshot,currentWorkspace,targetWorkspace}),
  recoverInboxRestore: ({committedId}={}) => ipcRenderer.invoke('workspace:recover-inbox-restore',{committedId}),
  finishInboxRestore: ({id}={}) => ipcRenderer.invoke('workspace:finish-inbox-restore',{id}),
  getCloseBehavior: () => ipcRenderer.invoke('workspace:get-close-behavior'),
  readRuntimeDiagnostics: () => ipcRenderer.invoke('workspace:read-runtime-diagnostics'),
  setCloseBehavior: behavior => ipcRenderer.invoke('workspace:set-close-behavior', behavior),
  onCloseBehavior: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('workspace:close-behavior', listener);
    return () => ipcRenderer.removeListener('workspace:close-behavior', listener);
  },
  requestInbox: ({ route, method = "GET", query = null, body = null } = {}) => ipcRenderer.invoke("desktop:request-inbox", {
    route,
    method,
    query,
    body,
  }),
}));
