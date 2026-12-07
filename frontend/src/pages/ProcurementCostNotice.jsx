import { useEffect, useRef } from 'react';
import { Button } from '../components/UI';

export default function ProcurementCostNotice({ results, recent, waiting, store, canStart, onCollect }) {
  const panel = useRef(null);
  const shown = useRef(null);
  const recentIds = recent?.batchIds ?? [];
  const visible = results.filter(source => recentIds.includes(source.id) ||
    ((store === 'all' || store === source.store) && (source.loading || source.missing > 0)));
  useEffect(() => {
    if (recent && recent !== shown.current && panel.current) {
      shown.current = recent;
      panel.current.focus({preventScroll:true});
      panel.current.scrollIntoView?.({block:'nearest'});
    }
  },[recent, visible.length, waiting]);
  if (!waiting && !visible.length) return null;
  return <section className="procurement-cost-notice" aria-label="代采成本核对" tabIndex={-1} ref={panel}>
    <strong>代采成本核对</strong>
    {waiting && <p role="status">正在核对本次导入的代采 SKU…</p>}
    {visible.map(source => <div className="procurement-cost-source" key={source.id}>
      <div><strong>{source.store} · {source.fileName}</strong>
        <p role="status">{source.loading ? '正在核对这份文件的成本…' : source.missing
          ? source.skus.length+' 个 SKU 中有 '+source.missing+' 个缺成本。补齐后自动更新代采利润。'
          : source.skus.length+' 个 SKU 成本已齐，代采利润已按本月费率核算。'}</p>
        {source.conflicts > 0 && <p>{source.conflicts} 个 SKU 的 SKC 归属有冲突，请核对台账。</p>}
        {source.awaiting > 0 && <p>{source.awaiting} 个 SKU 的 ERP 证据正在等待本机核算。</p>}
      </div>
      {!source.loading && source.scope.expectedSkus.length > 0 &&
        <Button disabled={!canStart} onClick={() => onCollect(source)}>补采本批缺成本（{source.scope.expectedSkus.length}）</Button>}
    </div>)}
  </section>;
}
