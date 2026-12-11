import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ChevronRight } from 'lucide-react';
import { readTrendDeductions } from '../data/repositories/trendDeductions';
import { CostFraction, groupedAmount, displayMoneyToCents } from '../domain/profitAmounts';
import { salesStoreKey } from '../domain/salesChartModel';
import { Button } from './UI';
import '../styles/ledgerChecks.css';

export function reconciliationRow(month, deduction) {
  const totals = month.monthTotalsExact;
  const applied = totals.profitExact == null ? null : CostFraction.from(totals.profitFraction ?? totals.profitExact);
  const dispatch = month.hasDispatch ? CostFraction.from(totals.dispatchAmountExact ?? 0) : null;
  const shops = new Set(month.monthlySegments.filter(row => !row.dispatchOnly).map(row => salesStoreKey(row.store)));
  const complete = deduction && [...shops].every(key => deduction.covered.has(key));
  const charge = deduction && [...shops].reduce((sum,key) => sum.plus(deduction.byStore.get(key) ?? 0), CostFraction.from(0));
  return {
    sales: applied?.minus(dispatch ?? 0), dispatch, charge, partial:deduction && !complete,
    net: complete ? applied?.minus(charge) : null,
    status: !applied ? '待核成本' : !complete ? '待补扣款' : '',
  };
}
const show = value => groupedAmount(value.decimal(),2);
const showDeductionAmount = value => groupedAmount(displayMoneyToCents(value.decimal()),2);

function MonthlyRows({workspaceId, months}) {
  const [attempt,retry] = useState(0);
  const ids = JSON.stringify(months.map(month => month.ledgerId));
  const result = useLiveQuery(async () => {
    try { return {ids, byMonth:await readTrendDeductions(workspaceId,JSON.parse(ids))}; }
    catch (error) { return {ids, error:error.message}; }
  },[workspaceId,ids,attempt]);
  if (result?.ids !== ids) return <p role="status">正在读取月度扣款…</p>;
  if (result.error) return <p role="alert">{result.error}<Button onClick={() => retry(v => v+1)}>重试</Button></p>;
  const rows = months.map(month => ({period:month.period,cutoff:month.isCurrent && month.cutoff,incomplete:month.incompleteSource,...reconciliationRow(month,result.byMonth.get(month.ledgerId))}));
  const sum = key => {
    const amounts = rows.map(row => row[key]);
    if (amounts.every(item => item == null) || (key !== 'dispatch' && amounts.some(item => item == null))) return '—';
    const total = amounts.reduce((total,item) => total.plus(item ?? 0),CostFraction.from(0));
    return key === 'charge' || key === 'net' ? showDeductionAmount(total) : show(total);
  };
  return <>
    <p>扣款后利润 = 商品利润 + 已录代发节省 − 月度扣款。扣款不分摊到每天，负数表示返还。</p>
    <div className="ledger-check-scroll" tabIndex={0} role="region" aria-label="月度利润对账">
      <table className="ledger-check-table">
        <thead><tr>{['月份','商品利润','代发节省','月度扣款','扣款后利润'].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.period}>
          <th scope="row">{row.period}{row.cutoff && <small>截至 {row.cutoff.slice(5)}</small>}{row.incomplete && <small>按已导入记录</small>}</th>
          <td>{row.sales ? show(row.sales) : '待核'}</td>
          <td>{row.dispatch ? show(row.dispatch) : '未录入'}</td>
          <td>{row.charge ? showDeductionAmount(row.charge) : '未录入'}{row.partial && <small>未录齐</small>}</td>
          <td className={row.net?.n < 0n ? 'danger-text' : ''}>{row.net ? showDeductionAmount(row.net) : row.status}</td>
        </tr>)}</tbody>
        {rows.length>1 && <tfoot><tr><th scope="row">已知月份</th><td>{sum('sales')}</td><td>{sum('dispatch')}<small>已录 {rows.filter(row=>row.dispatch != null).length}/{rows.length} 个月</small></td>
          <td>{rows.some(row => row.partial) ? '未录齐' : sum('charge')}</td><td>{sum('net')}</td></tr></tfoot>}
      </table>
    </div>
  </>;
}
export default function SalesReconciliation({workspaceId,months}) {
  const [open,setOpen] = useState(false);
  if (!months.length) return null;
  return <details className="sales-reconciliation" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight size={15} />月度利润对账<span>按图中店铺 · 元</span></summary>
    {open && <MonthlyRows workspaceId={workspaceId} months={months} />}
  </details>;
}
