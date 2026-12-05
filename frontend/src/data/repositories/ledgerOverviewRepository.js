import { readAccountingSupplement } from './inventoryAccountingRepository';
import { getLedgerSnapshot } from './profitRepository';
import { readCachedReportProducts } from './derivedComputationService';
import { sumCostAmounts } from '../../domain/profitAmounts';
import { Exact, exactSum } from '../../domain/profitReports';
import { db } from '../db/clientDatabase';
import { cachedDerived, sourceRevision, assertSourceRevision, retrySourceRead, observeSourceRevision } from '../db/derivedCache';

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

export async function withCurrentLedgerResults(ledgers) {
  return retrySourceRead(async () => {
    await observeSourceRevision();
    const revision = sourceRevision();
    const results=[];
    for(const original of new Map(ledgers.filter(Boolean).map(ledger => [ledger.id, ledger])).values()){
      const snapshot=await getLedgerSnapshot(original.id, { summaryOnly: true, profitPage: true });
      if(!snapshot)continue;
      const ledger=snapshot.ledger;
      const lines=await readCachedReportProducts({snapshot});
      const missing=lines.some(line=>line.unitCostExact==null);
      const [dispatch,deduction]=await Promise.all([readAccountingSupplement(ledger,'dispatch'),readAccountingSupplement(ledger,'deduction')]);
      const stores=[...new Set(lines.map(line=>line.store))];
      const complete=deduction&&stores.every(store=>deduction.coveredStores.includes(store));
      const productProfit=sumCostAmounts(lines,'profitExact');
      const net = missing ? null : productProfit
        .plus(new Exact(dispatch?.adoptedQuantityExact ?? 0).times(ledger.warehouseRate ?? '0.7'))
        .minus(deduction?.signedAmountExact ?? 0);
      const profitExact = net?.decimal() ?? null;
      const profit = net ? Number(profitExact) : null;
      const revenueExact = exactSum(lines, 'revenueExact');
      const quantityExact = exactSum(lines, 'quantityExact');
      const summary = { ...ledger.summary, revenueExact, revenue:Number(revenueExact), quantityExact, quantity:Number(quantityExact) };
      const currentResult={state:missing?'pending':'current',label:missing?'待补成本':complete?'本月利润':deduction?'暂计利润':'未扣款利润',profit,profitExact,profitFraction:net?.pair() ?? null,report:null,
        deductionStatus: complete ? 'complete' : deduction ? 'partial' : 'missing', needsAttention: missing || !complete};
      results.push({...ledger,summary,liveResult:currentResult,currentResult});
    }
    assertSourceRevision(revision);
    return results;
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
