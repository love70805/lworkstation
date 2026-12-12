import { CostFraction } from './profitAmounts';
import { canonicalPlatformSkc, canonicalPlatformSku } from './identifiers';
import { salesStoreKey } from './salesChartModel';

// This is a bridge between two already priced ledgers. Never select another
// purchase price or round rates to cents while explaining an existing result.
export const zero = CostFraction.from(0);
export const factors = {
  volume: '净销量', price: '平均售价', cost: '采购单价', warehouse: '仓储费率',
  added: '仅本期有记录', absent: '仅对比期有记录', adjustments: '其他净额变化',
  dispatch: '代发节省', deduction: '月度扣款',
};

export const difference = (current, prior) => current == null || prior == null ? null : current.minus(prior);
export const sum = (a, b) => a == null || b == null ? null : a.plus(b);
export function byMagnitude(a, b) {
  if (a == null || b == null) return Number(a == null) - Number(b == null);
  const left = (a.n < 0n ? -a.n : a.n) * b.d;
  const right = (b.n < 0n ? -b.n : b.n) * a.d;
  return left > right ? -1 : left < right ? 1 : 0;
}
export function leadingFactor(effects, delta) {
  if (!delta?.n) return null;
  return Object.keys(effects).filter(key => effects[key].n * delta.n > 0n)
    .sort((a, b) => byMagnitude(effects[a], effects[b]))[0] ?? null;
}

export function saleFacts(row, analysis) {
  const qty = CostFraction.from(row.quantityExact);
  const revenue = CostFraction.from(row.revenueExact);
  const cost = analysis.unitCosts[row.key];
  const unit = cost == null ? null : CostFraction.from(cost);
  const rate = CostFraction.from(analysis.warehouseRate);
  const sku = canonicalPlatformSku(row.platformSku);
  const skc = row.platformSkc?.includes('、') ? '' : row.platformSkc || '';
  const productKey = skc ? canonicalPlatformSkc(skc) : null;
  return {
    type: 'sale', productKey, skc, sku, store: row.store, qty, revenue, unit, rate,
    price: qty.n > 0n ? revenue.dividedBy(qty) : null,
    profit: unit == null ? null : revenue.minus(qty.times(unit.plus(rate))),
  };
}

// Order of substitution: prior unit margin × unit change, then apply each
// change in selling price and expense rates to the current number of units.
// Distinct SKU mixes therefore cannot masquerade as price changes.
export function saleEffects(prior, current) {
  if (!prior) return { added: current.profit };
  if (!current) return { absent: zero.minus(prior.profit) };
  if (!prior.price || !current.price || prior.revenue.n < 0n || current.revenue.n < 0n) {
    return { adjustments: current.profit.minus(prior.profit) };
  }
  return {
    volume: current.qty.minus(prior.qty).times(prior.price.minus(prior.unit).minus(prior.rate)),
    price: current.qty.times(current.price.minus(prior.price)),
    cost: current.qty.times(prior.unit.minus(current.unit)),
    warehouse: current.qty.times(prior.rate.minus(current.rate)),
  };
}

const identity = item => JSON.stringify([salesStoreKey(item.store), item.productKey, item.sku, item.type]);
const makeSide = () => ({ qty: zero, revenue: zero, profit: zero, recorded: false });
export function emptyGroup(key) {
  return { key, prior: makeSide(), current: makeSide(), effects: {}, lines: [] };
}
function addSide(target, facts) {
  if (!facts) return;
  target.recorded = true;
  target.profit = sum(target.profit, facts.profit);
  if (facts.type !== 'sale') return;
  target.qty = target.qty.plus(facts.qty);
  target.revenue = target.revenue.plus(facts.revenue);
}
function accumulate(group, line) {
  group.lines.push(line);
  addSide(group.prior, line.prior);
  addSide(group.current, line.current);
  for (const [key, amount] of Object.entries(line.effects)) {
    group.effects[key] = (group.effects[key] ?? zero).plus(amount);
  }
}
function grouped(groups, key, fields) {
  if (!groups.has(key)) groups.set(key, { ...emptyGroup(key), ...fields });
  return groups.get(key);
}
function finish(group) {
  const delta = difference(group.current.profit, group.prior.profit);
  const effects = group.effects;
  if (delta && Object.values(effects).reduce(sum, zero).minus(delta).n !== 0n) {
    throw new Error('利润变化与因素合计不一致，请重新读取账本。');
  }
  return Object.assign(group, { delta, main: leadingFactor(effects, delta),
    unitsChange: group.current.qty.minus(group.prior.qty),
    revenueChange: group.current.revenue.minus(group.prior.revenue) });
}

function indexFacts(facts) {
  const result = new Map();
  for (const item of facts) {
    const key = identity(item);
    if (result.has(key)) throw new Error('店铺或商品身份重复，请核对平台 SKU 与店铺。');
    result.set(key, item);
  }
  return result;
}

const noMovement = item => !item || (item.type === 'sale' &&
  item.qty.n === 0n && item.revenue.n === 0n && item.profit?.n === 0n);

export function explainProfit(priorFacts, currentFacts) {
  const prior = indexFacts(priorFacts), current = indexFacts(currentFacts);
  const shops = new Map(), products = new Map(), total = emptyGroup('all');
  const movements = [];
  for (const key of new Set([...prior.keys(), ...current.keys()])) {
    // A fully offset side contributes no activity. Retain the other period
    // and any unresolved cost or non-zero amount, even if units net to zero.
    const left = noMovement(prior.get(key)) ? null : prior.get(key);
    const right = noMovement(current.get(key)) ? null : current.get(key);
    if (!left && !right) continue;
    const { store, skc, sku, productKey, type } = right || left;
    const delta = difference(right ? right.profit : zero, left ? left.profit : zero);
    const effects = !delta ? {} : type === 'sale' ? saleEffects(left, right) : { [type]: delta };
    const line = { key, store, sku, skc, productKey, type, prior: left, current: right, delta, effects, main: leadingFactor(effects, delta) };
    const storeKey = salesStoreKey(store);
    const groupKey = JSON.stringify([type, productKey, productKey ? null : sku]);
    accumulate(total, line);
    accumulate(grouped(shops, storeKey, { store }), line);
    const product = grouped(products, groupKey, { skc, sku, productKey, type, shops: new Map() });
    accumulate(product, line);
    accumulate(grouped(product.shops, storeKey, { store, groupKey, skc, sku, productKey, type }), line);
  }
  const order = (a, b) => byMagnitude(a.delta, b.delta) || a.key.localeCompare(b.key, 'zh-CN', { numeric: true });
  for (const product of products.values()) {
    product.shops = [...product.shops.values()].map(finish).sort(order);
    movements.push(...product.shops);
  }
  return { total: finish(total), shops: [...shops.values()].map(finish).sort(order),
    products: [...products.values()].map(finish).sort(order), movements: movements.sort(order) };
}
