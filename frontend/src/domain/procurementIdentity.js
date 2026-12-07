import { canonicalPlatformSku } from './identifiers.js';

export const PROCUREMENT = 'store_procurement';
export const isProcurement = row => row?.sourceKind === PROCUREMENT;

// A settlement bill may have multiple transactions for one SKU. A regular
// sales import groups by product, a procurement import updates transactions.
export function salesImportGroup(row) {
  if (!isProcurement(row)) return row.groupKey;
  return JSON.stringify([row.store.normalize('NFKC').trim().toUpperCase(), row.orderId,
    canonicalPlatformSku(row.platformSku), row.procurementBusinessId || '', row.procurementSourceId || '', row.supplierNumber]);
}
