import { useEffect, useRef, useState } from 'react';
import VariantDiscovery from './VariantDiscovery';
import { Archive, ChevronDown, CloudDownload } from 'lucide-react';
import { Button, Panel } from './UI';
import { useErpCollectionTasks } from '../hooks/useErpCollectionTasks';
import { controlErpCollectionTask } from '../lib/erpInboxTransport';
import { catalogTaskScope, erpCollectionPresentation, isSettledCatalogQuery, unmatchedCatalogDrafts } from '../domain/erpCollectionStatus';
import ErpCollectionProgress from './ErpCollectionProgress';
import ErpCollectionLauncher from './ErpCollectionLauncher';
import { prepareProductArchiveCollection, requestPrestorageCatalog } from '../data/repositories/erpCatalogRepository';

function describeTask(task) {
  const view = erpCollectionPresentation(task), scope = catalogTaskScope(task);
  const active = view.running || view.state === 'queued';
  const attempted = task.runMode === 'catalog' || task.batches.some(batch => batch.catalogStatus);
  const complete = task.batches.every(batch => batch.catalogStatus === 'completed');
  const stores = [...new Set((task.expectedSkus ?? task.requestSnapshot?.expectedSkus ?? []).map(row => row.store).filter(Boolean))];
  const state = complete ? '已取回' : active ? '进行中' : attempted ? '待补采' : '可获取';
  const shop = stores.length > 1 ? `${stores.length} 家店铺` : stores.length ? `店铺 ${stores[0]}` : '';
  const label = [task.catalogOnly ? '预存区' : task.ledgerPeriod, shop, `${scope.total} 款商品`, scope.skuCount ? `${scope.skuCount} 个 SKU` : '', state].filter(Boolean).join(' · ');
  const priority = complete ? 3 : active ? 0 : attempted ? 1 : 2;
  return { task, scope, active, attempted, complete, label, priority, size: scope.skuCount || scope.total };
}

