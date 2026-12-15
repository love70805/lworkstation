import Dexie from 'dexie';
import { readAccountingMode, readAccountingSupplement, projectAccountingLedger } from './inventoryAccountingRepository';
import { getActiveMemberContext } from './selectionRepository';
import { getLedgerSnapshot } from './profitRepository';
import { readCachedReportProducts } from './derivedComputationService';
import { salesRanking, cachedSalesLeaders, rankRevision } from './salesLeaders';
import { sumCostAmounts } from '../../domain/profitAmounts';
import { Exact, exactSum, REPORT_FORMULA_VERSION } from '../../domain/profitReports';
import { LOWEST_ACCOUNTING } from '../../domain/inventoryAccounting';
import { LEDGER_COST_IDENTITY_VERSION } from '../../domain/ledgerCostIdentity';
import { deductionCoverage } from '../../domain/ledgerWorkflow';
import { db } from '../db/clientDatabase';
import { inventoryEvidenceRevision } from '../db/inventoryRevisions';
import { cachedDerived, sourceRevision, ledgerTableRevision, assertSourceRevision, retrySourceRead, observeSourceRevision } from '../db/derivedCache';

export function profitReportHeader(report) {
  if (!report) return report;
  const { fileBase64, ...header } = report;
  return header;
}

export async function readLedgerReportHeaderRows(ledger) {
  const headers = [];
  // IndexedDB cannot project individual fields. Decode one record at a time
  // and release its file here, before retaining the next report header.
  await db.profitReports.where('ledgerId').equals(ledger.id).each(report => {
    if (report.workspaceId === ledger.workspaceId) headers.push(profitReportHeader(report));
  });
  return headers;
}

export async function readLedgerReportHeaders(ledger, revision = sourceRevision()) {
  return cachedDerived({
    scope: [ledger.workspaceId, ledger.id], formula: 'report-headers@1', revision,
    compute: () => readLedgerReportHeaderRows(ledger),
  });
}

async function calculateOverview(id, ranking) {
  const snapshot = await getLedgerSnapshot(id, { summaryOnly:true, profitPage:true, overviewOnly:true });
  if (!snapshot) return null;
  const { ledger } = snapshot;
  // A newly created month has no report yet. Do not let that prevent the
  // other months from loading, or treat the absence of sales as a zero profit.
  if (!snapshot.rows.length) {
    // Some older ledgers still have totals, but no detail to verify profit.
    // Keep those figures visible and direct the user to the original source.
    const stored = ledger.summary ?? {};
    const revenueExact = String(stored.revenueExact ?? stored.revenue ?? 0);
    const quantityExact = String(stored.quantityExact ?? stored.quantity ?? 0);
    const summary = { ...stored, revenueExact, revenue:Number(revenueExact), quantityExact, quantity:Number(quantityExact) };
    const hasSummary = [summary.revenue, summary.quantity, stored.groupCount, stored.skuLineCount,
      stored.sourceRowCount, stored.realOrderCount, stored.penaltyExact ?? stored.penalty].some(value => Number(value ?? 0) !== 0);
    const currentResult = { state:hasSummary ? 'summary_only' : 'empty', label:hasSummary ? '仅有摘要，待核对来源' : '待导入台账', profit:null, profitExact:null,
      profitFraction:null, report:null, deductionStatus:null, needsAttention:true };
    return { ...ledger, summary, liveResult:currentResult, currentResult };
  }
  const lines = await readCachedReportProducts({ snapshot });
  ranking?.add(ledger, snapshot.pageSales.groups);
  const missing = lines.some(line => line.unitCostExact == null);
  const [dispatch, deduction] = await Promise.all([
    readAccountingSupplement(ledger, 'dispatch'), readAccountingSupplement(ledger, 'deduction'),
  ]);
  const stores = [...new Set(lines.map(line => line.store))];
  const coverage = deductionCoverage(stores, deduction);
  const complete = coverage.status === 'complete';
  const net = missing ? null : sumCostAmounts(lines, 'profitExact')
    .plus(new Exact(dispatch?.adoptedQuantityExact ?? 0).times(ledger.warehouseRate ?? '0.7'))
    .minus(deduction?.signedAmountExact ?? 0);
  const profitExact = net?.decimal() ?? null;
  const revenueExact = exactSum(lines, 'revenueExact');
  const quantityExact = exactSum(lines, 'quantityExact');
  const summary = { ...ledger.summary, revenueExact, revenue:Number(revenueExact), quantityExact, quantity:Number(quantityExact) };
  const currentResult = {
    state: missing ? 'pending' : 'current',
    label: missing ? '待补成本' : complete ? '本月利润' : deduction ? '暂计利润' : '未扣款利润',
    profit: net ? Number(profitExact) : null, profitExact, profitFraction: net?.pair() ?? null, report:null,
    deductionStatus: coverage.status, needsAttention: missing || !complete,
  };
  return { ...ledger, summary, liveResult:currentResult, currentResult };
}

