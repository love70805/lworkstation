import { matchingShops } from './salesChartModel';
import { salesMarginFraction } from './shopProfitBreakdown';
import { CostFraction, Exact, groupedAmount, groupAmountText, displayMoneyToCents } from './profitAmounts';

const iso = date => date.toISOString().slice(0,10);
export function comparisonDates(value) {
  const [year, month, day] = value.split('-').map(Number);
  const yesterday = new Date(Date.UTC(year, month - 1, day - 1));
  const lastMonth = new Date(Date.UTC(year, month - 2, day));
  return [
    { label: '较前一日', date: iso(yesterday) },
    { label: '较上月同日', date: lastMonth.getUTCDate() === day ? iso(lastMonth) : null },
  ];
}

export function trendAmount(amount, metric) {
  if (amount == null) return metric === 'profitExact' ? '待核' : '待查';
  if (metric === 'marginExact') return new Exact(amount).toFixed(2, Exact.ROUND_HALF_UP) + '%';
  if (metric === 'quantityExact') return groupedAmount(amount) + ' 件';
  const absolute = new Exact(amount).abs();
  const number = absolute.gt(0) && absolute.lt('0.005') ? '<¥0.01' : '¥' + groupAmountText(displayMoneyToCents(absolute));
  return (new Exact(amount).lt(0) ? '−' : '') + number;
}

function amountAt(month, date, metric) {
  if (!date) return { reason: '上月无此日' };
  if (!month || month.missingLedger) return { reason: '未导入账本' };
  if (month.missingStore) return { reason: '店铺无记录' };
  if (month.incompleteStoreScope) return { reason: '部分店铺无记录' };
  const day = month.daily.find(row => row.date === date);
  if (!day || !['data','known_zero'].includes(day.status)) {
    return { reason: ({future:'尚未发生',unobserved:'尚未统计',uncovered:'日期未覆盖',absent_store:'店铺无记录'})[day?.status] ?? '数据待查' };
  }
  if (metric === 'marginExact') {
    if (day.revenueExact == null) return { reason: '数据待查' };
    if (new Exact(day.revenueExact).isZero()) return { reason: '销售原额为零' };
    const value = salesMarginFraction(day);
    return value ? { value } : { reason: '成本待核' };
  }
  if (day[metric] == null) return { reason: metric === 'profitExact' ? '成本待核' : '数据待查' };
  return { value: CostFraction.from(metric === 'profitExact' ? day.profitFraction ?? day[metric] : day[metric]) };
}

// Compare matching calendar days only. Empty or uncovered periods never mean zero.
export function compareSalesDates(current, date, previous, reference, metric) {
  const now = amountAt(current, date, metric);
  const then = amountAt(previous, reference, metric);
  if (now.reason || then.reason) return { reason: now.reason ? '当日' + now.reason : then.reason };
  if (current !== previous && !matchingShops(current,previous)) return { reason:'两期店铺范围不同' };
  if (['profitExact','marginExact'].includes(metric) && current.accountingMode !== previous.accountingMode) return { reason: '核算方式不同' };
  if (metric === 'profitExact' && Boolean(current.hasDispatch) !== Boolean(previous.hasDispatch)) return { reason: '代发登记范围不同' };
  const difference = now.value.minus(then.value);
  const direction = difference.n > 0n ? 'up' : difference.n < 0n ? 'down' : 'flat';
  if (metric === 'marginExact') {
    const magnitude = new Exact(difference.decimal()).abs();
    const points = direction !== 'flat' && magnitude.lt('0.005') ? '<0.01' : magnitude.toFixed(2, Exact.ROUND_HALF_UP);
    return { direction, points, previous: then.value.decimal(), partial: [current, previous].some(month => month.coverage === 'partial') };
  }
  const percentage = then.value.n > 0n ? new Exact(difference.times(100).dividedBy(then.value).decimal()).abs() : null;
  const rate = percentage == null ? (then.value.n === 0n ? '基数为零' : '基数为负')
    : !percentage.isZero() && percentage.lt('0.05') ? '<0.1%' : percentage.toFixed(1, Exact.ROUND_HALF_UP) + '%';
  const partial = [current,previous].some(month => month.coverage === 'partial' || (metric === 'profitExact' && Number(month.undatedDispatchQuantity) > 0));
  return { direction, rate, difference: difference.decimal(), previous: then.value.decimal(), partial };
}
