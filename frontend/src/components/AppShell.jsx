import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import {
  Activity,
  ArrowLeft,
  ArrowUp,
  Archive,
  Bell,
  CalendarDays,
  ChartNoAxesCombined,
  Check,
  ChevronRight,
  Download,
  HardDrive,
  Inbox,
  LayoutGrid,
  Moon,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sun,
  WalletCards,
  CircleDollarSign,
  X,
} from "lucide-react";
import { createWorkspaceBackupPayload, db, getActiveMemberContext, getWorkspaceOperationalSummary, recordWorkspaceBackupExport } from "../data/database";
import { runtimeConfig } from "../config/runtimeConfig";
import { useCloudAuth } from "../hooks/useCloudAuth";
import { backupSaveMessage, createAndDownloadWorkspaceBackup } from "../lib/workspaceBackupDownload";
import { useSystemSnapshot } from "../hooks/useSystemSnapshot";
import { toggleAppearance } from "../lib/uiState";
import { applyAppearance, readAppearance } from '../lib/appearance';
import { profitWorkspaceHref, validatedLedgerSearch } from "../lib/workspaceNavigation";
import CloudAuthDialog from "./CloudAuthDialog";
import { readTrendOrigin, trendReturnLocation } from "../lib/trendNavigation";
import ErpBackgroundNotice from './ErpBackgroundNotice';
import { readAccountingMode } from '../data/repositories/inventoryAccountingRepository';
import { LOWEST_ACCOUNTING } from '../domain/inventoryAccounting';
import { Button, IconButton, Modal, useToast } from "./UI";

const APP_VERSION = typeof window !== "undefined" ? window.shopeersDesktopRuntime?.version ?? null : null;
const APP_VERSION_LABEL = APP_VERSION ? `v${APP_VERSION}` : "浏览器环境";
const PRODUCT_NAME = "Lworkstation";
const READ_NOTIFICATIONS_KEY = "shopeers-read-notifications";
const SIDEBAR_COLLAPSED_KEY = "shopeers-sidebar-collapsed";
const SIDEBAR_COMPACT_QUERY = "(max-width: 1200px)";

const baseNavigation = [
  { id: "workspace", label: "工作区首页", path: "/workspace", icon: LayoutGrid, match: ["/workspace"] },
  { id: "trends", label: "趋势分析", path: "/trends", icon: ChartNoAxesCombined, match: ["/trends"] },
  { id: "ledger", label: "月度账本", path: "/ledger", icon: CalendarDays, match: ["/ledger", "/import-preview"] },
  { id: "products", label: "商品资料", path: "/products", icon: Archive, match: ["/products", "/capture"] },
  { id: "profit", label: "利润核算", path: "/profit", icon: CircleDollarSign, match: ["/profit", "/cost-matching", "/erp-assistant"] },
  { id: "diagnostics", label: "系统与备份", path: "/diagnostics", icon: ShieldCheck, match: ["/diagnostics", "/data-security"] },
];