const overviewFormula = REPORT_FORMULA_VERSION + ':' + LEDGER_COST_IDENTITY_VERSION + ':ledger-overview@2';
const monthTables = ['ledgers', 'salesRows', 'costApprovals', 'monthlySupplementBatches'];
const publishedCosts = ['erpCostRows', 'erpCostBatches'];
let previousList;

async function calculateList(ids, workspaceId, revision) {
  const mode = await readAccountingMode(workspaceId);
  // In the history-based calculation a purchase published for another ledger
  // can affect this month too. The scoped clocks also cover moves and deletes.
  const history = mode === LOWEST_ACCOUNTING ? inventoryEvidenceRevision() : null;
  const tables = history ? monthTables : [...monthTables, ...publishedCosts];
  const salesVersion = rankRevision();
  const parents = await db.ledgers.bulkGet(ids);
  // Only a fresh, newest-first scan has every month's report groups. Reuse
  // it for the dashboard instead of reading all sales again on navigation.
  let ranking = ids.length > 1 && parents.every((ledger, i) => ledger?.workspaceId === workspaceId
    && (!i || parents[i - 1].period >= ledger.period)) ? salesRanking() : null;
  const previous = new Map(previousList?.deref()?.map(item => [item.version, item]));
  const items = [];
  for (const parent of parents) {
    if (!parent || parent.workspaceId !== workspaceId) continue;
    const ledger = await projectAccountingLedger(parent, mode);
    const version = JSON.stringify([workspaceId, ledger.id, ledger.period, mode, ledger.warehouseRate, history,
      ...tables.map(table => ledgerTableRevision(table, ledger.id))]);
    const prior = previous.get(version);
    if (prior) {
      ranking = null;
      items.push(prior);
    } else {
      const value = await calculateOverview(ledger.id, ranking);
      if (value) items.push({ version, value });
    }
    assertSourceRevision(revision);
  }
  if (ranking && items.length === ids.length) {
    await cachedSalesLeaders(workspaceId, parents, salesVersion, ranking.topFive);
  }
  return items;
}

export async function withCurrentLedgerResults(ledgers) {
  const ids = [...new Set(ledgers.filter(Boolean).map(ledger => ledger.id))];
  if (!ids.length) return [];
  return retrySourceRead(async () => {
    const observable = await observeSourceRevision();
    const revision = sourceRevision();
    if (!observable || Dexie.currentTransaction) {
      const results = [];
      for (const id of ids) {
        const value = await calculateOverview(id);
        if (value) results.push(value);
      }
      assertSourceRevision(revision);
      return results;
    }
    const { workspaceId } = await getActiveMemberContext();
    // One small entry for the requested list. The bounded cache cannot hold
    // every month's intermediate sales groups, evidence and product lines.
    const items = await cachedDerived({
      formula:overviewFormula, scope:[workspaceId, ids], revision, navigation:true,
      compute:() => calculateList(ids, workspaceId, revision),
    });
    assertSourceRevision(revision);
    // Only a hint for the next edit. Do not pin another list outside the cache.
    if (ids.length > 1 && typeof WeakRef !== 'undefined') previousList = new WeakRef(items);
    return structuredClone(items.map(item => item.value));
  });
}

// This is the same product calculation used by the profit page. Monthly
// supplements are deliberately not allocated to a filtered store.
export async function readWorkspaceScopeSummary(workspaceId, ledgerId, store = 'all') {
  return retrySourceRead(async () => {
    await observeSourceRevision(); const revision = sourceRevision();
    const snapshot = await getLedgerSnapshot(ledgerId, { summaryOnly: true });
    if (snapshot.ledger?.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
    const lines = await readCachedReportProducts({ snapshot });
    const selected = lines.filter(line => store === 'all' || line.store === store);
    const sum = key => new Exact(exactSum(selected, key));
    const missing = new Set(selected.filter(line => line.unitCostExact == null).map(line => JSON.stringify([line.store,line.platformSku]))).size;
    assertSourceRevision(revision);
    return { revenue: sum('revenueExact').toNumber(), quantity: sum('quantityExact').toNumber(), profit: missing ? null : sum('profitExact').toNumber(), missing };
  });
}
