import { canonicalPlatformSku } from './identifiers';
import { storeSkuKey } from './manualCostOverride';
import { missingErpCostScope } from './erpCostSupplement';

// Only live transactions count. A corrected row can now belong to a newer file.
export function procurementSources(rows, batches) {
  const active = new Map();
  for (const row of rows) {
    if (!active.has(row.batchId)) active.set(row.batchId, new Map());
    active.get(row.batchId).set(canonicalPlatformSku(row.platformSku), row.platformSku);
  }
  return batches.filter(batch => active.has(batch.id))
    .sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(batch => ({ id:batch.id, store:batch.store, fileName:batch.fileName,
      skus:[...active.get(batch.id).values()] }));
}

export function procurementCostScopes(sources, formalSalesLines, delivery = {}) {
  if (!sources?.length) return [];
  const lines = new Map(formalSalesLines.map(row => [storeSkuKey(row.store, row.platformSku), row]));
  const requestSkus = new Set((delivery.request?.expectedSkus ?? []).map(row => canonicalPlatformSku(row.platformSku)));
  return sources.map(source => {
    const rows = source.skus.map(sku => lines.get(storeSkuKey(source.store,sku))).filter(Boolean);
    const missing = rows.filter(row => !row.decision.eligibleForExactProfit);
    const collectible = missing.filter(row => row.costIdentityIssue?.code !== 'ledger_sku_skc_conflict');
    const pendingCandidates = collectible.filter(row => requestSkus.has(canonicalPlatformSku(row.platformSku)));
    const readyFromRequest = missingErpCostScope(pendingCandidates, delivery).expectedSkus;
    const ready = new Set(readyFromRequest.map(row => canonicalPlatformSku(row.platformSku)));
    const scope = missingErpCostScope(collectible.filter(row => {
      const sku = canonicalPlatformSku(row.platformSku);
      return !requestSkus.has(sku) || ready.has(sku);
    }));
    return { ...source, scope, loading: rows.length !== source.skus.length, missing:missing.length,
      conflicts:missing.length - collectible.length, awaiting:collectible.length - scope.expectedSkus.length };
  });
}
