import { db } from "../db/clientDatabase";
import { getActiveMemberContext } from "./selectionRepository";
import Dexie from 'dexie';
import { cachedDerived, sourceRevision, ledgerTableRevision, assertSourceRevision, retrySourceRead, observeSourceRevision } from '../db/derivedCache';
import { readLedgerSalesRows } from './ledgerReadCache';
import { readPageSaleChunks } from './ledgerPageSalesRepository';
import { periodDetailColumns } from '../../domain/ledgerPageSales';
import { runDerivedComputation } from './derivedComputationService';
import { canonicalStore } from "../../domain/batchSalesImport";
import { salesDayStatus, salesStoreKey } from '../../domain/salesChartModel';

const salesRevision = id => JSON.stringify(['salesRows','importBatches'].map(table => ledgerTableRevision(table,id)));
async function fullMonthBatches(ledger) {
  const batches = await db.importBatches.where('ledgerId').equals(ledger.id).toArray();
  return batches.filter(batch => {
    const c = batch.sourceCoverage;
    const filtered = ['supplierNumbers','platformSkcs','platformSkus','skcs','skus'].some(field=>batch.filterOptions?.[field]?.length);
    return batch.workspaceId === ledger.workspaceId && batch.period === ledger.period && batch.status === 'completed'
      && !filtered && !batch.errorCount && c?.scope === 'full_month' && c.period === ledger.period && c.store && salesStoreKey(c.store) === salesStoreKey(batch.store)
      && ['import_preview','manual'].includes(c.declarationSource) && c.version === 1 && Number.isInteger(batch.validRowCount);
  }).map(({id,store,validRowCount}) => ({id,storeKey:salesStoreKey(store),count:validRowCount}));
}

function cachedSales(ledgerId, options) {
  if (Dexie.currentTransaction?.mode === 'readwrite') return options.compute();
  return cachedDerived({ ...options, revisionReader: () => salesRevision(ledgerId) });
}

function readScopedSales(scope, aggregate) {
  return retrySourceRead(() => readScopedSalesOnce(scope, aggregate));
}

async function readScopedSalesOnce({ workspaceId, ledgerId, store = "all", allowMissingStore = false }, aggregate) {
    const revision = sourceRevision();
    const current = await getActiveMemberContext();
    const ledger = await db.ledgers.get(ledgerId);
    if (!workspaceId || current.workspaceId !== workspaceId || !ledger || ledger.workspaceId !== workspaceId) throw new Error("账本不属于当前工作区。");
    const rows = await readLedgerSalesRows(workspaceId, ledgerId);
    if (!allowMissingStore && store !== "all" && !rows.some((row) => canonicalStore(row.store) === canonicalStore(store))) throw new Error("店铺不属于当前账本。");
    assertSourceRevision(revision);
    const result = await aggregate(store === "all" ? rows : rows.filter((row) => canonicalStore(row.store) === canonicalStore(store)), ledger.period);
    assertSourceRevision(revision);
    return result;
}

// Both the single-ledger view and a historical window need the same chart
// and coverage. Share their in-flight read, not just the persisted result.
function loadSales(ledger, store, today, platformSkc) {
  const { workspaceId, id: ledgerId, period } = ledger;
  const calendar = period < today.slice(0, 7) ? 'closed' : today;
  return cachedSales(ledgerId, {
    scope: [workspaceId, ledgerId, store === 'all' ? null : canonicalStore(store), period, calendar, ...(platformSkc ? [platformSkc] : [])],
    formula: platformSkc ? 'product-sales@1' : 'daily-sales@6-coverage', sharedInput: !platformSkc,
    compute: async () => {
      const [pageChunks, fullBatches] = await Promise.all([readPageSaleChunks(workspaceId, ledgerId, { parent: ledger }), fullMonthBatches(ledger)]);
      const hasStore = store === 'all' || pageChunks.some(chunk => [...chunk.stores.keys()].some(name => canonicalStore(name) === canonicalStore(store)));
      return { hasStore, data: await runDerivedComputation('sales', { pageChunks, workspaceId, period, store, today, fullBatches, platformSkc }) };
    },
  });
}

