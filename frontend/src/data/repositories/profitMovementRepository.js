import Dexie from 'dexie';
import { getActiveMemberContext } from './selectionRepository';
import { assertSourceRevision, cachedDerived, observeSourceRevision, retrySourceRead, sourceRevision } from '../db/derivedCache';
import { readLedgerPeriodSalesDetails, readLedgerSalesAnalytics } from './salesAnalyticsRepository';
import { readSalesProfitAnalysis } from './salesProfitAnalysisRepository';
import { readTrendDeductions } from './trendDeductions';
import { withChartProfit } from '../../domain/salesProfitAnalysis';
import { saleFacts, sum, zero } from '../../domain/profitDrivers';
import { CostFraction } from '../../domain/profitAmounts';
import { salesStoreKey } from '../../domain/salesChartModel';
import { canonicalPlatformSkc } from '../../domain/identifiers';
import { dispatchFacts, previousPeriod } from '../../domain/profitComparison';

function assertPeriod(period, ledger) {
  if (period !== ledger.period) throw new Error('账本月份已变化，请重新选择。');
}

// Keep only bounded, in-memory views. The shared cache drops them on a
// source change, including edits to cost, rate, supplements or membership.
// Avoid reusing a pre-transaction snapshot or bypassing workspace checks.
async function canReuse(workspaceId) {
  if ((await getActiveMemberContext()).workspaceId !== workspaceId) throw new Error('请重新选择当前工作区。');
  return !Dexie.currentTransaction && await observeSourceRevision();
}

function productMonth(scope, period, revision, reusable, analysis) {
  async function compute() {
    const facts = analysis ?? await readSalesProfitAnalysis({...scope, daily:false, includeDispatch:false});
    assertPeriod(facts.period, { period });
    return facts.month.products;
  }
  return reusable ? cachedDerived({
    formula:'movement-products@1', scope:[scope.workspaceId, scope.ledgerId, period],
    revision, compute, persist:false, sharedInput:'summary',
  }) : compute();
}