export default function ProductCollectionTools({ workspaceId, prestorageGroups, filterPending = false, requestedTask, onSelectTask, focusCollection = false }) {
  const collection = useErpCollectionTasks(workspaceId);
  const [selected, setSelected] = useState(''), [busy, setBusy] = useState(false), [failure, setFailure] = useState(null);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState(null);
  const [launching, setLaunching] = useState(false);
  const [managing, setManaging] = useState(null);
  const lastTask = useRef(null);
  const scopes = collection.tasks.filter(task => !task.discoverVariants && task.workspaceId === workspaceId && !['stopped', 'invalidated'].includes(task.status)
    && task.batches?.length && (task.catalogOnly || task.batches.every(batch => batch.deliveryId))).map(describeTask)
    .sort((a, b) => a.priority - b.priority || String(b.task.ledgerPeriod).localeCompare(String(a.task.ledgerPeriod))
      || b.size - a.size || String(b.task.createdAt).localeCompare(String(a.task.createdAt)));
  const selection = requestedTask || selected;
  const current = selection ? scopes.find(item => item.task.taskId === selection) : scopes[0];
  const task = current?.task;
  const otherRunning = collection.tasks.find(item => {
    if (item.taskId === task?.taskId || item.workspaceId !== workspaceId) return false;
    const view = erpCollectionPresentation(item);
    return view.running || view.state === 'queued';
  });
  const startedHere = Boolean(notice?.taskId && notice.taskId === selection);
  const awaitingTask = startedHere && !task && !collection.error && !collection.tasks.some(item => item.taskId === selection);
  const error = failure?.taskId === task?.taskId ? failure?.message : '';
  const retryGroups = unmatchedCatalogDrafts(current?.scope, prestorageGroups);
  const settled = isSettledCatalogQuery(task);
  const needsAttention = Boolean(error || (current?.attempted && !current.complete &&
    (!settled || selection || retryGroups.length || current.scope.matches.unconfirmed)));
  const open = managing ?? (needsAttention || focusCollection && !current?.complete);
  useEffect(() => {
    const wasPending = lastTask.current?.taskId === task?.taskId && lastTask.current?.complete === false;
    lastTask.current = { taskId: task?.taskId, complete: current?.complete };
    if ((wasPending || startedHere) && current?.complete) setManaging(null);
  }, [task?.taskId, current?.complete, startedHere]);
  useEffect(() => {
    // Only jump to a task opened from elsewhere. A local launch leaves the
    // button and its completion status visible when the progress panel closes.
    if (!focusCollection || collection.loading || startedHere) return;
    const panel = document.getElementById('product-archive-collection') ?? document.getElementById('product-archive-entry');
    panel?.scrollIntoView?.({ block: 'start' });
    panel?.focus({ preventScroll: true });
  }, [focusCollection, collection.loading, selection, startedHere]);
  const runtime = window.shopeersDesktopRuntime;
  const cannotStart = filterPending || busy || awaitingTask || collection.loading || !!collection.error || current?.active || !!otherRunning;
  async function startPrestorage(groups) {
    if (cannotStart || inFlight.current || !runtime?.startErpCollection || !groups?.length) return;
    inFlight.current = true;
    setBusy(true);
    setLaunching(true);
    setNotice(null);
    setFailure(null);
    try {
      const { request, skipped } = await requestPrestorageCatalog({ workspaceId, groups });
      const result = await runtime.startErpCollection({ workspaceId, ledgerId: null, requestId: request.id, mode: 'catalog' });
      if (!result?.ok || !result.taskId) throw new Error(result?.error || '预存区档案获取尚未启动，请重试。');
      setManaging(null);
      (onSelectTask ?? setSelected)(result.taskId);
      setNotice({ taskId: result.taskId, skipped, message: `本次核对 ${request.platformSkcs.length} 款 · ${request.confirmedSkus.length} 个 SKU`
        + (skipped ? `，已跳过 ${skipped} 款无法确认归属的商品` : '') });
    } catch (cause) {
      setNotice({ error: true, message: cause.message });
    } finally {
      collection.refresh();
      inFlight.current = false;
      setLaunching(false);
      setBusy(false);
    }
  }
  async function control(action, refresh = false) {
    const continuing = ['catalog', 'resume', 'retry_failed'].includes(action);
    if (!task || inFlight.current || continuing && otherRunning) return;
    inFlight.current = true; setBusy(true); setFailure(null);
    setSelected(task.taskId);
    try {
      if (continuing) await prepareProductArchiveCollection(task);
      await controlErpCollectionTask(task.taskId, { workspaceId, action: continuing ? 'request_resume' : action,
        requestId: task.requestId, scopeHash: task.scopeHash, filters: task.filters,
        ...(continuing ? { mode: 'catalog', catalogMode: 'on_demand', refreshCatalog: refresh } : {}) });
      let result = { ok: true };
      if (continuing && runtime?.startErpCollection) {
        result = await runtime.startErpCollection({ workspaceId, ledgerId: task.ledgerId, requestId: task.requestId, mode: 'catalog' });
        if (!result?.ok) throw new Error(result?.error || '商品档案获取尚未启动，请重试。');
      }
      collection.refresh();
      return result;
    } catch (cause) {
      if (action !== 'catalog') setFailure({ taskId: task.taskId, message: cause.message });
      return { ok: false, error: cause.message };
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <><div className="product-archive-actions">
    {prestorageGroups && runtime?.startErpCollection && <Button icon={CloudDownload} loading={launching || awaitingTask}
      title="按当前筛选从 ERP 补取名称、图片、属性和供应商链接，保留人工填写的资料和核算成本"
      disabled={!prestorageGroups.length || cannotStart}
      onClick={() => startPrestorage(prestorageGroups)}>补取 ERP 档案 · {prestorageGroups.length} 款</Button>}
    {prestorageGroups && <VariantDiscovery workspaceId={workspaceId} groups={prestorageGroups} disabled={filterPending || busy}/>}
    <Button id="product-archive-entry" className="product-archive-toggle" icon={Archive} aria-expanded={open}
    aria-controls={open ? 'product-archive-collection' : undefined} onClick={() => setManaging(!open)}>
    获取商品档案<ChevronDown size={14} aria-hidden="true" />
  </Button></div>
  {prestorageGroups && notice && (notice.error || startedHere && (task || awaitingTask) && (!settled || !!notice.skipped))
    && <div className="product-archive-notice" role={notice.error ? 'alert' : 'status'}>
      {current?.complete && <strong>ERP 档案查询完成 · </strong>}{notice.message}
      {current?.complete && '。资料齐全的商品将进入商品库，仍有缺项的留在预存区。'}
    </div>}
  {open && <Panel id="product-archive-collection" tabIndex={-1} className="product-collection-tools">
    <div className="product-archive-entry">
      <div><h2>从 ERP 补齐商品资料</h2><p>{task?.catalogOnly ? '按预存区已核对的 SKC 与 SKU' : '按原采集批次匹配商品'}，补齐名称、图片、属性和供应商链接。已人工维护的字段优先。</p></div>
      <div className="product-archive-action"><ErpCollectionLauncher key={task?.taskId ?? 'empty'} workspaceId={workspaceId} ledgerId={task?.ledgerId} requestId={task?.requestId}
        mode="catalog" task={task} ready={Boolean(task) && !busy && !otherRunning && !collection.error}
        onStart={() => control('catalog', current.complete)} onStarted={collection.refresh} /></div>
    </div>
    {scopes.length > 0 && <label className="product-catalog-source">采集批次 <select className="select-input" disabled={busy} value={task?.taskId ?? ''} onChange={event => {
      setManaging(true);
      (onSelectTask ?? setSelected)(event.target.value);
    }}>
      {!task && <option value="">选择采集批次</option>}
      {scopes.map(({ task: item, label }) => <option key={item.taskId} value={item.taskId}>{label}</option>)}</select></label>}
    {!task && <p role="status">{awaitingTask ? '已启动，正在读取商品档案进度…' : collection.loading ? '正在读取可复用的商品范围…' : selection ? '原采集任务已停止或范围已失效，请选择其他获取范围。' : prestorageGroups?.length && runtime?.startErpCollection ? '可直接按当前筛选补取 ERP 档案。' : '暂无可复用的 SKU 对应关系。完成成本采集后即可一键获取。'}</p>}
    {task && otherRunning && <p role="status">{otherRunning.ledgerPeriod} 的采集正在进行，结束后可启动当前范围。</p>}
    {current?.attempted && !current.complete && <ErpCollectionProgress task={task} showCatalog catalogOnly onControl={control}
      catalogRetry={runtime?.startErpCollection && retryGroups.length > 0 && <Button icon={CloudDownload}
        title="仅查询当前筛选中，上次未匹配到全部 SKU 的预存商品" disabled={cannotStart}
        onClick={() => startPrestorage(retryGroups)}>仅重试未完整匹配的 {retryGroups.length} 款</Button>}
      busy={busy} error={error || collection.error} statusError={collection.error} />}
    {!runtime?.startErpCollection ? <p role="status">后台获取在 Windows 桌面版中使用。</p> : null}
    {(error || collection.error) && (!current?.attempted || current.complete) ? <p role="alert">{error || collection.error}</p> : null}
  </Panel>}</>;
}
