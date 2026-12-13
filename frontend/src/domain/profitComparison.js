import { canonicalPlatformSkc } from './identifiers';
import { matchingShops, salesStoreKey, compareSalesStores } from './salesChartModel';
import { selectedDayScope } from './salesChartScope';
import { storeTotals } from './salesProfitAnalysis';
import { comparisonDates } from './salesDateComparison';
import { CostFraction } from './profitAmounts';
import { explainProfit, zero, sum } from './profitDrivers';

export function defaultComparison(value, today = new Date().toLocaleDateString('sv-SE', { timeZone:'Asia/Shanghai' })) {
  return value === today.slice(0,7) ? 'mtd' : 'previous';
}

export function previousPeriod(value, mode = 'previous', custom) {
  if (mode === 'custom' || mode === 'range') return custom;
  if (value.length === 7) return comparisonDates(value + '-01')[0].date.slice(0, 7);
  return comparisonDates(value)[mode === 'lastMonth' ? 1 : 0].date;
}

const periodErrors = {
  future: '日期尚未到来', uncovered: '该日没有覆盖记录', unknown: '来源不完整，无法确认该日销量',
  unobserved: '尚未统计到该日', absent_store: '所选店铺当日无记录',
};

export function movementStores(pair) {
  const stores = new Map();
  for (const side of [pair.prior, pair.current]) {
    for (const row of side.month?.monthlySegments ?? []) stores.set(salesStoreKey(row.store), row.store);
  }
  return [...stores.values()].sort(compareSalesStores);
}

function scopeSide(side, keys) {
  if (!side.month) return side;
  const available = new Set(side.month.monthlySegments.map(row => salesStoreKey(row.store)));
  const selected = keys ? keys.filter(key => available.has(key)) : [...available];
  if (!selected.length) return { ...side, unavailable: keys ? '所选店铺无记录' : '账本暂无销售' };
  const month = selectedDayScope(side.month, selected);
  let amount = side.date ? month.daily.find(day => day.date === side.date) : month.monthTotalsExact;
  if (side.range) {
    const {from,through} = side.range;
    const days = month.daily.filter(day=>day.date >= from && day.date <= through);
    const gap = days.find(day=>!['data','known_zero'].includes(day.status));
    if (gap || !days.length) return {...side,unavailable:gap ? gap.date + ' ' + (periodErrors[gap.status] || '缺少记录') : '没有可用日期'};
    if (month.coverage !== 'complete' || (month.isCurrent && (!month.zeroThrough || through > month.zeroThrough)))
      return {...side,unavailable:'所选日期的店铺数据未确认完整'};
    amount = storeTotals(days);
  }
  if (side.date && !['data','known_zero'].includes(amount?.status)) {
    return { ...side, unavailable: periodErrors[amount?.status] || '该日无可用数据' };
  }
  const inScope = new Set(selected);
  const owns = row => inScope.has(salesStoreKey(row.store));
  const sales = side.sales.filter(owns);
  const dispatch = side.dispatch.filter(owns);
  const expected = amount?.profitExact == null ? null : CostFraction.from(amount.profitFraction ?? amount.profitExact);
  const shops = month.monthlySegments.filter(row => !row.dispatchOnly).map(row => row.store);
  // A previously adopted batch can outlive an edited shop list. In the all-
  // stores view never silently discard a charge or apply it to a different shop.
  const shopKeys = new Set(shops.map(salesStoreKey));
  const unrelatedCharges = !keys && side.deduction && [...side.deduction.byStore.keys()].some(key => !shopKeys.has(key));
  const complete = Boolean(shops.length && side.deduction && !unrelatedCharges &&
    [...shopKeys].every(key => side.deduction.covered.has(key) && side.deduction.byStore.has(key)));
  const deductions = complete ? shops.map(store => ({
    type: 'deduction', store, productKey: null, skc: '', sku: '',
    profit: zero.minus(side.deduction.byStore.get(salesStoreKey(store)) ?? 0),
  })) : [];
  return { ...side, month, amount, expected, sales, dispatch, deductions, complete, selected, unrelatedCharges,
    missingStores: keys?.filter(key => !available.has(key)) ?? [],
    partial: month.coverage !== 'complete' || (month.isCurrent && !side.range) || Boolean(side.date && Number(month.undatedDispatchQuantity)) };
}

