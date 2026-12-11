import { canonicalPlatformSkc, canonicalPlatformSku } from '../../domain/identifiers';
import { comparePublishedRows } from '../../domain/profitPageProjection';
import { resolveFormalCostDecision } from '../../domain/costPolicy';
import { accountingApprovals } from '../../domain/inventoryAccounting';
import { createManualOverrideLookup, storeIdentity } from '../../domain/manualCostOverride';
import { db } from '../db/clientDatabase';
import { projectAccountingLedger } from './inventoryAccountingRepository';

// A newer voided or unusable publication suppresses an older value. Inspect
// purchase evidence only for the winning row with a visible, matching sale.
export function selectionCostHeads(ledgers, batches, retainRows = false) {
  const byLedger = new Map(ledgers.map(row => [row.id, row]));
  const byBatch = new Map(batches.map(row => [row.id, row]));
  const heads = new Map();
  function add(row) {
    const ledger = byLedger.get(row.ledgerId), batch = byBatch.get(row.batchId);
    if (!ledger || !batch || batch.ledgerId !== ledger.id || !String(row.platformSku ?? '').trim()
      || (row.workspaceId && row.workspaceId !== ledger.workspaceId)
      || (batch.workspaceId && batch.workspaceId !== ledger.workspaceId)) return;
    const key = JSON.stringify([ledger.id, canonicalPlatformSku(row.platformSku)]);
    const previous = heads.get(key);
    if (previous && comparePublishedRows(previous, row) > 0) return;
    const head = { id:row.id, publishedAt:row.publishedAt, platformSkc:row.platformSkc };
    heads.set(key, head);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ledger.period) || batch.status !== 'published' || !String(row.platformSkc ?? '').trim()
      || row.referenceOnly || row.accountingMode === 'historical_lowest'
      || (row.sourceEnvelopeBatchId && batch.sourceContract?.batchId && row.sourceEnvelopeBatchId !== batch.sourceContract.batchId)) return;
    head.published = true;
    if (retainRows) head.row = row;
  }
  return { heads, add };
}

// Resolve per owned ledger, SKU and store. Only expose a scalar for a proven
// sale with a matching parent, and never relabel a manual correction as ERP.
export async function selectionAdoptedErpCosts({heads, ledgerById, costConflicts, identities, platformSkus, visibleProducts}) {
  if (!heads.size || !platformSkus.length || !identities.length) return [];
  const products = new Map(visibleProducts.map(product => [product.id, product]));
  const owners = new Map();
  for (const sku of platformSkus) {
    if (!String(sku.platformSku ?? '').trim()) continue;
    const key = canonicalPlatformSku(sku.platformSku);
    const product = products.get(sku.productId);
    if (owners.has(key) || !String(product?.platformSkc ?? '').trim() || !storeIdentity(product.store)
      || (String(sku.platformSkc ?? '').trim() && canonicalPlatformSkc(sku.platformSkc) !== canonicalPlatformSkc(product.platformSkc))) {
      owners.set(key, null);
    } else owners.set(key, product);
  }
  const salesByLedger = Map.groupBy(identities, row => row.ledgerId);
  const results = [];
  for (const [ledgerId, sales] of salesByLedger) {
    const ledger = ledgerById.get(ledgerId);
    if (!ledger) continue;
    const matches = new Map();
    for (const sale of sales) {
      if (!sale.hasLedgerSale || !String(sale.platformSku ?? '').trim() || !String(sale.platformSkc ?? '').trim()) continue;
      const sku = canonicalPlatformSku(sale.platformSku), store = storeIdentity(sale.store);
      const key = JSON.stringify([ledgerId, sku]);
      const head = heads.get(key);
      const owner = owners.get(sku);
      if (!head?.published || costConflicts.has(key) || !owner || storeIdentity(owner.store) !== store
        || canonicalPlatformSkc(owner.platformSkc) !== canonicalPlatformSkc(sale.platformSkc)
        || canonicalPlatformSkc(head.platformSkc) !== canonicalPlatformSkc(sale.platformSkc)) continue;
      matches.set(head.id, {head, store, platformSku:sale.platformSku, platformSkc:sale.platformSkc});
    }
    if (!matches.size) continue;
    const [approvals, projected] = await Promise.all([
      db.costApprovals.where('ledgerId').equals(ledgerId).toArray(), projectAccountingLedger(ledger,'weighted'),
    ]);
    const manual = createManualOverrideLookup(accountingApprovals(approvals, 'weighted'));
    const wanted = [...matches.values()].filter(row => !manual({...row, workspaceId:ledger.workspaceId, ledgerId}));
    for (let offset = 0; offset < wanted.length; offset += 32) {
      const chunk = wanted.slice(offset, offset + 32);
      const costs = chunk[0].head.row ? chunk.map(({head}) => head.row) : await db.erpCostRows.bulkGet(chunk.map(({head}) => head.id));
      for (const [index, cost] of costs.entries()) {
        if (!cost) continue;
        const {store, platformSku, platformSkc} = chunk[index];
        const decision = resolveFormalCostDecision({workspaceId:ledger.workspaceId, ledgerId, period:ledger.period,
          accountingMode:'weighted', store, platformSku, erpCost:cost});
        if (decision.source === 'erp') results.push({ledgerId, period:ledger.period, store, platformSku, platformSkc,
          unitCost:decision.unitCostExact, sourceRecordId:cost.id, warehouseRate:projected.warehouseRate ?? '0.7'});
      }
    }
  }
  return results;
}
