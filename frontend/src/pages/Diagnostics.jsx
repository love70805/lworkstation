import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Activity, CloudOff, CloudUpload, Copy, Database, Download, HardDrive, RefreshCw, ShieldCheck } from "lucide-react";
import AppShell from "../components/AppShell";
import { WorkspaceBackupTools } from "./DataSecurity";
import { useSystemSnapshot } from "../hooks/useSystemSnapshot";
import ErpAssistantSetup from "../components/ErpAssistantSetup";
import { Badge, Button, Panel, PageHeader, useToast } from "../components/UI";
import { db, getDataSecuritySnapshot } from "../data/database";
import { getSyncStatusSnapshot } from "../data/syncOutbox";
import { runSyncOnce } from "../data/syncRunner";
import { createSyncProvider } from "../data/syncProvider";
import { DEFAULT_WORKSPACE_ID } from "../data/database";
import { getRuntimeConfigSummary, runtimeConfig } from "../config/runtimeConfig";
import { describeAuditEvent } from "../domain/auditEvents";
import { getRuntimeEnvironmentCopy, isDesktopRuntime } from "../lib/desktopRuntime";
import SupportLogButton from '../components/SupportLogButton';
import { readSupportLog } from '../lib/supportLog';

const DESKTOP_RUNTIME = isDesktopRuntime();
const RUNTIME_COPY = getRuntimeEnvironmentCopy();
const APP_VERSION = RUNTIME_COPY.application;

async function readDiagnosticsState() {
  const [security, storage] = await Promise.all([
    getDataSecuritySnapshot(), navigator.storage?.estimate?.() ?? null,
  ]);
  return { security, storage };
}

const readNothing = () => null;
async function readRecentActions() {
  const events = [];
  await db.auditEvents.orderBy('createdAt').reverse().limit(20).each(event => {
    const { id, createdAt, objectType, action } = event;
    events.push({ id, createdAt, objectType, action, description: describeAuditEvent(event) });
  });
  return events;
}

function formatBytes(value) {
  const bytes = Number(value ?? 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / (1024 ** index)).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}

