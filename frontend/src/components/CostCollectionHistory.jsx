import { useState } from 'react';
import ErpCollectionProgress from './ErpCollectionProgress';
import { originalCostScope, erpCollectionPresentation, erpCostCollectionTiming } from '../domain/erpCollectionStatus';

export default function CostCollectionHistory({ tasks, period, inboxes, requests, loading, error, onRefresh, currentTaskId, onShowCurrent }) {
  const [expanded, setExpanded] = useState(null);
  const byId = new Map(requests.map(request => [request.id, request]));
  const records = tasks.filter(task => task.runMode !== 'catalog' || task.batches?.some(batch => batch.deliveryId));

  return <section id="erp-cost-history" className="cost-history" aria-labelledby="erp-cost-history-title" tabIndex={-1}>
    <header>
      <h2 id="erp-cost-history-title">成本采集记录</h2>
      <span>{period} · 全部店铺{!loading && !error && records.length > 0 && ' · '+records.length+' 次'}</span>
    </header>
    {error && <p role="alert">采集记录读取失败。{records.length > 0 && '下方为上次读取的记录。'} <button type="button" className="inline-link" onClick={onRefresh}>重新读取</button></p>}
    {!records.length && !error && <p role="status">{loading ? '正在读取采集记录…' : '本账本暂无成本采集记录。'}</p>}
    {records.map(task => {
      const original = originalCostScope(task, byId.get(task.requestId));
      const id = task.taskId ?? task.requestId;
      const current = currentTaskId != null && id === currentTaskId;
      const timing = erpCostCollectionTiming(task);
      const date = timing.endedAt ?? task.createdAt;
      const time = date && Number.isFinite(Date.parse(date)) ? new Date(date).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' }) : task.ledgerPeriod;
      return <div key={id}><button type="button" className="cost-history-entry"
        aria-expanded={current ? undefined : expanded === id} aria-controls={current ? 'erp-collection-progress' : undefined}
        onClick={current ? onShowCurrent : () => setExpanded(expanded === id ? null : id)}>
        <strong>{original.stores.length ? '店铺 '+original.stores.join('、') : '店铺未记录'}</strong>
        <span>{time} · {current ? '查看当前进度' : timing.completed ? '成本已送达' : erpCollectionPresentation(task).title}</span>
        <span>{original.total ? '本次 '+original.total+' 款' : '原范围未记录'}{original.skuCount > 0 && ' / '+original.skuCount+' 个 SKU'}</span>
      </button>{!current && expanded === id && <ErpCollectionProgress historical originalScope={original} task={task} inboxes={inboxes}/>}</div>;
    })}
  </section>;
}
