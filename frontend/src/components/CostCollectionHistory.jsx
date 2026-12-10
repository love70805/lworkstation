import { useState } from 'react';
import ErpCollectionProgress from './ErpCollectionProgress';
import { canonicalStore } from '../domain/batchSalesImport';
import { originalCostScope, erpCollectionPresentation, erpCostCollectionTiming } from '../domain/erpCollectionStatus';

export default function CostCollectionHistory({ tasks, store, inboxes, requests }) {
  const [open, setOpen] = useState(false), [expanded, setExpanded] = useState(null);
  const byId = new Map(requests.map(request => [request.id,request]));
  const records = tasks.map(task => ({task, original:originalCostScope(task,byId.get(task.requestId))})).filter(({task, original}) => {
    const shops = original.stores;
    return (!store || store === 'all' || shops.some(name => canonicalStore(name) === canonicalStore(store))) &&
      (task.runMode !== 'catalog' || task.batches?.some(batch => batch.deliveryId));
  });
  if (!records.length) return null;
  return <details id="erp-cost-history" className="profit-task-record" onToggle={event => {
    setOpen(event.currentTarget.open); if (!event.currentTarget.open) setExpanded(null);
  }}><summary>查看成本采集历史</summary>
    {open && <div className="cost-history-list">{records.map(({task, original}) => {
      const shops = original.stores;
      const timing = erpCostCollectionTiming(task);
      const id = task.taskId ?? task.requestId;
      const date = timing.endedAt ?? task.createdAt;
      const time = date && Number.isFinite(Date.parse(date)) ? new Date(date).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) : task.ledgerPeriod;
      return <div key={id}><button type="button" className="cost-history-entry" aria-expanded={expanded === id} onClick={() => setExpanded(expanded === id ? null : id)}>
        <strong>{shops.length ? '店铺 '+shops.join('、') : '店铺未记录'}</strong>
        <span>{time} · {timing.completed ? '成本已送达' : erpCollectionPresentation(task).title}</span>
        <span>{original.total ? '本次 '+original.total+' 款' : '原范围未记录'}{original.skuCount > 0 && ' / '+original.skuCount+' 个 SKU'}</span>
      </button>{expanded === id && <ErpCollectionProgress historical originalScope={original} task={task} inboxes={inboxes}/>}</div>;
    })}</div>}
  </details>;
}
