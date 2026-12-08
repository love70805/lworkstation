import { getLedgerSnapshot, getProfitPageCostEvidence } from './profitRepository';
import { readCachedReportProducts } from './derivedComputationService';
import { getActiveMemberContext } from './selectionRepository';
import { db } from '../db/clientDatabase';
import { readProfitPageSales } from './profitPageSalesRepository';
import { retrySourceRead, assertSourceRevision, sourceRevision, observeSourceRevision } from '../db/derivedCache';
import { adoptedCostEvidence, selectedPurchaseBasis } from '../../domain/erpPurchaseEvidence';
import { CostFraction, Exact, sumCostAmounts } from '../../domain/profitAmounts';
import { canonicalPlatformSku } from '../../domain/identifiers';

// Rank on sales only. Older months count for a SKU until it has three
// recorded months, even when another SKU sold more recently.
async function rankProducts(workspaceId) {
  const ledgers = await db.ledgers.where('workspaceId').equals(workspaceId).reverse().sortBy('period');
  const ranked = new Map();
  for (const ledger of ledgers) {
    const {groups, rows, reportError} = await readProfitPageSales(ledger);
    if (reportError && rows.length) throw new Error(ledger.period + ' · ' + reportError);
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
  return [...ranked.values()].sort((a,b) => b.revenue.cmp(a.revenue)
    || b.period.localeCompare(a.period) || a.key.localeCompare(b.key)).slice(0,5);
}

function latestProduct({key, ledgerId, period, revenue}, {ledger, products, identities}) {
  const rows = products.filter(row => row.canonicalPlatformSku === key);
  if (!rows.length) throw new Error('账本商品已变化，请刷新总览。');
  const units = [...new Set(rows.map(row => row.unitCostExact).filter(value => value != null))]
    .sort((a,b) => new Exact(a).cmp(b));
  const complete = rows.every(row => row.unitCostExact != null && row.profitExact != null);
  const stores = new Set(rows.map(row => row.store));
  const specifications = new Set();
  for (const row of identities) {
    if (stores.has(row.store) && canonicalPlatformSku(row.platformSku ?? row.sku) === key) {
      const label = String(row.attribute ?? '').trim();
      if (label) specifications.add(label);
    }
  }
  return {
    key, ledgerId, period, mode:ledger.accountingMode, recentRevenue:revenue.toFixed(),
    sku:rows[0].platformSku, skc:rows[0].platformSkc || rows[0].groupSkc || '',
    specifications:[...specifications],
    stores:[...stores].sort(),
    minUnit:units[0] ?? null, maxUnit:units.at(-1) ?? null,
    profit:complete ? sumCostAmounts(rows,'profitExact').decimal() : null,
  };
}

// Use live ledger decisions even when there are no exports or legacy profit
// lines. Only price the latest selling month of each of the five leaders.
export function readTopCostProducts(workspaceId) {
  return retrySourceRead(async () => {
    await observeSourceRevision();
    const revision = sourceRevision();
    const checkWorkspace = async () => {
      if ((await getActiveMemberContext()).workspaceId !== workspaceId) throw new Error('工作区已切换，请刷新总览。');
    };
    await checkWorkspace();
    const top = await rankProducts(workspaceId);
    const prices = new Map();
    for (const ledgerId of new Set(top.map(row => row.ledgerId))) {
      const snapshot = await getLedgerSnapshot(ledgerId, {summaryOnly:true, profitPage:true});
      if (snapshot?.ledger.workspaceId !== workspaceId) throw new Error('账本已变化，请刷新总览。');
      prices.set(ledgerId, {ledger:snapshot.ledger, products:await readCachedReportProducts({snapshot}), identities:snapshot.rows});
    }
    await checkWorkspace();
    assertSourceRevision(revision);
    return top.map(item => latestProduct(item,prices.get(item.ledgerId)));
  });
}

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
