import { useMemo } from 'react';
import { Exact, groupedCurrency } from '../domain/profitAmounts';
import { exactSum } from '../domain/profitReports';
import { shopProfitBreakdown } from '../domain/shopProfitBreakdown';
import { accountingMode } from '../domain/inventoryAccounting';

function margin(profit, revenue) {
  if (profit == null || new Exact(revenue).isZero()) return '—';
  return new Exact(profit).div(revenue).times(100).toFixed(2, Exact.ROUND_HALF_UP)+'%';
}

export default function ShopProfitRates({ rows, store, state, ledger, pending }) {
  const ready = state?.ledgerId === ledger.id && state.workspaceId === ledger.workspaceId && state.data?.ledger &&
    accountingMode(state.data.ledger.accountingMode) === accountingMode(ledger.accountingMode);
  const groups = useMemo(() => {
    if (!ready || pending) return [];
    const data = state.data;
    const deductions = (data.deduction?.coveredStores ?? []).map(name => ({
      store:name, deductionExact:exactSum(data.adoptedRows.filter(row => row.kind === 'deduction' && row.store === name),'signedAmountExact'),
    }));
    return shopProfitBreakdown(rows, deductions).filter(group => group.total.lines.length && (store === 'all' || group.store === store))
      .sort((a,b) => a.store.localeCompare(b.store,'zh-CN',{numeric:true}));
  },[ready,pending,state,rows,store]);
  const showFinancial = groups.some(group => group.total.deductionExact != null);
  return <details className="shop-profit-rates"><summary>店铺利润率</summary>
    <p>{ledger.period} · {store === 'all' ? '全部店铺' : store+' 店'}整月数据。利润率按本行利润除以销售额计算，合计使用主店与代采的合计销售额。代发服务费在整月汇总单列。</p>
    {state?.error ? <p role="alert">读取店铺利润失败。{state.error}</p> : !ready || pending ? <p role="status">正在核对店铺利润…</p> : <div className="report-preview-rows"><table>
      <thead><tr>{['核算范围','销售额','未扣款利润','未扣款利润率',...(showFinancial ? ['扣后利润','扣后利润率'] : [])].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
      {groups.map(group=><tbody key={group.store}>{(group.hasProcurement ? [...group.sections,group.total] : group.sections).map(section=>
        <tr key={section.kind} className={section.kind === 'total' ? 'shop-profit-total' : undefined}>
          <th scope="row">{section.kind === 'main' && group.hasProcurement ? section.store+' 主店' : section.label}</th>
          <td>{groupedCurrency(section.revenueExact)}</td><td>{section.missing ? '待补成本' : groupedCurrency(section.profitExact)}</td>
          <td>{margin(section.profitExact,section.revenueExact)}</td>
          {showFinancial && <><td>{section.deductionExact == null ? '扣款待齐' : section.missing ? '待补成本' : groupedCurrency(section.financialProfitExact)}</td>
            <td>{margin(section.financialProfitExact,section.revenueExact)}</td></>}
        </tr>)}</tbody>)}
    </table>{!groups.length && <p>本月所选店铺暂无销售或代采明细。</p>}</div>}
    {showFinancial && <p>独立扣款计在登记的主店，店铺合计只扣一次。</p>}
  </details>;
}
