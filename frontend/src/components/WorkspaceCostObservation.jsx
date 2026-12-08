import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { PackageSearch } from 'lucide-react';
import { readTopCostProducts } from '../data/repositories/workspaceCostObservation';
import { LOWEST_ACCOUNTING } from '../domain/inventoryAccounting';
import { groupedCurrency } from '../domain/profitAmounts';
import { productProfitHref } from '../lib/trendNavigation';
import { Button } from './UI';

function ObservationRow({ row, navigate }) {
  const range = row.minUnit !== row.maxUnit;
  const pending = row.profit == null;
  const specification = row.specifications?.join('、');
  return <button type="button" className="reference-mini-row"
    title={[specification, row.sku, row.period+' 商品核算', '排名销售额 '+groupedCurrency(row.recentRevenue)].filter(Boolean).join(' · ')}
    onClick={() => navigate(productProfitHref(row))}>
    <span><strong className={specification ? 'observation-spec' : 'mono'}>{specification || row.sku}</strong>
      {specification && <small className="mono">{row.sku}</small>}
      <small>{row.period} · {row.stores.length} 家店</small></span>
    <span title={range ? '各店采用单价的最低值和最高值' : undefined}>
      {row.minUnit == null ? '待核' : groupedCurrency(row.minUnit)}
      {range && <span className="reference-price-end">至 {groupedCurrency(row.maxUnit)}</span>}
    </span>
    <span className={Number(row.profit) < 0 ? 'danger-text' : ''}>
      {pending ? (row.minUnit == null ? '待核成本' : '部分待核') : groupedCurrency(row.profit)}
    </span>
  </button>;
}

function ObservationRows({ workspaceId, refresh, navigate }) {
  const [attempt, setAttempt] = useState(0);
  const result = useLiveQuery(async () => {
    if (!workspaceId) return null;
    try {
      return { rows: await readTopCostProducts(workspaceId) };
    } catch (error) { return { error: error.message }; }
  }, [workspaceId, refresh, attempt], null);
  if (!result) return <p role="status">正在读取商品成本观察…</p>;
  if (result.error) return <div role="alert">商品成本观察读取失败 · {result.error}<Button onClick={() => setAttempt(value => value + 1)}>重试读取</Button></div>;
  if (!result.rows.length) return <p>尚无销售记录，请先导入月度台账。</p>;
  const mode = result.rows[0].mode === LOWEST_ACCOUNTING ? '最低成本核算' : '常规核算';
  return <div className="reference-mini-table">
    <p>全部店铺 · {mode} · 显示各商品最近销售月</p>
    <div className="reference-mini-head"><span>台账规格 / SKU</span><span>采用单价</span><span>商品利润</span></div>
    {result.rows.map(row => <ObservationRow key={row.key} row={row} navigate={navigate} />)}
    <p>按各 SKU 最近三个有销售记录月份的销售额排名。点击一行可核对各店明细。</p>
  </div>;
}

export default function WorkspaceCostObservation({ workspaceId, refresh, navigate }) {
  const [open, setOpen] = useState(true);
  return <details open={open} className="dashboard-widget reference-widget workspace-disclosure" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span><PackageSearch size={17} />商品成本观察</span><span className="widget-count">前 5 名</span></summary>
    {open ? <ObservationRows key={workspaceId} workspaceId={workspaceId} refresh={refresh} navigate={navigate} /> : null}
  </details>;
}
