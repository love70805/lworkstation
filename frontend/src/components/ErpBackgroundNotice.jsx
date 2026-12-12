import { useSyncExternalStore } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AlertCircle, Info, LoaderCircle } from 'lucide-react';
import { catalogTaskScope, erpCollectionPresentation, isActiveErpCollection, isSettledCatalogQuery } from '../domain/erpCollectionStatus';
import { readErpCollectionActivity, subscribeErpCollectionActivity } from '../lib/erpCollectionActivity';
import { profitWorkspaceHref } from '../lib/workspaceNavigation';
import { requestErpInboxRefresh } from '../lib/erpInboxEvents';

export function revealErpCollectionProgress() {
  const panel = document.getElementById('erp-collection-progress') ?? document.getElementById('erp-cost-history') ?? document.getElementById('erp-cost-history-toggle');
  const record = panel?.closest('details');
  if (record) record.open = true;
  panel?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  panel?.focus({ preventScroll: true });
}

export function ErpBackgroundNoticeContent({ tasks = [], error = '', receiptError = '' }) {
  const onProductList = useLocation().pathname.replace(/\/$/, '') === '/products';
  const isCatalog = task => task?.runMode === 'catalog' || erpCollectionPresentation(task).state === 'catalog_running'
    || task?.catalogMode !== 'on_demand' && task?.phase === 'catalog' && task.batches?.some(batch => batch.catalogStatus === 'failed');
  const active = tasks.filter(task => isActiveErpCollection(task) && (error || (!isSettledCatalogQuery(task)
    && !(onProductList && isCatalog(task) && (task.catalogOnly || task.batches?.every(batch => batch.deliveryId))))));
  const task = active.find(item => erpCollectionPresentation(item).running) ?? active[0] ?? (receiptError ? tasks[0] : null);
  if (!task && !receiptError) return null;
  const view = erpCollectionPresentation(task);
  const hasError = Boolean(error || receiptError);
  const Icon = hasError ? AlertCircle : view.running ? LoaderCircle : view.tone === 'warning' ? AlertCircle : Info;
  const count = (task?.batches ?? []).reduce((sum, batch) => sum + (batch.deliveryId ? batch.platformSkcs.length : 0), 0);
  const total = (task?.batches ?? []).reduce((sum, batch) => sum + batch.platformSkcs.length, 0);
  const catalog = !receiptError && isCatalog(task);
  const scope = catalogTaskScope(task);
  return <div className={`erp-background-notice erp-activity-${hasError ? 'warning' : view.tone}`} role="status" aria-live="polite">
    <Icon size={20} className={!hasError && view.running ? 'spin' : ''} aria-hidden="true" />
    <div className="erp-background-copy"><strong>{receiptError ? '成本回传处理遇到问题' : error ? '后台采集状态暂无法确认' : view.title}</strong>
      {task && <span>{task.catalogOnly ? '预存区' : task.ledgerPeriod} · {catalog ? `商品资料已检查 ${scope.checked} / ${scope.total}` : `成本已送达 ${count} / ${total}`} 个 SKC{active.length > 1 ? ` · 另有 ${active.length - 1} 个任务` : ''}</span>}
      <small>{receiptError ? `${receiptError} 系统会自动重试；是否计入利润请查看成本采用明细。` : error ? `连接检查失败：${error}。已收到结果保留，连接恢复后自动刷新状态。` : view.description}</small>
    </div>
    {receiptError ? <button type="button" className="button button-ghost" onClick={requestErpInboxRefresh}>重试处理</button> : null}
    <Link className="button button-ghost" to={catalog ? `/products?collection=1&task=${encodeURIComponent(task.taskId)}` : profitWorkspaceHref(task ? `ledger=${encodeURIComponent(task.ledgerId)}` : '', 'detail') + (receiptError ? '' : '#erp-collection-progress')} onClick={() => { if (!receiptError && !catalog) window.setTimeout(revealErpCollectionProgress, 0); }}>{receiptError ? '查看待处理成本' : catalog ? '查看商品档案进度' : '查看采集状态'}</Link>
  </div>;
}

export default function ErpBackgroundNotice({ workspaceId }) {
  const activity = useSyncExternalStore(subscribeErpCollectionActivity,
    () => readErpCollectionActivity(workspaceId), () => readErpCollectionActivity(workspaceId));
  return <ErpBackgroundNoticeContent {...activity} />;
}
