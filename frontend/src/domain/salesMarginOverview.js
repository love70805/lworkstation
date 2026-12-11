import { storeTotals } from './salesProfitAnalysis';
import { salesDayStatus, salesScopeCoverage, salesStoreKey } from './salesChartModel';

const unknown = { revenueExact: null, profitExact: null };
const zero = { revenueExact: '0', quantityExact: '0', profitExact: '0' };

function sourceAmounts(record, source) {
  if (source === 'all') return record;
  if (record.dispatchOnly) return null;
  if (record.salesSources) return record.salesSources[source];
  // withChartProfit sets hasPriced only after matching the sales and cost scopes.
  if (record.key === 'legacy-total' || record.hasPriced == null) return unknown;
  return source === 'main' ? record : null;
}

function combine(records) {
  return records.length ? storeTotals(records) : null;
}

function scopeAmounts(parts, total, shop, source) {
  if (shop == null && source === 'all') return total;
  const records = parts.filter(row => shop == null || row.key !== 'legacy-total' && salesStoreKey(row.store) === shop);
  return combine(records.map(row => sourceAmounts(row, source)).filter(Boolean));
}

export function shopMarginOverview(months, shops) {
  const valid = months.filter(m => !m.missingLedger && !m.missingStore && m.coverage !== 'unknown');
  const parts = valid.flatMap(m => m.monthlySegments);
  const total = combine(valid.map(m => m.monthTotalsExact));
  const stores = new Set(parts.filter(row => row.key !== 'legacy-total').map(row => salesStoreKey(row.store)));
  const procurementStores = new Set(parts.filter(row => row.salesSources?.procurement).map(row => salesStoreKey(row.store)));
  return [null, ...shops.filter(name => stores.has(salesStoreKey(name)))].map(name => {
    const shop = name == null ? null : salesStoreKey(name);
    return { shop, name, hasProcurement: shop == null ? procurementStores.size > 0 : procurementStores.has(shop), all: scopeAmounts(parts, total, shop, 'all'),
      main: scopeAmounts(parts, total, shop, 'main'), procurement: scopeAmounts(parts, total, shop, 'procurement') };
  });
}

const coverageText = { future:'未发生', uncovered:'未覆盖', unobserved:'尚未统计', unknown:'待查', absent_store:'无记录' };

export function marginPeriods(months, { shop, source }, daily) {
  return months.flatMap(month => {
    const periodRow = day => {
      const date = day?.date, scope = { ledgerId: month.ledgerId, period: month.period, ...(date && { date }) };
      const unavailable = month.missingLedger ? '未导入' : month.missingStore ? '无记录' : month.coverage === 'unknown' ? '来源待查' : null;
      if (unavailable) return { ...scope, status: unavailable };
      const parts = day ? day.segments : month.monthlySegments;
      const total = day ?? month.monthTotalsExact;
      const record = scopeAmounts(parts, total, shop, source);
      if (record?.revenueExact != null) return { ...scope, record };
      if ((record && !day) || (source !== 'all' && parts.some(row => row.key === 'legacy-total'))) return { ...scope, status:'来源待查' };
      const storeFacts = shop != null && month.coverageByStore?.[shop];
      const missingStore = shop != null && !parts.some(row => salesStoreKey(row.store) === shop);
      const checkEmpty = date && ((missingStore && storeFacts) || (source !== 'all' && !record && day.status === 'data'));
      const status = checkEmpty ? salesDayStatus(date, false, storeFacts ? salesScopeCoverage([storeFacts]) : month, month.today) : day?.status;
      if (record && status === 'data') return { ...scope, status:'来源待查' };
      return status === 'known_zero' ? { ...scope, record:zero } : { ...scope, status:coverageText[status] ?? '无记录' };
    };
    return daily && !month.missingLedger ? month.daily.filter(day => day.status !== 'future').map(periodRow) : [periodRow(null)];
  }).reverse();
}
