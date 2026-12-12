import { Exact } from '../../domain/profitAmounts';
import { cachedDerived, tableRevisionReader, sourceRevision } from '../db/derivedCache';

const salesSources = ['ledgers', 'salesRows'].map(tableRevisionReader);
export const rankRevision = () => JSON.stringify(salesSources.map(read => read() ?? sourceRevision()));

// Feed the newest month first. A SKU without recent sales can still appear
// in the top five based on its own most recent three selling months.
export function salesRanking() {
  const ranked = new Map();
  function add(ledger, groups) {
    for (const row of groups) {
      const key = row.canonicalPlatformSku;
      if (!key) continue;
      let item = ranked.get(key);
      if (!item) {
        item = {key, ledgerId:ledger.id, period:ledger.period, months:0, revenue:new Exact(0)};
        ranked.set(key, item);
      }
      if (item.lastPeriod !== ledger.period) {
        if (item.months === 3) continue;
        item.months++;
        item.lastPeriod = ledger.period;
      }
      item.revenue = item.revenue.plus(row.revenueExact);
    }
  }
  function topFive() {
    return [...ranked.values()].sort((a,b) => b.revenue.cmp(a.revenue)
      || b.period.localeCompare(a.period) || a.key.localeCompare(b.key)).slice(0,5)
      .map(({ key, ledgerId, period, revenue }) => ({ key, ledgerId, period, revenue:revenue.toFixed() }));
  }
  return { add, topFive };
}

// A partial list can never supply a workspace-wide ranking. Capture the
// revision before reading sales so an edit cannot publish stale amounts.
export function cachedSalesLeaders(workspaceId, ledgers, revision, compute) {
  return cachedDerived({
    scope:[workspaceId, ledgers.map(row => [row.id, row.period])], formula:'sales-leaders@2',
    revisionReader:rankRevision, revision, compute, navigation:true,
  });
}
