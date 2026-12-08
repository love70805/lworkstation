import Decimal from 'decimal.js';
import { canonicalStore } from './batchSalesImport';
import { parseSalesAddedDate } from './salesAnalytics';
import { CostFraction } from './profitAmounts';
const Exact = Decimal.clone({ precision: 80 });
const total = () => ({ revenueExact: '0', quantityExact: '0' });
export const salesStoreKey = name => canonicalStore(name || '店铺待查');
const storeOrder = new Intl.Collator('zh-CN',{numeric:true});
export const compareSalesStores = (a,b) => storeOrder.compare(salesStoreKey(a),salesStoreKey(b));
function storeHash(name) {
  let hash = 2166136261;
  for (const char of salesStoreKey(name)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}
export function salesStoreColor(name) {
  const palette = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4', '#f43f5e', '#6366f1', '#f97316', '#84b51c', '#d946ef'];
  return `var(--sales-store-${storeHash(name)}, ${palette[storeHash(name) % palette.length]})`;
}
// Allocate the ten distinguishable palette slots once per analytics scope.
// Adding a store cannot recolor existing identities; filters never release slots.
export function assignSalesStoreColors(names, assignments = new Map()) {
  for (const name of [...new Set(names.map(salesStoreKey))].sort()) {
    if (assignments.has(name)) continue;
    let slot = storeHash(name) % 10;
    if (assignments.size < 10) while ([...assignments.values()].includes(slot)) slot = (slot + 1) % 10;
    assignments.set(name, slot);
  }
  return Object.fromEntries([...assignments].map(([name, slot]) => [`--sales-store-${storeHash(name)}`, `var(--sales-palette-${slot})`]));
}

// Calendar slots retain absent months as unknown instead of inventing zero sales.
export function salesMonthRange(months) {
  const byPeriod = new Map(months.map(item => [item.period, item]));
  const periods = [...byPeriod.keys()].filter(period => /^\d{4}-(0[1-9]|1[0-2])$/.test(period)).sort();
  if (!periods.length) return [];
  const index = period => Number(period.slice(0, 4)) * 12 + Number(period.slice(-2)) - 1;
  const first = index(periods[0]), last = index(periods.at(-1));
  return Array.from({ length: last - first + 1 }, (_, offset) => {
    const n = first + offset;
    const period = String(Math.floor(n / 12)).padStart(4, '0') + '-' + String(n % 12 + 1).padStart(2, '0');
    return byPeriod.get(period) ?? { period, ledgerId: `missing:${period}`, missingLedger: true, coverage: 'unknown', daily: [], monthlySegments: [], monthTotalsExact: { revenueExact: null, quantityExact: null } };
  });
}

export function salesOverviewMonths(months) {
  return months.map(month => ({ ...month, monthlySegments: month.coverage === 'unknown' || month.missingStore ? [] : [{ ...month.monthTotalsExact, key: 'all', store: '全部店铺' }] }));
}
export function salesScopeCoverage(entries) {
  const unlocated = entries.reduce((sum, item) => sum + item.unlocated, 0);
  const dates = entries.map(item => item.cutoff).filter(Boolean).sort();
  const incompleteSource = entries.some(item => !item.full);
  return { unlocated, incompleteSource, cutoff: dates.at(-1) ?? null,
    zeroThrough: dates.length === entries.length ? dates[0] : null,
    coverage: !entries.length ? 'unknown' : unlocated || incompleteSource ? 'partial' : 'complete' };
}

export function salesDayStatus(date, hasRows, scope, today) {
  if (date > today) return 'future';
  if (hasRows) return 'data';
  if (scope.coverage === 'unknown') return 'unknown';
  if (scope.unlocated) return 'unknown';
  if (scope.incompleteSource) return 'uncovered';
  if (date.slice(0, 7) === today.slice(0, 7) && (!scope.zeroThrough || date > scope.zeroThrough)) return 'unobserved';
  return 'known_zero';
}

// Only intact, declared full-month sources can establish a zero in an empty day.
export function buildSalesMonth(data, { store = 'all', today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }), fullBatches = [] } = {}) {
  const period = data.period, byDay = new Map(), stores = new Map(), byStore = new Map();
  const sources = new Map(fullBatches.map(batch => [batch.id, batch]));
  const evidence = new Map();
  let storePresent = false;
  const monthTotalsExact = total();
  for (const row of data.sourceRows ?? []) {
    const key = salesStoreKey(row.store);
    if (store !== 'all' && key !== salesStoreKey(store)) continue;
    storePresent = true;
    if (!evidence.has(key)) evidence.set(key, { batchId:row.batchId, count:0, full:sources.get(row.batchId)?.storeKey === key, unlocated:0, cutoff:null });
    const facts = evidence.get(key);
    facts.count++;
    if (row.batchId !== facts.batchId) facts.full = false;
    if (row.isDeduction || /盘亏|扣款|罚款|违约/.test(row.movementType ?? '')) continue;
    stores.set(key, row.store || '店铺待查');
    const revenue = new Exact(row.amountExact ?? row.amount ?? 0), quantity = new Exact(row.quantityExact ?? row.quantity ?? 0);
    monthTotalsExact.revenueExact = new Exact(monthTotalsExact.revenueExact).plus(revenue).toFixed();
    monthTotalsExact.quantityExact = new Exact(monthTotalsExact.quantityExact).plus(quantity).toFixed();
    // Monthly bars belong to the ledger month, including rows without a usable day.
    if (!byStore.has(key)) byStore.set(key, { ...total(), store: stores.get(key), key });
    const monthly = byStore.get(key);
    monthly.revenueExact = new Exact(monthly.revenueExact).plus(revenue).toFixed();
    monthly.quantityExact = new Exact(monthly.quantityExact).plus(quantity).toFixed();
    const parsed = parseSalesAddedDate(row.sourceAddedDate, { period });
    if (parsed.dateStatus !== 'valid') { facts.unlocated++; continue; }
    const date = parsed.sourceAddedDate;
    if (date <= today && (!facts.cutoff || date > facts.cutoff)) facts.cutoff = date;
    if (!byDay.has(date)) byDay.set(date, new Map());
    const day = byDay.get(date);
    if (!day.has(key)) day.set(key, { ...total(), store: stores.get(key), key });
    const segment = day.get(key);
    segment.revenueExact = new Exact(segment.revenueExact).plus(revenue).toFixed();
    segment.quantityExact = new Exact(segment.quantityExact).plus(quantity).toFixed();
  }
  const fallback = data.sourceRows == null;
  const coverageByStore = Object.fromEntries([...stores.keys()].map(key => {
    const {batchId,count,full,unlocated,cutoff} = evidence.get(key);
    return [key,{unlocated,cutoff,full:full && sources.get(batchId)?.count === count}];
  }));
  const scope = salesScopeCoverage(Object.values(coverageByStore));
  if (fallback && data.coverage.status !== 'unknown') {
    scope.coverage = 'partial';
    scope.incompleteSource = true;
    scope.unlocated = data.undated?.count ?? 0;
  }
  const [year, month] = period.split('-').map(Number);
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const current = period === today.slice(0, 7);
  const daily = Array.from({ length: count }, (_, index) => {
    const date = `${period}-${String(index + 1).padStart(2, '0')}`;
    const segments = [...(byDay.get(date)?.values() ?? [])].sort((a,b) => a.key.localeCompare(b.key));
    const legacy = fallback ? data.daily.find(day => day.date === date) : null;
    if (legacy?.sourceRowCount) segments.push({ store: store === 'all' ? '店铺合计' : store, key: 'legacy-total', revenueExact: legacy.revenueExact, quantityExact: legacy.quantityExact });
    const status = salesDayStatus(date, segments.length, scope, today);
    const sums = segments.reduce((sum, segment) => ({ revenueExact: new Exact(sum.revenueExact).plus(segment.revenueExact).toFixed(), quantityExact: new Exact(sum.quantityExact).plus(segment.quantityExact).toFixed() }), total());
    const known = status === 'data' || status === 'known_zero';
    return { date, status, segments, revenueExact: known ? legacy?.revenueExact ?? sums.revenueExact : null, quantityExact: known ? legacy?.quantityExact ?? sums.quantityExact : null };
  });
  const monthlySegments = [...byStore.values()].sort((a, b) => a.key.localeCompare(b.key));
  // Older aggregate-only callers cannot supply an invented per-store breakdown.
  if (fallback && data.monthTotalsExact?.count > 0) monthlySegments.push({ store: store === 'all' ? '店铺合计' : store, key: 'legacy-total', revenueExact: data.monthTotalsExact.revenueExact, quantityExact: data.monthTotalsExact.quantityExact });
  return { period, daily, monthlySegments, stores: [...stores.values()], ...scope, coverageByStore, today, isCurrent: current, missingStore: store !== 'all' && !storePresent && !fallback, monthTotalsExact: fallback ? data.monthTotalsExact : monthTotalsExact };
}
function nice(value) {
  if (!value) return 0;
  // Keep the same headroom across metrics without coarse power-of-ten jumps.
  return new Exact(value).times('1.08').toSignificantDigits(3, Decimal.ROUND_CEIL).toNumber();
}
export function salesScale(months, metric) {
  let high = 0, low = 0;
  for (const month of months) for (const day of month.daily) {
    if (day[metric] == null && metric !== 'profitExact') continue;
    let positive = 0, negative = 0;
    for (const segment of day.segments) {
      if (segment[metric] == null) continue;
      const value = Number(segment[metric]);
      if (value >= 0) positive += value; else negative += value;
    }
    high = Math.max(high, positive); low = Math.min(low, negative);
  }
  const max = nice(high) || (low ? 0 : 1), min = -nice(-low), range = max - min;
  return { max, min, range, zero: max / range * 100 };
}
export function salesSegments(day, metric, scale) {
  let positive = 0, negative = 0;
  const validPercent = day[metric] != null && new Exact(day[metric]).gt(0) && day.segments.every(segment => segment[metric] != null && new Exact(segment[metric]).gte(0));
  return day.segments.filter(segment => segment[metric] != null).map(segment => {
    const value = Number(segment[metric]), height = Math.abs(value) / scale.range * 100;
    const top = value >= 0 ? scale.zero - positive - height : scale.zero + negative;
    if (value >= 0) positive += height; else negative += height;
    return { ...segment, height, top, percent: validPercent ? new Exact(segment[metric]).div(day[metric]).times(100).toDecimalPlaces(1).toFixed() : null };
  });
}
export function salesGroupedScale(months, metric, { monthly = false, hiddenStores = [] } = {}) {
  const hidden = new Set([...hiddenStores].map(salesStoreKey));
  let high = 0, low = 0;
  for (const month of months) {
    if (month.missingStore) continue;
    const groups = monthly ? [{ segments: month.monthlySegments ?? [] }] : month.daily;
    for (const group of groups) {
      if (!monthly && group[metric] == null) continue;
      for (const segment of group.segments) {
        if (hidden.has(salesStoreKey(segment.key)) || hidden.has(salesStoreKey(segment.store)) || segment[metric] == null) continue;
        const value = Number(segment[metric]);
        if (!Number.isFinite(value)) continue;
        high = Math.max(high, value); low = Math.min(low, value);
      }
    }
  }
  const max = nice(high) || (low ? 0 : 1), min = -nice(-low), range = max - min;
  return { max, min, range, zero: max / range * 100 };
}
export function salesGroupedSegments(day, metric, scale) {
  if (day[metric] == null && metric !== 'profitExact') return [];
  const segments = day.segments.filter(segment => segment[metric] != null && Number.isFinite(Number(segment[metric])));
  const validPercent = day[metric] != null && new Exact(day[metric]).gt(0) && segments.every(segment => new Exact(segment[metric]).gte(0));
  return segments.map(segment => {
    const value = Number(segment[metric]), height = Math.abs(value) / scale.range * 100;
    return { ...segment, height, top: value >= 0 ? scale.zero - height : scale.zero, percent: validPercent ? new Exact(segment[metric]).div(day[metric]).times(100).toDecimalPlaces(1).toFixed() : null };
  });
}
export function salesDayDifference(a, b, metric) {
  return a?.[metric] == null || b?.[metric] == null ? null : new Exact(a[metric]).minus(b[metric]).toFixed();
}

