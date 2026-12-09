import { useEffect, useRef, useState } from 'react';
import { Panel } from './UI';
import { useErpCollectionTasks } from '../hooks/useErpCollectionTasks';
import { controlErpCollectionTask } from '../lib/erpInboxTransport';
import { catalogTaskScope, erpCollectionPresentation } from '../domain/erpCollectionStatus';
import ErpCollectionProgress from './ErpCollectionProgress';
import ErpCollectionLauncher from './ErpCollectionLauncher';
import { prepareProductArchiveCollection } from '../data/repositories/erpCatalogRepository';

function describeTask(task) {
  const view = erpCollectionPresentation(task), scope = catalogTaskScope(task);
  const active = view.running || view.state === 'queued';
  const attempted = task.runMode === 'catalog' || task.batches.some(batch => batch.catalogStatus);
  const complete = task.batches.every(batch => batch.catalogStatus === 'completed');
  const stores = [...new Set((task.expectedSkus ?? task.requestSnapshot?.expectedSkus ?? []).map(row => row.store).filter(Boolean))];
  const state = active ? '进行中' : complete ? '已取回' : attempted ? '待补采' : '可获取';
  const label = [task.ledgerPeriod, stores.length === 1 ? `店铺 ${stores[0]}` : null, `${scope.total} 个 SKC`, scope.skuCount ? `${scope.skuCount} 个 SKU` : null, state].filter(Boolean).join(' · ');
  return { task, active, attempted, complete, label, priority: active ? 0 : attempted && !complete ? 1 : 2, size: scope.skuCount || scope.total };
}

export default function ProductCollectionTools({ workspaceId, requestedTask, onSelectTask, focusCollection = false }) {
  const collection = useErpCollectionTasks(workspaceId);
  const [selected, setSelected] = useState(''), [busy, setBusy] = useState(false), [failure, setFailure] = useState(null);
  const inFlight = useRef(false);
  const scopes = collection.tasks.filter(task => task.workspaceId === workspaceId && !['stopped', 'invalidated'].includes(task.status)
    && task.batches?.length && task.batches.every(batch => batch.deliveryId)).map(describeTask)
    .sort((a, b) => a.priority - b.priority || String(b.task.ledgerPeriod).localeCompare(String(a.task.ledgerPeriod))
      || b.size - a.size || String(b.task.createdAt).localeCompare(String(a.task.createdAt)));
  const selection = requestedTask ?? selected;
  const current = selection ? scopes.find(item => item.task.taskId === selection) : scopes[0];
  const task = current?.task;
  const otherRunning = collection.tasks.find(item => {
    if (item.taskId === task?.taskId || item.workspaceId !== workspaceId) return false;
    const view = erpCollectionPresentation(item);
    return view.running || view.state === 'queued';
  });
  const error = failure?.taskId === task?.taskId ? failure?.message : '';
  useEffect(() => {
    if (!focusCollection || collection.loading) return;
    const panel = document.getElementById('product-archive-collection');
    panel?.scrollIntoView?.({ block: 'start' });
    panel?.focus({ preventScroll: true });
  }, [focusCollection, collection.loading, selection]);
  const runtime = window.shopeersDesktopRuntime;
  async function control(action, refresh = false) {
    const continuing = ['catalog', 'resume', 'retry_failed'].includes(action);
    if (!task || inFlight.current || continuing && otherRunning) return;
    inFlight.current = true; setBusy(true); setFailure(null);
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
      if (!continuing) setFailure({ taskId: task.taskId, message: cause.message });
      return { ok: false, error: cause.message };
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Panel id="product-archive-collection" tabIndex={-1} className="product-collection-tools">
    <div className="product-archive-entry">
      <div><h2>获取商品档案</h2><p>点击后后台获取 ERP 表格档案，自动匹配并补齐名称、图片、属性和 1688 链接。</p>
        <p>可继续使用工作台；已有人工资料优先，采购单价不进入月度正式成本。</p>
      </div>
      <div className="product-archive-action"><ErpCollectionLauncher key={task?.taskId ?? 'empty'} workspaceId={workspaceId} ledgerId={task?.ledgerId} requestId={task?.requestId}
        mode="catalog" task={task} ready={Boolean(task) && !busy && !otherRunning && !collection.error}
        onStart={() => control('catalog', current.complete)} onStarted={collection.refresh} /></div>
    </div>
    {scopes.length > 0 && <label className="product-catalog-source">获取范围 <select className="select-input" disabled={busy} value={task?.taskId ?? ''} onChange={event => (onSelectTask ?? setSelected)(event.target.value)}>
      {!task && <option value="">选择获取范围</option>}
      {scopes.map(({ task: item, label }) => <option key={item.taskId} value={item.taskId}>{label}</option>)}</select></label>}
    {!task && <p role="status">{collection.loading ? '正在读取可复用的商品范围…' : selection ? '原采集任务已停止或范围已失效，请选择其他获取范围。' : '暂无可复用的 SKU 对应关系。完成成本采集后即可一键获取。'}</p>}
    {task && otherRunning && <p role="status">{otherRunning.ledgerPeriod} 的采集正在进行，结束后可启动当前范围。</p>}
    {current?.attempted && <ErpCollectionProgress task={task} showCatalog catalogOnly onControl={control} busy={busy} error={error || collection.error} statusError={collection.error} />}
    {!runtime?.startErpCollection ? <p role="status">后台获取在 Windows 桌面版中使用。</p> : null}
    {(error || collection.error) && task?.runMode !== 'catalog' ? <p role="alert">{error || collection.error}</p> : null}
  </Panel>;
}