function isActive(pathname, item) {
  return item.match.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function readStoredNotificationIds() {
  try {
    const value = JSON.parse(localStorage.getItem(READ_NOTIFICATIONS_KEY) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function readStoredSidebarCollapsed() {
  try {
    const stored = localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
    return stored === "true" ? true : stored === "false" ? false : null;
  } catch { return null; }
}

function readCompactSidebar() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(SIDEBAR_COMPACT_QUERY).matches;
}

function formatCheckTime(value) {
  if (!value) return "本次打开时";
  return new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

const readShellSummary = () => getWorkspaceOperationalSummary({ includeRecordCount: false });
const readMaintenanceNavigation = () => getWorkspaceOperationalSummary({ includeRecordCount: false, navigationOnly: true });

function ScrollShortcut({ period }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const update = () => setVisible(window.scrollY > 160);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  if (!visible) return null;
  return <button type="button" className="topbar-to-start" title="返回顶部" aria-label="返回顶部" onClick={() => {
    document.getElementById('main-content')?.focus({ preventScroll:true });
    window.scrollTo({ top:0, behavior:'auto' });
  }}>
    {period && <span>{period}</span>}<ArrowUp size={16} aria-hidden="true" /><span>返回顶部</span>
  </button>;
}

export default function AppShell({ children, pageClass = "", overviewPeriod }) {
  const location = useLocation();
  const { pathname } = location;
  const navigate = useNavigate();
  const { notify } = useToast();
  const menuRef = useRef(null);
  const menuTrigger = useRef(null);
  const menuInitialFocus = useRef("first");
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readStoredSidebarCollapsed);
  const [compactSidebar, setCompactSidebar] = useState(readCompactSidebar);
  const [openMenu, setOpenMenu] = useState("");
  const [openDialog, setOpenDialog] = useState("");
  const [readNotificationIds, setReadNotificationIds] = useState(readStoredNotificationIds);
  const [backingUp, setBackingUp] = useState(false);
  const [backupWarning, setBackupWarning] = useState('');
  const backupPendingRef = useRef(false);
  const [supportCopied, setSupportCopied] = useState(false);
  const [appearance, setAppearance] = useState(readAppearance);
  const needsRecordCount = openMenu === "environment" || openDialog === "settings";
  const maintenanceNavigation = (pathname === '/diagnostics' || pathname === '/data-security') && !openMenu && !openDialog;
  const summaryReader = maintenanceNavigation ? readMaintenanceNavigation : readShellSummary;
  const connectionCheck = useSystemSnapshot(needsRecordCount ? getWorkspaceOperationalSummary : summaryReader);
  const workspaceSummary = connectionCheck.data;
  const checkingConnection = connectionCheck.refreshing;
  const lastCheckedAt = connectionCheck.checkedAt;
  const connectionLabel = checkingConnection ? '检查中' : connectionCheck.status === 'error' ? '检查失败' : workspaceSummary ? '可读取' : '读取中';
  const [closePreference, setClosePreference] = useState({ status: 'loading' });
  const [savingClosePreference, setSavingClosePreference] = useState(false);
  const desktopRuntime = typeof window !== 'undefined' ? window.shopeersDesktopRuntime : null;
  const requestedLedgerId = new URLSearchParams(location.search).get("ledger");
  const [navigationAttempt, setNavigationAttempt] = useState(0);
  const navigationResult = useLiveQuery(async () => {
    try {
      const context = await getActiveMemberContext();
      const ledger = requestedLedgerId ? await db.ledgers.get(requestedLedgerId) : null;
      return { requestedLedgerId, attempt: navigationAttempt, ledger, workspaceId: context.workspaceId };
    } catch (error) {
      return { requestedLedgerId, attempt: navigationAttempt, error: error?.message || '本机数据读取失败。' };
    }
  }, [requestedLedgerId, navigationAttempt], null);
  const navigationContext = navigationResult?.requestedLedgerId === requestedLedgerId && navigationResult.attempt === navigationAttempt ? navigationResult : null;
  const calculationMode = useLiveQuery(() => navigationContext?.workspaceId ? readAccountingMode(navigationContext.workspaceId) : 'weighted', [navigationContext?.workspaceId], 'weighted');
  const navigationSearch = navigationContext && !navigationContext.error
    ? validatedLedgerSearch(location.search, navigationContext.ledger, navigationContext.workspaceId) : "";
  const cloudAuth = useCloudAuth();
  const cloudEnvironment = runtimeConfig.syncProvider === "supabase"
    ? (cloudAuth.user ? "环境：云端" : "环境：待登录")
    : "环境：本机";
  const effectiveSidebarCollapsed = sidebarCollapsed ?? compactSidebar;

  const productOrigin = pathname === '/profit' && typeof location.state?.productOrigin === 'string' && /^\/products\/edit\?/.test(location.state.productOrigin) ? location.state.productOrigin : null;
  const routeOrigin = ['/products/edit','/profit'].includes(pathname) ? readTrendOrigin(location.state) : null;
  const trendOrigin = routeOrigin && (!navigationContext?.workspaceId || routeOrigin.workspaceId === navigationContext.workspaceId) ? routeOrigin : null;
  const backTarget = useMemo(() => {
    if (baseNavigation.some((item) => item.path === pathname) || pathname === '/data-security') return null;
    if (pathname.startsWith("/products") || pathname.startsWith("/capture")) return "/products";
    if (pathname.startsWith("/import-preview") || pathname.startsWith('/ledger')) return `/ledger${navigationSearch}`;
    if (pathname.startsWith("/erp-assistant")) return profitWorkspaceHref(navigationSearch, 'cost');
    if (pathname.startsWith("/profit")) return "/workspace";
    if (pathname.startsWith("/data-security")) return "/diagnostics";
    if (pathname.startsWith("/diagnostics")) return "/workspace";
    return "/workspace";
  }, [pathname, navigationSearch]);

  const goBack = () => {
    if (backTarget) navigate(backTarget);
  };

  const navigation = useMemo(() => baseNavigation.map(item => {
    if (item.id === 'products') return { ...item, count: workspaceSummary?.pendingCaptureCount ?? 0 };
    if (item.id === 'ledger' || (item.id === 'profit' && pathname !== '/workspace')) {
      return { ...item, path: item.path + navigationSearch };
    }
    return item;
  }), [workspaceSummary?.pendingCaptureCount, navigationSearch, pathname]);

  const notifications = useMemo(() => {
    if (!workspaceSummary) return [];
    const items = [];
    if (workspaceSummary.pendingCaptureCount > 0) {
      items.push({
        id: `captures:${workspaceSummary.pendingCaptureCount}:${workspaceSummary.latestCaptureAt ?? "none"}`,
        tone: workspaceSummary.blockedCaptureCount > 0 ? "warning" : "info",
        title: `${workspaceSummary.pendingCaptureCount} 条历史资料待整理`,
        detail: workspaceSummary.blockedCaptureCount > 0
          ? `${workspaceSummary.blockedCaptureCount} 条存在阻断项`
          : "均可进入待确认队列处理",
        path: "/products?view=pending",
      });
    }
    if (workspaceSummary.missingCostCount > 0 && workspaceSummary.latestOpenLedger) {
      items.push({
        id: `costs:${workspaceSummary.latestOpenLedger.id}:${workspaceSummary.latestOpenLedger.updatedAt ?? "none"}:${workspaceSummary.missingCostCount}`,
        tone: "danger",
        title: `工作区合计 ${workspaceSummary.missingCostCount} 条 SKU 待确认成本`,
        detail: `查看 ${workspaceSummary.latestOpenLedger.period} 成本核对`,
        path: profitWorkspaceHref(`ledger=${encodeURIComponent(workspaceSummary.latestOpenLedger.id)}`, 'cost'),
      });
    } else if (workspaceSummary.latestOpenLedger?.status === "ready") {
      items.push({
        id: `ledger-ready:${workspaceSummary.latestOpenLedger.id}:${workspaceSummary.latestOpenLedger.updatedAt ?? "none"}`,
        tone: "success",
        title: `${workspaceSummary.latestOpenLedger.period} 账本待确认利润`,
        detail: "成本已齐，等待人工最后核对",
        path: `/profit?ledger=${encodeURIComponent(workspaceSummary.latestOpenLedger.id)}`,
      });
    }
    return items;
  }, [workspaceSummary]);

  const unreadCount = notifications.filter((notification) => !readNotificationIds.includes(notification.id)).length;

  useEffect(() => {
    setMobileOpen(false);
    setOpenMenu("");
  }, [pathname]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(SIDEBAR_COMPACT_QUERY);
    const syncCompactSidebar = () => {
      setCompactSidebar(media.matches);
    };
    syncCompactSidebar();
    media.addEventListener("change", syncCompactSidebar);
    return () => media.removeEventListener("change", syncCompactSidebar);
  }, []);

  useEffect(() => {
    applyAppearance(appearance);
  }, [appearance]);

  useEffect(() => {
    if (openDialog !== 'settings' || !desktopRuntime?.desktop) return undefined;
    let active = true;
    const accept = result => {
      if (!active) return;
      setClosePreference(result?.ok === false ? { status: 'error', error: result.error } : { ...result, status: 'ready' });
    };
    setClosePreference({ status: 'loading' });
    Promise.resolve(desktopRuntime.getCloseBehavior?.() ?? { ok: false, error: '当前桌面尚不支持此设置，请更新并重启。' })
      .then(accept).catch(error => accept({ ok: false, error: error.message }));
    const unsubscribe = desktopRuntime.onCloseBehavior?.(accept);
    return () => { active = false; unsubscribe?.(); };
  }, [openDialog, desktopRuntime]);

  useEffect(() => {
    if (sidebarCollapsed === null) return;
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(sidebarCollapsed)); }
    catch { /* Keep the navigation usable even when local preferences cannot be persisted. */ }
  }, [sidebarCollapsed]);

  useEffect(() => {
    const closeMenu = (event) => {
      if (event.type === "keydown" && event.key !== "Escape") return;
      if (event.type === "mousedown" && menuRef.current?.contains(event.target)) return;
      setOpenMenu("");
      if (event.type === "keydown" && menuRef.current?.querySelector('[role="menu"]')) { event.preventDefault(); menuTrigger.current?.focus(); }
    };
    document.addEventListener("mousedown", closeMenu);
    document.addEventListener("keydown", closeMenu);
    return () => {
      document.removeEventListener("mousedown", closeMenu);
      document.removeEventListener("keydown", closeMenu);
    };
  }, []);

  useEffect(() => {
    if (!openMenu) return;
    const items = [...(menuRef.current?.querySelectorAll('[role="menu"] button') ?? [])];
    items.forEach(item => { item.setAttribute('role', 'menuitem'); item.tabIndex = -1; });
    const enabled = items.filter(item => !item.disabled);
    (menuInitialFocus.current === 'last' ? enabled.at(-1) : enabled[0])?.focus();
    menuInitialFocus.current = 'first';
  }, [openMenu]);
  const toggleMenu = (menu, trigger = document.activeElement) => { menuTrigger.current = trigger; setOpenMenu(current => current === menu ? "" : menu); };
  const menuKeys = event => {
    const popup = menuRef.current?.querySelector('[role="menu"]');
    if (event.key === 'Tab') { setOpenMenu(''); return; }
    if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
    if (!popup) { const trigger = event.target.closest('[aria-haspopup="menu"]'); if (trigger) { event.preventDefault(); menuInitialFocus.current = event.key === "ArrowUp" ? "last" : "first"; trigger.click(); } return; }
    event.preventDefault();
    const items = [...popup.querySelectorAll('button:not(:disabled)')];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length].focus();
  };

  const toggleSidebar = () => {
    setSidebarCollapsed((current) => !(current ?? compactSidebar));
  };

  // The brand row is the single collapse/expand affordance on desktop; on the
  // mobile drawer it closes the drawer instead of toggling the desktop rail.
  const onBrandToggle = () => {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 820px)").matches) {
      setMobileOpen(false);
      return;
    }
    toggleSidebar();
  };

  const showDialog = (dialog) => {
    setOpenMenu("");
    setMobileOpen(false);
    if (dialog === "support") setSupportCopied(false);
    setOpenDialog(dialog);
  };

  const persistReadNotifications = (ids) => {
    const compact = ids.slice(-50);
    setReadNotificationIds(compact);
    try { localStorage.setItem(READ_NOTIFICATIONS_KEY, JSON.stringify(compact)); }
    catch { /* Keep notifications usable for this session when storage is unavailable. */ }
  };

  const openNotification = (notification) => {
    if (!readNotificationIds.includes(notification.id)) {
      persistReadNotifications([...readNotificationIds, notification.id]);
    }
    setOpenMenu("");
    navigate(notification.path);
  };

  const copySupportSummary = async () => {
    const summary = workspaceSummary
      ? `${PRODUCT_NAME} 经营管理中心 ${APP_VERSION_LABEL}｜本机工作区｜正式商品 ${workspaceSummary.productCount}｜平台 SKU ${workspaceSummary.platformSkuCount}｜待确认采集 ${workspaceSummary.pendingCaptureCount}｜未完成账本 ${workspaceSummary.openLedgerCount}`
      : `${PRODUCT_NAME} 经营管理中心 ${APP_VERSION_LABEL}｜本机工作区｜数据读取中`;
    try {
      await navigator.clipboard.writeText(summary);
      setSupportCopied(true);
    } catch {
      notify("浏览器未授权读取剪贴板，请稍后重试。", "error");
    }
  };

  const checkLocalWorkspace = async () => {
    setNavigationAttempt(value => value + 1);
    const result = await connectionCheck.refresh();
    if (result?.status === 'error') notify(`本机数据库检查失败：${result.error}`, 'error');
  };

  const changeClosePreference = async (behavior) => {
    setSavingClosePreference(true);
    try {
      const result = await desktopRuntime.setCloseBehavior(behavior);
      if (!result?.ok) throw new Error(result?.error || '关闭偏好未保存。');
      setClosePreference({ ...result, status: 'ready' });
      notify('关闭窗口偏好已保存。', 'success');
    } catch (error) {
      setClosePreference(current => ({ ...current, error: error.message }));
    } finally { setSavingClosePreference(false); }
  };

  const exportLocalBackup = async () => {
    if (backupPendingRef.current) return;
    backupPendingRef.current = true;
    setBackupWarning('');
    let savedBackup = null;
    setBackingUp(true);
    try {
      const {payload,download}=await createAndDownloadWorkspaceBackup(createWorkspaceBackupPayload);
      const notice = backupSaveMessage(download);
      if (notice) { notify(notice, 'info'); return; }
      savedBackup = download;
      await recordWorkspaceBackupExport({
        ...download,
        recordCount: payload.recordCount,
        generatedAt: payload.generatedAt,
      });
      notify(`本机备份已保存：${download.fileName}。`, "success");
    } catch (error) {
      const message = savedBackup ? `备份文件已保存：${savedBackup.fileName}；操作记录暂未更新：${error.message}。请保留已保存的文件。` : `备份导出失败：${error.message}`;
      if (savedBackup) setBackupWarning(message);
      notify(message, savedBackup ? 'warning' : 'error');
    } finally {
      backupPendingRef.current = false;
      setBackingUp(false);
    }
  };

  return (
    <div className={`app-shell ${effectiveSidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      <a className="skip-link" href="#main-content">跳到主内容</a>
      <aside id="app-navigation" className={`sidebar ${mobileOpen ? "sidebar-open" : ""}`}>
        <div className="brand">
          <button
            type="button"
            className={`brand-toggle ${effectiveSidebarCollapsed ? "brand-toggle-collapsed" : "brand-toggle-expanded"}`}
            onClick={onBrandToggle}
            aria-label={mobileOpen ? "关闭导航" : effectiveSidebarCollapsed ? "展开导航" : "折叠导航"}
            aria-expanded={mobileOpen || !effectiveSidebarCollapsed}
            aria-controls="app-navigation"
            title={mobileOpen ? "关闭导航" : effectiveSidebarCollapsed ? "展开导航" : "折叠导航"}
          >
            <span className="brand-assets" aria-hidden="true">
              <img className="brand-logo brand-logo-light" src="/assets/brand/lworkstation-wordmark-light.svg" alt="" aria-hidden="true" draggable="false" />
              <img className="brand-logo brand-logo-dark" src="/assets/brand/lworkstation-wordmark-dark.svg" alt="" aria-hidden="true" draggable="false" />
              <img className="brand-mark" src="/assets/brand/l7-app-icon-master.svg" alt="" aria-hidden="true" draggable="false" />
            </span>
          </button>
          <IconButton icon={X} label="关闭导航" className="sidebar-close" onClick={() => setMobileOpen(false)} />
        </div>

        <nav className="side-navigation" aria-label="主导航">
          {navigation.filter(item => item.id !== "diagnostics").map((item) => {
            const Icon = item.icon;
            const returnToTrend = trendOrigin && item.id === (trendOrigin.href.startsWith('/trends') ? 'trends' : 'workspace');
            return (
              <Link className={`nav-item ${isActive(pathname, item) ? "active" : ""}`} to={returnToTrend ? trendOrigin.href : item.path}
                state={returnToTrend ? trendReturnLocation(trendOrigin).state : undefined}
                key={item.path} title={item.label} aria-current={isActive(pathname, item) ? "page" : undefined}>
                <Icon size={18} />
                <span>{item.label}</span>
                {item.count > 0 ? <small className="nav-count">{item.count}</small> : null}
              </Link>
            );
          })}
        </nav>
        <nav className="sidebar-bottom" aria-label="系统与帮助">
          <Link className={`nav-item ${pathname === "/diagnostics" || pathname === "/data-security" ? "active" : ""}`} to="/diagnostics" title="系统与备份" aria-current={pathname === "/diagnostics" || pathname === "/data-security" ? "page" : undefined}><ShieldCheck size={18} /><span>系统与备份</span></Link></nav>
      </aside>

      {mobileOpen ? <button className="sidebar-scrim" aria-label="关闭导航" onClick={() => setMobileOpen(false)} /> : null}

      <header className="topbar">
        <div className="topbar-leading">
          <button type="button" className="icon-button mobile-menu" aria-label="打开导航" title="打开导航" aria-expanded={mobileOpen} aria-controls="app-navigation" onClick={() => setMobileOpen(true)}>
            <img src="/assets/brand/l7-app-icon-master.svg" alt="" width="32" height="32" draggable="false" />
          </button>
          {productOrigin && (!trendOrigin || trendOrigin.area === 'observation') ? <button type="button" className="topbar-trend-return" onClick={() => navigate(productOrigin,{replace:true,state:{trendOrigin}})}><ArrowLeft size={17} />返回商品资料</button>
            : trendOrigin ? <button type="button" className="topbar-trend-return" onClick={() => navigate(trendOrigin.href,trendReturnLocation(trendOrigin))}><ArrowLeft size={17} />{trendOrigin.area === 'observation' ? '返回工作区首页' : '返回趋势明细'}</button>
            : backTarget ? <IconButton icon={ArrowLeft} label="返回上一级" className="global-back" onClick={goBack} /> : null}
          <span className="topbar-location">
            <span className="topbar-root"><LayoutGrid size={16} aria-hidden="true" />工作台<ChevronRight size={14} aria-hidden="true" /></span>
            <span>{navigation.find(item => isActive(pathname, item))?.label}</span>
          </span>
          <ScrollShortcut period={overviewPeriod || (navigationSearch && ['/profit','/ledger'].includes(pathname) ? navigationContext.ledger.period : null)} />
        </div>
        {desktopRuntime?.edition === "beta" && <span className="edition-indicator" title={APP_VERSION_LABEL}>Beta 独立工作区</span>}
        <div className="topbar-actions" ref={menuRef} onKeyDown={menuKeys}>
          <div className="topbar-control environment-control">
            <button className="environment-chip" aria-haspopup="menu" aria-expanded={openMenu === "environment"} onClick={() => toggleMenu("environment")}><i /> {cloudEnvironment}</button>
            {openMenu === "environment" ? <div className="topbar-popover environment-popover" role="menu"><div className="popover-heading"><span className="popover-icon"><HardDrive size={18} /></span><span><strong>本机工作区</strong><small>数据保存在本机 IndexedDB；此处只检查能否读取</small></span></div><div className="popover-detail"><span>本机数据库 <b>{connectionLabel}</b></span><span>数据模式 <b>正式本机数据</b></span><span>当前记录 <b>{workspaceSummary?.recordCount != null ? workspaceSummary.recordCount.toLocaleString("zh-CN") : '--'}</b></span><span>最后检查 <b>{formatCheckTime(lastCheckedAt)}</b></span></div>{connectionCheck.error ? <p className="system-inline-error" role="alert">{connectionCheck.error}</p> : null}<button className="popover-link" disabled={checkingConnection} onClick={checkLocalWorkspace}>{checkingConnection ? "正在检查" : "重新检查连接"}<RefreshCw className={checkingConnection ? "spin" : ""} size={16} /></button><button className="popover-link" onClick={() => navigate('/diagnostics')}>打开系统与备份<ChevronRight size={16} /></button></div> : null}
          </div>
          {workspaceSummary?.pendingCaptureCount > 0 ? <Button icon={Inbox} onClick={() => navigate("/products?view=pending")}>历史资料（{workspaceSummary.pendingCaptureCount}）</Button> : null}
          <span className="topbar-separator" />
          <div className="topbar-control appearance-control">
            <IconButton
              icon={appearance === "dark" ? Sun : Moon}
              label={appearance === "dark" ? "切换到亮色模式" : "切换到夜间模式"}
              aria-pressed={appearance === "dark"}
              onClick={() => setAppearance((current) => toggleAppearance(current))}
            />
          </div>
          <div className="topbar-control notification-control">
            <IconButton icon={Bell} label={`通知${unreadCount ? `，${unreadCount} 条未读` : ""}`} className={`${unreadCount ? "has-notification" : ""} ${openMenu === "notifications" ? "active" : ""}`} aria-haspopup="menu" aria-expanded={openMenu === "notifications"} onClick={() => toggleMenu("notifications")} />
            {openMenu === "notifications" ? <div className="topbar-popover notifications-popover" role="menu"><div className="popover-title">通知 <small>{unreadCount} 条未读</small></div>{notifications.length > 0 ? notifications.map((notification) => <button key={notification.id} onClick={() => openNotification(notification)}><span className={`notification-dot ${notification.tone}`} /><span><strong>{notification.title}</strong><small>{notification.detail}</small></span></button>) : <div className="popover-empty"><Check size={17} /><span>当前没有待处理通知</span></div>}{notifications.length > 0 ? <button className="popover-link" disabled={unreadCount === 0} onClick={() => { persistReadNotifications([...new Set([...readNotificationIds, ...notifications.map((item) => item.id)])]); setOpenMenu(""); }}>全部标记已读<Check size={16} /></button> : null}</div> : null}
          </div>
          <div className="topbar-control account-control">
            <button className={`avatar-button ${openMenu === "account" ? "active" : ""}`} aria-label="打开账户菜单" aria-haspopup="menu" aria-expanded={openMenu === "account"} onClick={() => toggleMenu("account")}><span className="avatar" aria-hidden="true" style={calculationMode === LOWEST_ACCOUNTING ? { transform: 'rotate(180deg)' } : undefined}>L</span></button>
            {openMenu === "account" ? <div className="topbar-popover account-popover" role="menu"><div className="account-summary"><span className="avatar avatar-large" aria-hidden="true">L</span><span><strong>{cloudAuth.user?.email ?? "Lworkstation 用户"}</strong><small>{cloudAuth.user ? "云端工作区成员" : runtimeConfig.syncProvider === "supabase" ? "尚未登录云端" : "本机工作区管理员"}</small></span></div>{runtimeConfig.cloudConfigured ? <button onClick={() => showDialog("cloud-auth")}><ShieldCheck size={17} />{cloudAuth.user ? "云端账户" : "登录云端工作区"}<ChevronRight size={15} /></button> : null}<button onClick={() => showDialog("settings")}><Settings size={17} />工作区偏好<ChevronRight size={15} /></button><button onClick={() => showDialog("support")}><ShieldCheck size={17} />产品支持摘要<ChevronRight size={15} /></button></div> : null}
          </div>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className={`main-canvas ${pageClass}`}>
        <div className="page-container">
          {navigationContext?.error ? <div className="system-check-error" role="alert">核算范围读取失败：{navigationContext.error}<Button onClick={() => setNavigationAttempt(value => value + 1)}>重试月份导航</Button></div> : null}
          <ErpBackgroundNotice workspaceId={navigationContext?.workspaceId} />{children}
        </div>
      </main>

      <Modal
        open={openDialog === "settings"}
        title="工作区设置"
        description="管理当前本机工作区与桌面偏好。"
        onClose={() => setOpenDialog("")}
        footer={<Button variant="primary" onClick={() => setOpenDialog("")}>完成</Button>}
      >
        <div className="shell-dialog-list">
          {backupWarning ? <p className="system-operation-warning" role="status">{backupWarning}</p> : null}
          <div><span><strong>界面语言</strong><small>导航、状态和提示均使用中文</small></span><b>简体中文</b></div>
          <div><span><strong>数据保存位置</strong><small>IndexedDB 本地数据不会自动上传云端</small></span><b>仅本机</b></div>
          <div><span><strong>当前数据量</strong><small>商品、账本、成本与审计等全部本地记录</small></span><b>{workspaceSummary?.recordCount != null ? workspaceSummary.recordCount.toLocaleString("zh-CN") : "读取中"}</b></div>
          {desktopRuntime?.desktop ? <div className="desktop-close-preference"><span><label htmlFor="desktop-close-behavior"><strong>关闭窗口时</strong></label><small>{closePreference.status === 'loading' ? '正在读取桌面偏好…' : closePreference.trayAvailable === false ? '系统托盘当前不可用，关闭窗口会退出应用。' : closePreference.closeBehavior === 'quit' ? '退出应用并停止后台收件。' : '隐藏到系统托盘，继续后台收件。'}</small>{closePreference.error ? <small className="system-inline-error" role="alert">{closePreference.error}</small> : null}</span><select id="desktop-close-behavior" className="select-input" value={closePreference.closeBehavior ?? ''} disabled={savingClosePreference || closePreference.status !== 'ready'} onChange={event => changeClosePreference(event.target.value)}>{closePreference.status !== 'ready' ? <option value="">未读取</option> : null}<option value="tray">隐藏到托盘</option><option value="quit">退出应用</option></select></div> : null}
          <button type="button" disabled={backingUp} onClick={exportLocalBackup}><Download size={18} /><span><strong>{backingUp ? "正在导出备份" : "导出本机备份"}</strong><small>生成包含当前工作区全部表的 JSON 文件</small></span><ChevronRight size={16} /></button>
        </div>
        {runtimeConfig.cloudConfigured ? <details className="system-advanced"><summary>高级：云端账户</summary><Button onClick={() => showDialog('cloud-auth')}>管理云端账户</Button></details> : null}
      </Modal>

      <Modal
        open={openDialog === "support"}
        title="帮助与支持"
        description="复制当前环境的脱敏摘要，便于定位问题。"
        onClose={() => setOpenDialog("")}
        footer={<><Button onClick={() => setOpenDialog("")}>关闭</Button><Button variant="primary" icon={supportCopied ? Check : undefined} onClick={copySupportSummary}>{supportCopied ? "已复制" : "复制支持摘要"}</Button></>}
      >
        <div className="shell-dialog-list support-summary">
          <div><span><strong>应用版本</strong><small>{PRODUCT_NAME} 经营管理中心</small></span><b>{APP_VERSION_LABEL}</b></div>
          <div><span><strong>运行环境</strong><small>本机 IndexedDB 工作区，仅检查可读取性</small></span><b>{connectionLabel}</b></div>
          <div><span><strong>业务数据</strong><small>正式商品 / 平台 SKU / 待确认采集</small></span><b>{workspaceSummary ? `${workspaceSummary.productCount} / ${workspaceSummary.platformSkuCount} / ${workspaceSummary.pendingCaptureCount}` : "读取中"}</b></div>
          <button type="button" onClick={() => { setOpenDialog(''); navigate('/diagnostics'); }}><ShieldCheck size={18} /><span><strong>打开系统与备份</strong><small>左侧“系统与备份”可检查连接、导出摘要及管理备份</small></span><ChevronRight size={16} /></button>
        </div>
      </Modal>

      <CloudAuthDialog open={openDialog === "cloud-auth"} onClose={() => setOpenDialog("")} />
    </div>
  );
}