export async function readLedgerSalesAnalytics(scope) {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const { workspaceId, ledgerId, store = 'all' } = scope;
  return retrySourceRead(async () => {
    const revision = sourceRevision();
    const [current, ledger] = await Promise.all([getActiveMemberContext(), db.ledgers.get(ledgerId)]);
    if (!workspaceId || current.workspaceId !== workspaceId || ledger?.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
    assertSourceRevision(revision);
    await observeSourceRevision();
    const result = await loadSales(ledger, store, today, scope.platformSkc);
    assertSourceRevision(revision);
    if (!result.hasStore && !scope.allowMissingStore) throw new Error('店铺不属于当前账本。');
    const { chartMonth } = result.data;
    return chartMonth && chartMonth.today !== today ? { ...result.data, chartMonth: { ...chartMonth, today } } : result.data;
  });
}

export async function readLedgerDailySalesDetails({ workspaceId, ledgerId, store = "all", date }) {
  const scope = { workspaceId, ledgerId, store, date };
  return readScopedSales(scope, async (rows, period) => {
    const detail = await cachedSales(ledgerId, { scope: [workspaceId, ledgerId, store === 'all' ? null : canonicalStore(store), period, date], formula: 'daily-details@1', compute: () => runDerivedComputation('day', { rows, period, date }) });
    return { ...await applyDateCoverage(scope, detail), scope };
  });
}

async function applyDateCoverage(scope, detail) {
  if (!scope.date) return detail;
  const { chartMonth } = await readLedgerSalesAnalytics({...scope,allowMissingStore:true});
  const day = chartMonth.daily.find(item => item.date === scope.date);
  const status = scope.saleSource && day?.status === 'data' && !detail.rows.length
    ? salesDayStatus(scope.date, false, chartMonth, chartMonth.today) : day?.status;
  if (status === 'data' || status === 'known_zero') return {...detail,status};
  return {...detail,status:'unknown',availability:status,totalsExact:{...detail.totalsExact,revenueExact:null,quantityExact:null},rows:[],stores:[],skuRows:[]};
}

export async function readLedgerPeriodSalesDetails({ workspaceId, ledgerId, store = 'all', date = null, range, saleSource, platformSkc }) {
  const scope = { workspaceId, ledgerId, store, date };
  return retrySourceRead(async () => {
    const revision = sourceRevision();
    const [current, ledger] = await Promise.all([getActiveMemberContext(), db.ledgers.get(ledgerId)]);
    if (!workspaceId || current.workspaceId !== workspaceId || ledger?.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
    if (!await observeSourceRevision()) await db.salesRows.count();
    const { period } = ledger;
    const detail = await cachedSales(ledgerId, {
      scope: [workspaceId, ledgerId, store === 'all' ? null : canonicalStore(store), period, date, saleSource ?? 'all', platformSkc ?? null,
        ...(range ? [range.from,range.through] : [])],
      formula: 'period-sku-details@4',
      compute: async () => {
        const chunks = await readPageSaleChunks(workspaceId, ledgerId, { parent: ledger });
        return runDerivedComputation('period-detail', { detailChunks: chunks.map(periodDetailColumns), workspaceId, store, period, date, range, saleSource, platformSkc });
      },
    });
    const covered = await applyDateCoverage({...scope,saleSource,platformSkc}, detail);
    assertSourceRevision(revision);
    return { ...covered, scope };
  });
}

// Keep the displayed series together even when a long history exceeds the
// shared cache's entry limit. This retains only one workspace/store view.
let recentMonthlySeries;
export async function readWorkspaceSalesMonths({ workspaceId, store = 'all', ledgerIds, platformSkc }, isCurrent = () => true) {
  return retrySourceRead(async () => {
    const revision = sourceRevision();
    const current = await getActiveMemberContext();
    if (!workspaceId || current.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
    const ledgers = ledgerIds
      ? await db.ledgers.bulkGet([...new Set(ledgerIds)])
      : await db.ledgers.where('workspaceId').equals(workspaceId).toArray();
    if (ledgers.some(ledger => ledger?.workspaceId !== workspaceId)) throw new Error('账本不属于当前工作区。');
    if (!await observeSourceRevision()) await db.salesRows.count();
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const storeKey = store === 'all' ? null : canonicalStore(store);
    const previous = !Dexie.currentTransaction && recentMonthlySeries?.workspaceId === workspaceId
      && recentMonthlySeries.storeKey === storeKey && recentMonthlySeries.platformSkc === platformSkc ? recentMonthlySeries.entries : null;
    const entries = new Map();
    // Historical plotting retains compact summaries only. Read each cold ledger
    // transiently instead of filling the shared raw-row cache with up to 600k rows.
    for (const ledger of ledgers.sort((a, b) => a.period.localeCompare(b.period) || a.id.localeCompare(b.id))) {
      if (!isCurrent()) return [];
      const calendar = ledger.period < today.slice(0, 7) ? 'closed' : today;
      const version = JSON.stringify([ledger.period, calendar, salesRevision(ledger.id)]);
      const prior = previous?.get(ledger.id);
      if (prior?.version === version) {
        entries.set(ledger.id, prior);
        continue;
      }
      const { data } = await loadSales(ledger, store, today, platformSkc);
      assertSourceRevision(revision);
      entries.set(ledger.id, { version, month: { ...data.chartMonth, today, ledgerId: ledger.id } });
    }
    assertSourceRevision(revision);
    if (isCurrent() && !Dexie.currentTransaction) recentMonthlySeries = { workspaceId, storeKey, entries, platformSkc };
    return Array.from(entries.values(), entry => entry.month);
  });
}