// A visit from the sidebar may have just one ledger. Start on the latest
// recorded day rather than a future day or a trailing zero of an older month.
export function readProfitMovement({ workspaceId, ledgers, target, mode, custom, autoDay = false }) {
  return retrySourceRead(async () => {
    const revision = sourceRevision();
    const reusable = await canReuse(workspaceId);
    const today = new Date().toLocaleDateString('sv-SE', { timeZone:'Asia/Shanghai' });
    const byPeriod = new Map(ledgers.map(l => [l.period, l]));
    const sales = new Map(), profits = new Map();
    function loadMonth(ledger) {
      if (!sales.has(ledger.id)) sales.set(ledger.id, readLedgerSalesAnalytics({ workspaceId, ledgerId: ledger.id }));
      return sales.get(ledger.id);
    }
    let value = target;
    if (autoDay && byPeriod.has(target)) {
      const { chartMonth } = await loadMonth(byPeriod.get(target));
      assertPeriod(chartMonth.period, byPeriod.get(target));
      value = chartMonth.daily.findLast(day => day.status === 'data')?.date ?? target + '-01';
    }
    const monthly = value.length === 7;
    const reference = previousPeriod(value, mode, custom);
    const ids = new Set([reference, value].filter(Boolean).map(date => byPeriod.get(date.slice(0, 7))?.id).filter(Boolean));

    async function readSide(stamp) {
      const period = stamp?.slice(0, 7);
      const ledger = byPeriod.get(period);
      if (!ledger) return { value: stamp, unavailable: !stamp ? '上月无同日' : stamp + ' 未导入账本' };
      const date = monthly ? null : stamp;
      const scope = { workspaceId, ledgerId: ledger.id };
      const compute = () => collect(ledger, stamp, scope, date);
      if (!reusable) return compute();
      return cachedDerived({
        formula:'movement-side@2', scope:[workspaceId, ledger.id, stamp, today],
        revision, compute, persist:false, sharedInput:'comparison',
      });
    }

    async function collect(ledger, stamp, scope, date) {
      const { period } = ledger;
      // Read the three projections together while their sales shards are hot.
      // An empty ledger is still a gap, even if it has no cost snapshot yet.
      if (!profits.has(ledger.id)) profits.set(ledger.id, readSalesProfitAnalysis({ ...scope, daily: !monthly }));
      const [salesResult, profitResult, detailResult] = await Promise.allSettled([
        loadMonth(ledger),
        profits.get(ledger.id),
        readLedgerPeriodSalesDetails({ ...scope, date }),
      ]);
      if (salesResult.status === 'rejected') throw salesResult.reason;
      const { chartMonth } = salesResult.value;
      assertPeriod(chartMonth.period, ledger);
      if (!chartMonth.monthlySegments.length) return { ...scope, value:stamp, period, date, unavailable:period + ' 暂无销售明细' };
      if (profitResult.status === 'rejected') throw profitResult.reason;
      if (detailResult.status === 'rejected') throw detailResult.reason;
      const analysis = profitResult.value, detail = detailResult.value;
      for (const source of [analysis, detail]) assertPeriod(source.period, ledger);
      // The history chart can reuse both months' sales without pricing them again.
      if (reusable) await productMonth(scope, period, revision, true, analysis);
      const month = withChartProfit(monthly ? { ...chartMonth, daily: [] } : chartMonth, analysis);
      const dispatch = date ? analysis.dispatch?.days[date] : analysis.dispatch?.month;
      return { ...scope, value: stamp, period, date, month,
        sales: detail.skuRows.map(row => saleFacts(row, analysis)),
        dispatch: dispatch?.products.map(dispatchFacts) ?? [] };
    }
    const [prior, current, deductions] = await Promise.all([
      readSide(reference), readSide(value),
      monthly && ids.size ? readTrendDeductions(workspaceId, [...ids]) : null,
    ]);
    assertSourceRevision(revision);
    const withDeductions = side => ({ ...side, deduction:deductions?.get(side.ledgerId) });
    return { current:withDeductions(current), prior:withDeductions(prior) };
  });
}

// Load at most six compact monthly aggregates when a product is opened.
// Missing ledgers and absent records stay as gaps, never inferred zeroes.
export function readProductHistory({ workspaceId, ledgers, end, skc, keys }) {
  return retrySourceRead(async () => {
    const revision = sourceRevision();
    const reusable = await canReuse(workspaceId);
    const periods = new Map(ledgers.map(l=>[l.period,l]));
    const start = [...periods.keys()].sort()[0];
    const rows = [];
    const parent = canonicalPlatformSkc(skc);
    for (let period = end; period >= start && rows.length < 6; period = previousPeriod(period)) {
      const ledger = periods.get(period);
      if (!ledger) { rows.unshift({ period, gap:'未导入' }); continue; }
      const scope = { workspaceId, ledgerId:ledger.id };
      let products;
      try {
        products = await productMonth(scope,period,revision,reusable);
      } catch (error) {
        const {chartMonth} = await readLedgerSalesAnalytics(scope);
        assertPeriod(chartMonth.period, ledger);
        if (chartMonth.monthlySegments.length) throw error;
        rows.unshift({period, gap:'空账本'});
        continue;
      }
      const shops = new Set();
      let qty = zero, revenue = zero, profit = zero;
      for (const [key, amounts] of Object.entries(products)) {
        const [store, product] = JSON.parse(key);
        if (!product || canonicalPlatformSkc(product) !== parent || (keys && !keys.includes(salesStoreKey(store)))) continue;
        shops.add(store);
        qty = qty.plus(amounts.quantityExact);
        revenue = revenue.plus(amounts.revenueExact);
        profit = sum(profit, amounts.profitExact == null ? null : CostFraction.from(amounts.profitFraction ?? amounts.profitExact));
      }
      rows.unshift(shops.size ? {period, qty, revenue, profit} : {period, gap:'未见记录'});
      assertSourceRevision(revision);
    }
    assertSourceRevision(revision);
    return rows;
  });
}
