import { getLedgerSnapshot, getProfitPageCostEvidence } from './profitRepository';
import { readCachedReportProducts } from './derivedComputationService';
import { getActiveMemberContext } from './selectionRepository';
import { retrySourceRead, assertSourceRevision, sourceRevision, observeSourceRevision } from '../db/derivedCache';
import { adoptedCostEvidence, selectedPurchaseBasis } from '../../domain/erpPurchaseEvidence';
import { CostFraction } from '../../domain/profitAmounts';

// Read the same compact product lines as the home totals. Purchase documents
// are loaded individually when a row is expanded.
export function readWorkspaceCostObservation({workspaceId, ledgerId, store = 'all'}) {
  return retrySourceRead(async () => {
    await observeSourceRevision();
    const revision = sourceRevision();
    const snapshot = await getLedgerSnapshot(ledgerId, { summaryOnly: true, profitPage: true });
    const ledger = snapshot?.ledger;
    if (!ledger || ledger.workspaceId !== workspaceId) throw new Error('请重新选择当前工作区的账本。');
    const products = await readCachedReportProducts({snapshot});
    if ((await getActiveMemberContext()).workspaceId !== workspaceId) throw new Error('工作区已切换，请刷新总览。');
    assertSourceRevision(revision);
    const rows = products.filter(row => store === 'all' || row.store === store);
    rows.sort((a,b) => a.canonicalPlatformSku.localeCompare(b.canonicalPlatformSku)
      || a.store.localeCompare(b.store, 'zh-CN'));
    // Policy source IDs are strings. Keep the original key type for IDB.get.
    return { rows, ledger, costs: new Map(snapshot.costs.map(row => [String(row.id), row])),
      approvals: new Map(snapshot.approvals.map(row => [String(row.id), row])) };
  });
}

export async function readObservationEvidence({ledger, costs, approvals}, line) {
  if (line.costSource === 'manual_override') {
    const approval = approvals.get(String(line.costApprovalId));
    if (approval) return {raw: approval.approvedAmount, reason: approval.reason, date: approval.approvedAt?.slice(0,10)};
  }
  if (line.costSource === 'erp') {
    const selection = costs.get(String(line.costSourceRecordId));
    const evidence = selection && await getProfitPageCostEvidence({
      workspaceId: ledger.workspaceId, ledgerId: ledger.id, platformSku: line.platformSku,
      id: selection.id, batchId: selection.batchId, mode: ledger.accountingMode, selection,
    });
    if (evidence) {
      const {selected} = adoptedCostEvidence(evidence);
      const basis = selectedPurchaseBasis(selected);
      const raw = basis ? CostFraction.from(basis.amount).dividedBy(basis.quantity).decimal()
        : evidence.unitCostExact ?? evidence.unitCost;
      const orders = selected.map(row => row.order1688 || row.purchaseOrderNo || row.purchaseOrderId).filter(Boolean);
      return {raw, basis, warehouseSku: evidence.warehouseSku,
        orders: [...new Set(orders)].join('、') || evidence.orderNumber};
    }
  }
  throw new Error('成本来源已变化，请刷新总览后再查看。');
}