export function dispatchFacts(row) {
  const skc = row.platformSkc?.trim() || '';
  return { type: 'dispatch', store: row.store, skc, sku: '', productKey: skc ? canonicalPlatformSkc(skc) : null,
    qty: CostFraction.from(row.dispatchQuantityExact), profit: CostFraction.from(row.dispatchAmountExact) };
}
const totalProfit = rows => rows.reduce((value, row) => sum(value, row.profit), zero);

function verifiedLines(side, useDispatch, net) {
  if (side.unavailable) return [];
  // Require agreement with the source chart before showing any attribution.
  // Deductions are a separate monthly source, applied after this check.
  const observed = sum(totalProfit(side.sales), totalProfit(side.dispatch));
  const matches = observed && side.expected ? !observed.minus(side.expected).n : observed === side.expected;
  if (!matches || (side.amount.revenueExact != null && side.sales.reduce((s, row) => s.plus(row.revenue), zero).minus(side.amount.revenueExact).n)
    || (side.amount.quantityExact != null && side.sales.reduce((s, row) => s.plus(row.qty), zero).minus(side.amount.quantityExact).n)) {
    throw new Error('明细合计与趋势金额不符。请刷新后重试，或在利润核算中核对来源。');
  }
  return [...side.sales, ...(useDispatch ? side.dispatch : []), ...(net ? side.deductions : [])];
}

export function compareProfits(pair, keys = null, basis = 'auto') {
  const current = scopeSide(pair.current, keys), prior = scopeSide(pair.prior, keys);
  const ranged = !!pair.ranged;
  const monthly = pair.current.value.length === 7 && !ranged;
  const both = !prior.unavailable && !current.unavailable;
  const common = both ? current.selected.filter(key => prior.selected.includes(key)) : [];
  // A hand-entered monthly dispatch can add an unallocated line to one
  // ledger. It is not an added sales shop.
  const differing = both && !matchingShops(current.month,prior.month);
  const access = current.unavailable ? '本期' + current.unavailable : prior.unavailable ? '对比期' + prior.unavailable
    : current.value === prior.value && current.range?.from === prior.range?.from && current.range?.through === prior.range?.through ? '请选择两个不同的期间'
    : current.missingStores.length || prior.missingStores.length ? '所选店铺在其中一期缺少账本记录'
    : differing ? '两期店铺范围不同，请选择两期共有店铺'
    : null;
  const reason = access || (prior.month?.accountingMode !== current.month?.accountingMode ? '两期成本口径不同' : null);
  const dispatchDiffers = both && !!current.month.hasDispatch !== !!prior.month.hasDispatch;
  const useDispatch = !dispatchDiffers && basis !== 'sales' && !!(current.month?.hasDispatch || prior.month?.hasDispatch);
  const canNet = both && monthly && !dispatchDiffers && current.complete && prior.complete;
  const net = canNet && (basis === 'auto' || basis === 'net');
  const currentLines = verifiedLines(current, useDispatch, net);
  const priorLines = verifiedLines(prior, useDispatch, net);
  const data = explainProfit(priorLines, currentLines);
  const pending = data.total.lines.filter(line => line.delta == null);
  const label = net ? '扣款后利润' : useDispatch ? '利润贡献' : '商品利润';
  const warnings = [];
  const all = movementStores(pair);
  if (ranged) warnings.push('仅计范围内有日期的记录，月度扣款不分摊');
  if (dispatchDiffers) warnings.push('仅一期登记代发，两期均不含代发节省');
  if (monthly && !canNet && basis !== 'sales' && both && !dispatchDiffers) {
    warnings.push(current.unrelatedCharges || prior.unrelatedCharges
      ? '扣款与销售店铺范围不同，均按扣款前比较' : '两期扣款未全部确认，均按扣款前比较');
  }
  if (both && (current.month.incompleteSource || prior.month.incompleteSource)) warnings.push('部分台账未确认完整，仅比较已导入记录');
  if (!monthly && [prior,current].some(item => item.month?.unlocated || (useDispatch && Number(item.month?.undatedDispatchQuantity)))) {
    warnings.push('未标日期的记录只计入月份');
  }
  for (const side of [prior,current]) {
    if (monthly && side.month?.isCurrent) warnings.push(side.value + ' 为月内累计' + (side.month.cutoff ? '，最近销售 ' + side.month.cutoff.slice(5) : ''));
  }
  return { ...data, current, prior, label, monthly, ranged, access, reason, pending, net, canNet, useDispatch,
    canDispatch: !dispatchDiffers && !!current.month?.hasDispatch, all, common, differing, warnings,
    comparable: !reason && !pending.length, partial: !!(current.partial || prior.partial || differing) };
}