// Compare the same calendar days in adjacent ledgers. Monthly deductions have no daily allocation.
export function salesMonthToDateChange(month, previous, metric) {
  if (!month.isCurrent || !month.cutoff || !previous || previous.missingLedger || previous.missingStore) return null;
  const prior = new Date(month.period + '-01T00:00:00Z');
  prior.setUTCMonth(prior.getUTCMonth()-1);
  if (prior.toISOString().slice(0,7) !== previous.period) return null;
  const end = Math.min(Number(month.cutoff.slice(-2)),previous.daily.length);
  if (!end) return null;
  const result = {end, change:null};
  if (metric === 'profitExact' && (!!month.hasDispatch !== !!previous.hasDispatch || Number(month.undatedDispatchQuantity) > 0 || Number(previous.undatedDispatchQuantity) > 0)) return result;
  function subtotal(item) {
    if (item.coverage !== 'complete') return null;
    if (item.isCurrent && (!item.zeroThrough || Number(item.zeroThrough.slice(-2)) < end)) return null;
    const days = item.daily.slice(0,end);
    if (days.length !== end || days.some(day=>!['data','known_zero'].includes(day.status) || day[metric] == null)) return null;
    return days.reduce((sum,day)=>sum.plus(metric === 'profitExact' ? day.profitFraction ?? day[metric] : day[metric]),CostFraction.from(0));
  }
  const current = subtotal(month), before = subtotal(previous);
  if (current != null && before != null) result.change = current.minus(before).decimal();
  return result;
}
