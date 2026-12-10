import { isProcurement } from './procurementIdentity';
import { canonicalPlatformSku } from './identifiers';
import { exactSum } from './profitReports';
import { CostFraction, Exact } from './profitAmounts';

export const shopTotalLabel = store => (/店(?:铺)?$/.test(store) ? store : store+' 店')+'合计';

export function profitRateValue(profit, revenue) {
  if (profit == null || revenue == null || new Exact(revenue).isZero()) return null;
  return new Exact(profit).div(revenue).times(100);
}

export function shopProfitRate(profit, revenue) {
  const rate = profitRateValue(profit, revenue);
  return rate == null ? '—' : rate.toFixed(2, Exact.ROUND_HALF_UP) + '%';
}

export function salesProductProfit(row) {
  return row?.dispatchAmountExact == null ? row?.profitExact : row.salesProfitExact;
}

export function salesMarginText(row) {
  if (row?.revenueExact == null) return '待查';
  if (new Exact(row.revenueExact).isZero()) return '—';
  const profit = salesProductProfit(row);
  return profit == null ? '待核' : shopProfitRate(profit, row.revenueExact);
}

function shopSection(store, label, kind, lines, deduction) {
  const missing = new Set(lines.filter(row => row.profitExact == null).map(row => canonicalPlatformSku(row.platformSku))).size;
  const profit = missing ? null : exactSum(lines,'profitExact');
  return { store, label, kind, lines, missing, quantityExact:exactSum(lines,'quantityExact'),
    revenueExact:exactSum(lines,'revenueExact'), profitExact:profit, deductionExact:deduction,
    financialProfitExact:profit == null || deduction == null ? null : CostFraction.from(profit).minus(deduction).decimal() };
}

// Price the physical store first. Only presentation separates its two sales sources.
export function shopProfitBreakdown(products, stores = []) {
  const groups = new Map(stores.map(store => [store.store, {store:store.store, deduction:store.deductionExact, regular:[], procurement:[]}]));
  for (const row of products) {
    if (!groups.has(row.store)) groups.set(row.store, {store:row.store, deduction:null, regular:[], procurement:[]});
    const group = groups.get(row.store);
    (isProcurement(row) ? group.procurement : group.regular).push(row);
  }
  return [...groups.values()].map(({store,deduction,regular,procurement}) => {
    const sections = [];
    if (regular.length || !procurement.length || (deduction != null && CostFraction.from(deduction).n !== 0n))
      sections.push(shopSection(store, store, 'main', regular, deduction));
    if (procurement.length) sections.push(shopSection(store, store+'代采', 'procurement', procurement, deduction == null ? null : '0'));
    const total = procurement.length ? shopSection(store, shopTotalLabel(store), 'total', [...regular,...procurement], deduction) : sections[0];
    return {store, sections, total, hasProcurement:Boolean(procurement.length)};
  });
}
