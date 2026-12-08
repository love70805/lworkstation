import { useMemo } from 'react';
import ShopProfitTable from '../components/ShopProfitTable';
import { exactSum } from '../domain/profitReports';
import { shopProfitBreakdown } from '../domain/shopProfitBreakdown';
import { accountingMode } from '../domain/inventoryAccounting';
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
  return <div className="shop-profit-rates">
    <p>{store === 'all' ? '全部店铺' : store+' 店'} · 整月数据。店铺合计利润率按主店和代采的总利润除以总销售额。代发仓储节省在整月汇总单列。</p>
    {state?.error ? <p role="alert">读取店铺利润失败。{state.error}</p> : !ready || pending ? <p role="status">正在核对店铺利润…</p> :
      groups.length ? <ShopProfitTable groups={groups} showFinancial={showFinancial} /> : <p>本月所选店铺暂无销售或代采明细。</p>}
    {showFinancial && <p>独立扣款计在登记的主店，店铺合计只扣一次。</p>}
  </div>;
}
