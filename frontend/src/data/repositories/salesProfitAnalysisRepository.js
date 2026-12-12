import Dexie from 'dexie';
import { assertSourceRevision, cachedDerived, peekDerived, retrySourceRead, observeSourceRevision, sourceRevision, ledgerTableRevision, tableRevisionReader } from '../db/derivedCache';
import { inventoryCalculationRevision, inventoryLowestRevision } from '../db/inventoryRevisions';
import { db } from '../db/clientDatabase';
import { readAccountingSupplement, readAccountingMode, projectAccountingLedger } from './inventoryAccountingRepository';
import { LOWEST_ACCOUNTING } from '../../domain/inventoryAccounting';
import { getActiveMemberContext } from './selectionRepository';
import { buildSalesDispatch } from '../../domain/salesDispatchContribution';
import { getLedgerSnapshot } from './profitRepository';
import { readPageSaleChunks } from './ledgerPageSalesRepository';
import { runDerivedComputation } from './derivedComputationService';
import { REPORT_FORMULA_VERSION } from '../../domain/profitReports';

const trendFormula = REPORT_FORMULA_VERSION + ':shop-sources@3';

const localCostTables = ['erpCostRows', 'erpCostBatches'];
const sharedEvidence = [...localCostTables, 'erpCostInbox', 'erpCostRequests'].map(tableRevisionReader);
const visibleMonthVersions = new WeakMap();

export function readSalesProfitAnalysis(options, previousMonth) {
  // A selected product shows sales only. Dispatch is registered by the
  // month and must never be carried wholesale into one product.
  if (options.platformSkc) options = { ...options, includeDispatch: false };
  if (options.daily == null || Dexie.currentTransaction) return calculateSalesProfit(options);
  return retrySourceRead(async () => {
    const { workspaceId, ledgerId, store = 'all', includeDispatch = true } = options;
    const opening = sourceRevision();
    if (!await observeSourceRevision()) return calculateSalesProfit(options);
    const [member, original] = await Promise.all([getActiveMemberContext(), db.ledgers.get(ledgerId)]);
    if (!original || original.workspaceId !== workspaceId || member.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
    const mode = ['weighted', LOWEST_ACCOUNTING].includes(options.requestedMode) ? options.requestedMode : await readAccountingMode(workspaceId);
    const ledger = await projectAccountingLedger(original, mode);
    const tables = ['salesRows', 'ledgers', 'costApprovals'];
    let historyLedgers = null;
    if (mode === LOWEST_ACCOUNTING) {
      // Shared purchase history can change the result in more than one month.
      historyLedgers = await db.ledgers.where('workspaceId').equals(workspaceId).primaryKeys();
    } else tables.push(...localCostTables);
    if (includeDispatch) tables.push('monthlySupplementBatches', 'monthlySupplementRows');
    const revisionReader = () => JSON.stringify([
      ...tables.map(name => ledgerTableRevision(name, ledgerId)),
      ...(historyLedgers ? sharedEvidence.map(read => read() ?? sourceRevision()) : []),
    ]);
    const scopeFor = daily => [workspaceId, ledgerId, ledger.period, store, mode, ledger.warehouseRate, includeDispatch,
      historyLedgers, daily, options.saleSource ?? 'all', options.platformSkc ?? null];
    const scope = scopeFor(options.daily);
    const formula = trendFormula + (options.platformSkc ? ':product-trend' : ':monthly-trend');
    const revision = revisionReader();
    const visibleVersion = JSON.stringify([scope, revision]);
    // The chart already holds the visible months, even when the general cache
    // has evicted some of their large product breakdowns.
    let result = previousMonth && visibleMonthVersions.get(previousMonth) === visibleVersion ? previousMonth : null;
    // A daily chart already priced the full month, including undated rows.
    // Do not sum its days or load the same cost snapshot a second time.
    if (!result && !options.daily) {
      const daily = peekDerived({ scope:scopeFor(true), formula, revision, revisionReader,
        sharedInput:options.platformSkc ? false : 'summary' });
      if (daily) result = { ...daily, days:{} };
    }
    result ??= await cachedDerived({
      scope, formula,
      revision, revisionReader, sharedInput: options.daily && !options.platformSkc ? 'summary' : false,
      compute: () => calculateSalesProfit(options, true),
    });
    assertSourceRevision(opening);
    visibleMonthVersions.set(result, visibleVersion);
    return result;
  });
}

function calculateSalesProfit({ workspaceId, ledgerId, store = 'all', daily = true, includeDispatch = true, requestedMode, saleSource, platformSkc }, summary = false) {
  return retrySourceRead(async () => {
    const snapshot = await getLedgerSnapshot(ledgerId, { summaryOnly: true, profitPage: true, requestedMode });
    if (!snapshot || snapshot.ledger.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
    const { ledger, pageSales, costs, approvals, rows, dataVersion } = snapshot;
    if (pageSales.reportError) throw new Error(pageSales.reportError);
    const revisionReader = ledger.accountingMode === 'historical_lowest' ? inventoryLowestRevision : inventoryCalculationRevision;
    async function compute() {
      const pageChunks = daily ? await readPageSaleChunks(workspaceId, ledgerId, { parent: ledger }) : undefined;
      return runDerivedComputation('sales-profit', {
        ledger, identities: rows, approvals, costs, groups: pageSales.groups, store,
        workspaceId, pageChunks, saleSource, platformSkc, compactDays: summary,
      });
    }
    // A versioned chart already has an outer cache. Retain only one copy.
    const result = summary ? await compute() : await cachedDerived({
      scope: [workspaceId, ledgerId, store, daily, ledger.accountingMode, ledger.warehouseRate, saleSource ?? 'all', platformSkc ?? null],
      formula: trendFormula + ':sales-product', revision: dataVersion, revisionReader, compute,
    });
    let dispatch = null;
    if (includeDispatch) {
      const batch = await readAccountingSupplement(ledger, 'dispatch');
      if (batch) {
        const rows = db.monthlySupplementRows.where('batchId').equals(batch.id);
        if (!await observeSourceRevision()) await rows.count();
        dispatch = await cachedDerived({
          scope:[workspaceId, ledgerId, batch.id, store, ledger.warehouseRate], formula:'dispatch-contribution@1', boundedMemory:true,
          compute:async () => buildSalesDispatch(batch, await rows.toArray(), ledger, store),
        });
      }
    }
    assertSourceRevision(dataVersion, revisionReader);
    return { ...result, period:ledger.period, dispatch };
  });
}
