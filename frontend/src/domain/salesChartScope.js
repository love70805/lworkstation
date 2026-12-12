import { salesStoreKey, salesScopeCoverage, salesDayStatus } from './salesChartModel';
import { storeTotals } from './salesProfitAnalysis';
import { addDispatchContribution } from './salesDispatchContribution';
import { Exact } from './profitAmounts';

export function filterChartMonth(month, hidden, includeDays) {
  if (!month || !hidden.length || month.missingLedger || month.missingStore) return month;
  const visible = row => !hidden.includes(salesStoreKey(row.store));
  const segments = (month.monthlySegments ?? []).filter(visible);
  const undated = Object.entries(month.undatedDispatchByStore ?? {}).filter(([key]) => !hidden.includes(key));
  const scope = month.coverageByStore && salesScopeCoverage(Object.entries(month.coverageByStore).filter(([key])=>!hidden.includes(key)).map(([,facts])=>facts));
  return { ...month, ...scope, missingStore: !segments.length, monthlySegments: segments, monthTotalsExact: storeTotals(segments), undatedDispatchQuantity:undated.reduce((sum,[,qty]) => sum.plus(qty), new Exact(0)).toFixed(),
    daily: includeDays ? month.daily.map(day => {
      if (scope) {
        const sales = day.segments.filter(row => visible(row) && !row.dispatchOnly);
        const status = salesDayStatus(day.date, sales.length, scope, month.today);
        const dispatchRows = [...day.segments.filter(row => row.dispatchAmountExact != null), ...(day.dispatchStores ?? [])].filter(visible);
        if (status === 'data' || status === 'known_zero') {
          const extras = dispatchRows.filter(row => !sales.some(item => salesStoreKey(item.store) === salesStoreKey(row.store)));
          const selected = [...sales, ...extras.map(row => row.dispatchOnly ? row : addDispatchContribution({
            key:salesStoreKey(row.store), store:row.store, dispatchOnly:true, revenueExact:'0', quantityExact:'0', profitExact:'0',
          },row))];
          const totals = selected.length ? storeTotals(selected) : {revenueExact:'0',quantityExact:'0',profitExact:'0'};
          return {date:day.date,status:selected.length?'data':'known_zero',segments:selected,...totals};
        }
        const dispatch = storeTotals(dispatchRows);
        return {date:day.date,status,segments:[],revenueExact:null,quantityExact:null,profitExact:null,
          ...(dispatchRows.length ? {dispatchStores:dispatchRows,dispatchAmountExact:dispatch.dispatchAmountExact,dispatchQuantityExact:dispatch.dispatchQuantityExact} : {})};
      }
      if (day.status !== 'data') {
        if (!day.dispatchStores) return day;
        const dispatchStores = day.dispatchStores.filter(visible);
        const selected = storeTotals(dispatchStores);
        return { ...day, dispatchStores, dispatchQuantityExact:selected.dispatchQuantityExact ?? '0', dispatchAmountExact:selected.dispatchAmountExact ?? '0' };
      }
      const selected = day.segments.filter(visible);
      // A filtered day only carries dispatch amounts from the stores still in view.
      return { ...day, dispatchAmountExact: null, dispatchQuantityExact: null, salesProfitExact: null,
        ...storeTotals(selected), segments: selected, status: selected.length ? 'data' : 'absent_store' };
    }) : month.daily,
  };
}


export function selectedDayScope(month, keys) {
  if (!month || month.missingLedger || month.missingStore || !keys) return month;
  const available = new Set((month.monthlySegments ?? []).map(row => salesStoreKey(row.store)));
  // A missing shop is not evidence of zero sales. Do not compare two shops
  // in the current month with a single shop in the reference month.
  if (!keys.some(key => available.has(key))) return { ...month, missingStore: true };
  if (keys.some(key => !available.has(key))) return { ...month, incompleteStoreScope: true };
  const hidden = [...available].filter(key => !keys.includes(key));
  return filterChartMonth(month, hidden, true);
}