function formatDateTime(value) {
  if (!value) return "--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function localDateStamp(value) {
  const date = new Date(value ?? Date.now());
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function triggerDownload(fileName, content) {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export default function Diagnostics() {
  const location = useLocation();
  const { notify } = useToast();
  const check = useSystemSnapshot(readDiagnosticsState);
  const diagnostics = check.data?.security;
  const [logsOpen, setLogsOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const logs = useSystemSnapshot(logsOpen ? readRecentActions : readNothing);
  const sync = useSystemSnapshot(syncOpen ? getSyncStatusSnapshot : readNothing);
  const recentEvents = logs.data ?? [];
  const syncStatus = sync.data;
  const storageEstimate = check.data?.storage;
  const refreshing = check.refreshing;
  const [syncing, setSyncing] = useState(false);
  const [syncHealth, setSyncHealth] = useState(null);
  const [checkingSyncHealth, setCheckingSyncHealth] = useState(false);
  const lastCheckedAt = check.checkedAt;
  const support = readSupportLog();
  const lastIssue = support.events.findLast(entry => !entry.code.startsWith('dispatch_'));

  useEffect(() => {
    if (!["#extensions", "#backup"].includes(location.hash)) return;
    const frame = window.requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "start" }));
    return () => window.cancelAnimationFrame(frame);
  }, [location.hash]);

  const usageBytes = Number(storageEstimate?.usage ?? 0);
  const quotaBytes = Number(storageEstimate?.quota ?? 0);
  const summary = diagnostics?.summary;
  const lastBackup = diagnostics?.lastBackup;
  const runtimeSummary = getRuntimeConfigSummary();

  const checkSyncHealth = async () => {
    if (!runtimeSummary.cloudConfigured) {
      setSyncHealth({ status: "skipped", reason: "local_only", backend: "local" });
      notify("当前为本机模式，无需检查云端服务。", "success");
      return;
    }
    setCheckingSyncHealth(true);
    try {
      const result = await createSyncProvider().health();
      setSyncHealth(result);
      notify(`同步服务可用：${result.backend ?? "远端"}。`, "success");
    } catch (error) {
      setSyncHealth({ status: "error", message: error.message });
      notify(`同步服务不可用：${error.message}`, "error");
    } finally {
      setCheckingSyncHealth(false);
    }
  };

  const refresh = async () => {
    const result = await check.refresh();
    if (!result) return;
    if (result.status === 'error') notify(`本机检查失败：${result.error}`, 'error');
    else notify(`本机记录可读取：${result.data.security.summary.recordCount.toLocaleString('zh-CN')} 条。扩展连接请查看下方独立状态。`, 'success');
  };

  const syncNow = async () => {
    if (!runtimeSummary.cloudConfigured) {
      notify("尚未配置云端同步端点，当前仍保持本机模式。", "error");
      return;
    }
    setSyncing(true);
    try {
      const result = await runSyncOnce({ workspaceId: DEFAULT_WORKSPACE_ID });
      if (result.status === "synced") {
        notify(`云端同步完成：已上传 ${result.eventCount} 条审计事件。`, "success");
      } else if (result.status === "idle") {
        notify("没有待上传的审计事件。", "success");
      } else {
        notify(`云端同步未完成：${result.error ?? "请检查同步服务"}`, "error");
      }
    } catch (error) {
      notify(`云端同步失败：${error.message}`, "error");
    } finally {
      setSyncing(false);
    }
  };

  const copySummary = async () => {
    let outbox;
    try { outbox = await getSyncStatusSnapshot(); }
    catch (error) { notify(`诊断摘要读取失败：${error.message}`, 'error'); return; }
    const text = [
      `Lworkstation ${APP_VERSION}`,
      `环境：${RUNTIME_COPY.environment}`,
      `本机检查：${check.status === 'ready' ? '记录可读取' : check.status === 'error' ? `失败（${check.error}）` : '读取中'}`,
      `记录：${summary?.recordCount ?? "读取中"}`,
      `本机存储：${quotaBytes > 0 ? `${formatBytes(usageBytes)} / ${formatBytes(quotaBytes)}` : "当前环境未提供配额"}`,
      `最近备份：${lastBackup ? formatDateTime(lastBackup.generatedAt) + (lastBackup.sizeBytes ? ' · ' + formatBytes(lastBackup.sizeBytes) : '') : "尚未导出"}`,
      `云端协作：${runtimeSummary.cloudConfigured ? runtimeConfig.syncProvider : "未配置"}`,
      `待上传审计：${outbox.retryableCount}`,
    ].join(" | ");
    try {
      await navigator.clipboard.writeText(text);
      notify("已复制脱敏诊断摘要。", "success");
    } catch {
      notify("当前环境未授权写入剪贴板，请稍后重试。", "error");
    }
  };

  const exportReport = async () => {
    let outbox, actions;
    try { [outbox, actions] = await Promise.all([getSyncStatusSnapshot(), readRecentActions()]); }
    catch (error) { notify(`诊断摘要读取失败：${error.message}`, 'error'); return; }
    const generatedAt = new Date().toISOString();
    const report = {
      format: "shopeers-local-diagnostics",
      localCheck: { status: check.status, checkedAt: check.checkedAt, error: check.error || null },
      formatVersion: 1,
      applicationVersion: APP_VERSION,
      generatedAt,
      environment: "local-indexeddb",
      recordCount: summary?.recordCount ?? null,
      storage: {
        usageBytes,
        quotaBytes: quotaBytes || null,
      },
      lastBackup: lastBackup ? {
        generatedAt: lastBackup.generatedAt,
        recordCount: lastBackup.recordCount,
        sizeBytes: lastBackup.sizeBytes,
      } : null,
      sync: {
        provider: runtimeConfig.syncProvider,
        cloudConfigured: runtimeSummary.cloudConfigured,
        pendingCount: outbox.pendingCount,
        inFlightCount: outbox.inFlightCount,
        failedCount: outbox.failedCount,
        syncedCount: outbox.syncedCount,
      },
      recentActions: actions.map((event) => ({
        createdAt: event.createdAt,
        objectType: event.objectType,
        action: event.action,
      })),
    };
    const fileName = `shopeers-diagnostics-${localDateStamp(generatedAt)}.json`;
    triggerDownload(fileName, JSON.stringify(report, null, 2));
    notify(`已请求下载诊断摘要：${fileName}，请确认文件保存完成。`, "info");
  };

  return (
    <AppShell pageClass="diagnostics-page system-page">
      <PageHeader
        title="系统与备份"
        actions={<>
          <Button variant="ghost" onClick={() => {
            const target = document.getElementById('extensions');
            target?.focus({ preventScroll:true });
            target?.scrollIntoView({ block:'start' });
          }}>查看 ERP 连接</Button>
          <Button icon={RefreshCw} loading={refreshing} disabled={refreshing} onClick={refresh}>刷新状态</Button>
        </>}
      />
      {check.status === 'error' ? <div className="system-check-error" role="alert">本机检查失败：{check.error}<Button onClick={refresh} loading={refreshing} disabled={refreshing}>重试检查</Button></div> : null}

      <div className="diagnostic-meta"><span>应用 <strong className="mono">{APP_VERSION}</strong></span><span>环境 <strong className="mono">{RUNTIME_COPY.environment}</strong></span><span>云端协作 <strong className="mono">{runtimeSummary.cloudConfigured ? runtimeConfig.syncProvider : "未配置"}</strong></span><span>上次检查 <strong className="mono">{lastCheckedAt ? formatDateTime(lastCheckedAt) : "未运行"}</strong></span></div>

      <div className="diagnostic-card-grid system-local-cards">
        <Panel className="diagnostic-card"><Database size={22} /><div><h2>本机数据库</h2><Badge tone={check.status === 'error' ? 'danger' : summary ? "success" : "neutral"}>{check.status === 'error' ? '检查失败' : summary ? "可读取" : "读取中"}</Badge></div><strong className="mono">{summary ? `${summary.recordCount.toLocaleString("zh-CN")} 条` : "--"}</strong><p>{DESKTOP_RUNTIME ? "桌面工作站中的全部业务记录" : "当前浏览器中的全部业务记录"}</p></Panel>
        <Panel className="diagnostic-card"><HardDrive size={22} /><div><h2>{DESKTOP_RUNTIME ? "桌面存储" : "浏览器存储"}</h2><Badge tone={quotaBytes > 0 ? "success" : "neutral"}>{check.status !== 'ready' ? check.status === 'error' ? '未读取' : '读取中' : quotaBytes > 0 ? "已估算" : "未提供配额"}</Badge></div><strong className="mono">{check.status !== 'ready' || !storageEstimate ? '--' : formatBytes(usageBytes)}</strong><p>{check.status !== 'ready' ? '等待本机检查完成' : quotaBytes > 0 ? `${formatBytes(usageBytes)} / ${formatBytes(quotaBytes)}` : '当前环境未提供存储估算'}</p></Panel>
        <Panel className="diagnostic-card"><ShieldCheck size={22} /><div><h2>备份状态</h2><Badge tone={check.status !== 'ready' ? 'neutral' : lastBackup ? "success" : "warning"}>{check.status !== 'ready' ? check.status === 'error' ? '未读取' : '读取中' : lastBackup ? "有导出记录" : "尚未导出"}</Badge></div>
          <strong className="mono">{lastBackup ? (lastBackup.sizeBytes ? formatBytes(lastBackup.sizeBytes) : `${lastBackup.recordCount.toLocaleString("zh-CN")} 条`) : "--"}</strong>
          <p>{lastBackup ? `最近导出：${formatDateTime(lastBackup.generatedAt)}${lastBackup.sizeBytes ? ' · ' + lastBackup.recordCount.toLocaleString('zh-CN') + ' 条' : ''}，文件是否仍在磁盘需另行确认` : check.status === 'ready' ? "请先保存本机完整备份" : '等待本机检查完成'}</p>
        </Panel>
      </div>

      <p className="system-check-note">本机检查只读取记录数和存储占用。业务数据请在账本中核对，ERP 连接请单独检查。</p>
      <WorkspaceBackupTools check={check} />

      <Panel className="support-log-panel">
        <div>
          <h2>排错日志</h2>
          <p>遇到问题可在这台电脑导出日志，交给维护人员。日志包含最近 120 条页面事件和可用的桌面运行记录，不含原表、姓名、店名或订单号，不会自动上传。</p>
          {lastIssue && <p>最近一次问题　{formatDateTime(lastIssue.time)}　{lastIssue.page} · {lastIssue.description}{lastIssue.caseId && `（${lastIssue.caseId}）`}</p>}
          {!support.persisted && <p role="status">本机无法保存页面日志，请在关闭工作台前导出。</p>}
        </div>
        <SupportLogButton />
      </Panel>
      <section className="diagnostic-extension-section" id="extensions" tabIndex={-1} aria-labelledby="diagnostic-extension-title">
        <div className="diagnostic-section-heading">
          <div><h2 id="diagnostic-extension-title">ERP 助手与本机服务</h2><p>{DESKTOP_RUNTIME ? "ERP 助手随桌面版内置，可在这里检查连接。" : "检查浏览器扩展与本机收件服务；安装入口仍保留在对应业务页面。"}</p></div>
          <Badge tone={DESKTOP_RUNTIME ? "success" : "info"}>{DESKTOP_RUNTIME ? "桌面内置" : "浏览器扩展"}</Badge>
        </div>
        <div className="diagnostic-extension-grid">
          <div className="diagnostic-extension-group"><ErpAssistantSetup diagnostics /></div>
        </div>
      </section>

      <details className="system-advanced" onToggle={event => setSyncOpen(event.currentTarget.open)}><summary>高级：云端协作</summary>
        {syncOpen && sync.error && <p role="alert">同步状态读取失败：{sync.error}</p>}
        <Panel className="diagnostic-card"><CloudOff size={22} /><div><h2>云端协作</h2><Badge tone={syncHealth?.status === "ok" ? "success" : runtimeSummary.cloudConfigured ? "info" : "neutral"}>{syncHealth?.status === "ok" ? "服务正常" : runtimeSummary.cloudConfigured ? "已配置" : "未配置"}</Badge></div><strong className="mono">{syncHealth?.backend ?? (runtimeSummary.cloudConfigured ? runtimeConfig.syncProvider : "仅本机")}</strong><p>{syncHealth?.status === "error" ? syncHealth.message : runtimeSummary.cloudConfigured ? "同步端点已配置，可上传本地审计 outbox" : "当前数据不会自动上传或与其他成员同步"}</p><footer><span>待上传审计：{syncStatus?.retryableCount ?? "读取中"}</span><span className="diagnostic-card-actions"><button className="diagnostic-sync-button" disabled={checkingSyncHealth || !runtimeSummary.cloudConfigured} onClick={checkSyncHealth}><RefreshCw size={13} />{checkingSyncHealth ? "检查中" : "检查服务"}</button><button className="diagnostic-sync-button" disabled={syncing || !runtimeSummary.cloudConfigured || !(syncStatus?.retryableCount > 0)} onClick={syncNow}><CloudUpload size={13} />{syncing ? "同步中" : "立即同步"}</button></span></footer></Panel>
      </details>

      <Panel className="trace-panel">
        <div className="panel-header">
          <div className="panel-title"><Activity size={20} /><h2>近期操作记录</h2><Badge>最近 20 条</Badge></div>
          <div className="action-row"><Button icon={Copy} onClick={copySummary}>复制摘要</Button><Button icon={Download} onClick={exportReport}>导出摘要</Button></div>
        </div>
        <details className="diagnostic-log-details" onToggle={event => setLogsOpen(event.currentTarget.open)}>
          <summary>查看操作详情{diagnostics?.tableCounts ? `（${Math.min(20, diagnostics.tableCounts.auditEvents ?? 0)} 条）` : ''}</summary>
        <div className="terminal-log">
          {recentEvents.map((event) => {
            const item = event.description;
            const logTone = item.tone === "success" ? "info" : item.tone;
            return <div className="log-line" key={event.id}><span className="log-time">[{formatDateTime(event.createdAt)}]</span><strong className={`log-${logTone}`}>{item.title}</strong><span className="log-source">[{event.objectType ?? "workspace"}]</span><span>{item.detail}</span></div>;
          })}
          {logsOpen && recentEvents.length === 0 ? <p className="log-awaiting">{logs.error ? `操作记录读取失败：${logs.error}` : logs.data ? '暂无本机操作记录。导入销售台账、保存商品或导出备份后会显示在这里。' : '正在读取操作记录…'}</p> : null}
        </div>
        </details>
      </Panel>

      <div className="diagnostic-links"><span>系统与备份</span><span>数据模式：<code>本机 IndexedDB</code></span><span>云端协作：<code>{syncHealth?.status === "ok" ? "服务正常" : runtimeSummary.cloudConfigured ? "已配置" : "未配置"}</code></span></div>
    </AppShell>
  );
}
