import { byMagnitude, emptyGroup, zero } from './profitDrivers';

// Absence is an observation within the two selected ledgers. It does not
// establish delisting, first-ever sales, stock status or demand.
export function productActivity(product, comparison) {
  if (comparison.access) return 'unknown';
  const { prior, current } = product;
  if (prior.qty.n > 0n && current.qty.n <= 0n) return 'stopped';
  if (prior.qty.n <= 0n && current.qty.n > 0n) return 'started';
  if (current.qty.n <= 0n && prior.qty.n <= 0n) return 'inactive';
  return 'both';
}

export function activityText(activity, comparison) {
  const complete = !comparison.partial;
  if (activity === 'stopped') return complete ? '本期无净销量' : '本期未见销量';
  if (activity === 'started') return complete ? '仅本期有销量' : '仅本期见销量';
  if (activity === 'both') return '两期有销量';
  if (activity === 'inactive') return '未见正销量';
  return '缺对比数据';
}

// Archives with no activity in either period stay searchable without creating
// a sale or affecting any profit subtotal.
export function trackedProducts(rows, catalog) {
  const products = rows.filter(group => group.type === 'sale');
  const known = new Set(products.map(group => group.productKey));
  if (catalog) for (const [skc, record] of catalog) {
    if (known.has(skc)) continue;
    products.push({ ...emptyGroup(JSON.stringify(['catalog',skc])), type:'sale', productKey:skc, skc:record.skc || skc,
      shops:[], unitsChange:zero, revenueChange:zero, delta:null, archiveOnly:true });
  }
  return products;
}

export function describeProduct(row, catalog) {
  if (row.type === 'deduction') return '月度扣款';
  if (row.type === 'dispatch' && !row.skc) return '未分款代发';
  return catalog?.get(row.productKey)?.name || row.skc || row.sku;
}
export function findProducts(products, query, catalog) {
  const term = query?.normalize('NFKC').trim().toUpperCase();
  if (!term) return products;
  const match = value => value?.normalize('NFKC').toUpperCase().includes(term);
  return products.filter(row => {
    const product = catalog?.get(row.productKey);
    if ([row.skc, row.sku, describeProduct(row, catalog)].some(match)) return true;
    if (row.lines.some(line => match(line.store) || match(line.sku))) return true;
    if (product) for (const [sku, spec] of product.variants) if (match(sku) || match(spec)) return true;
    return false;
  });
}

export function growth(change, base) {
  if (!change || !base || base.n <= 0n) return null;
  return change.times(100).dividedBy(base);
}

export const movementFilters = {
  all: '全部', stopped: '上期有售，本期未见', started: '仅本期有售',
  rising: '销量上升', falling: '销量下降', losses: '利润下降', squeezed: '量增利降',
};

export function matchMovement(product, comparison, filter) {
  if (!filter || filter === 'all') return true;
  if (comparison.access) return false;
  if (filter === 'squeezed') return !comparison.reason && productActivity(product, comparison) === 'both' &&
    product.unitsChange.n > 0n && product.delta?.n < 0n;
  if (filter === 'losses') return !comparison.reason && product.delta?.n < 0n;
  if (filter === 'falling') return product.unitsChange.n < 0n;
  if (filter === 'rising') return product.unitsChange.n > 0n;
  return productActivity(product, comparison) === filter;
}

export function canShowRate(row, comparison) {
  return !comparison.access && row.prior.recorded &&
    (row.current.recorded || (!comparison.current.partial && !comparison.differing));
}

export const sortOptions = {
  impact: '影响金额最大', drag: '利润下降最多', lift: '利润增长最多',
  volume: '销量增加最多', decline: '销量下降最多', growth: '销量涨幅最高',
  volumeFall: '销量跌幅最大', income: '销售额增加最多', revenueRate: '销售额涨幅最高',
  revenueFall: '销售额跌幅最大', profitRate: '利润涨幅最高', profitFall: '利润跌幅最大',
};
export function sortMovements(rows, sort, factor, comparison) {
  const value = row => {
    if (factor) return row.effects[factor] ?? zero;
    if (row.archiveOnly) return null;
    const rate = (change, base) => canShowRate(row, comparison) ? growth(change, base) : null;
    switch (sort) {
      case 'growth': case 'volumeFall': return rate(row.unitsChange, row.prior.qty);
      case 'revenueRate': case 'revenueFall': return rate(row.revenueChange, row.prior.revenue);
      case 'profitRate': case 'profitFall': return rate(row.delta, row.prior.profit);
      case 'volume': case 'decline': return row.unitsChange;
      case 'income': return row.revenueChange;
      default: return row.delta;
    }
  };
  const multiplier = ['drag', 'decline', 'volumeFall', 'revenueFall', 'profitFall'].includes(sort) ? -1 : 1;
  return rows.map(row => ({ row, value: value(row) })).sort(({ value: a }, { value: b }) => {
    if (!a || !b || factor || sort === 'impact') return byMagnitude(a, b);
    const diff = a.n * b.d - b.n * a.d;
    return diff < 0n ? multiplier : diff > 0n ? -multiplier : 0;
  }).map(item => item.row);
}
