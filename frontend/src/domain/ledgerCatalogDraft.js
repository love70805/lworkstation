import { canonicalPlatformSkc, canonicalPlatformSku } from './identifiers';
import { catalogAttributeKey } from './catalogAttributes';

const text = value => String(value ?? '').normalize('NFKC').trim();
const key = value => text(value).toUpperCase();

export function hasPositiveCatalogSale(row, store = row.store) {
  const quantity = Number(row.quantityExact ?? row.quantity ?? row.qty);
  return Boolean(key(row.store) && key(row.store) === key(store) && !row.isDeduction
    && !/盘亏|扣款|罚款|违约|退货|退款/.test(row.movementType ?? '')
    && Number.isFinite(quantity) && quantity > 0);
}

// Only the automatic pending status from old ledger imports can be inferred.
// A SKU with competing parents or a sale from a different store is insufficient.
export function ledgerListingDefaultCandidates(products, skus, identities) {
  const eligible = new Map(products.filter(product => product.attributes?.catalogOrigin === 'ledger_import'
    && product.productStatus === 'pending_review' && !product.attributes.fieldEdits?.productStatus
    && (!product.userStatus || product.userStatus === 'pending_review')
    && !['inactive', 'deleted'].includes(product.status)
    && [undefined, null, '', 'pending_review', 'on_sale'].includes(product.salesStatus)
    && [undefined, null, '', 'unpublished', 'on_sale'].includes(product.publicationStatus)).map(product => [product.id, product]));
  const result = new Set();
  if (!eligible.size) return result;
  const owners = new Map(), parents = new Map();
  for (const sku of skus) {
    if (!text(sku.platformSku)) continue;
    const id = canonicalPlatformSku(sku.platformSku);
    const product = eligible.get(sku.productId);
    const agrees = !text(sku.platformSkc) || key(sku.platformSkc) === key(product?.platformSkc);
    owners.set(id, owners.has(id) || !agrees ? null : product);
  }
  for (const row of identities) {
    if (!text(row.platformSku) || !text(row.platformSkc)) continue;
    const sku = canonicalPlatformSku(row.platformSku);
    if (!owners.get(sku)) continue;
    const skc = canonicalPlatformSkc(row.platformSkc);
    parents.set(sku, parents.has(sku) && parents.get(sku) !== skc ? null : skc);
  }
  for (const row of identities) {
    if (!row.hasLedgerSale || !text(row.platformSku) || !text(row.platformSkc)) continue;
    const sku = canonicalPlatformSku(row.platformSku), product = owners.get(sku);
    if (product?.platformSkc && parents.get(sku) === canonicalPlatformSkc(product.platformSkc)
      && (!product.store || key(product.store) === key(row.store))) result.add(product.id);
  }
  return result;
}

// Keep identities only while the importer streams the source from disk.
// Sales prices and reference costs are deliberately absent from this contract.
export function createLedgerCatalogDraftBuilder() {
  const identities = new Map();
  return {
    addRows(rows, batchId) {
      for (const row of rows) {
        const platformSku = text(row.platformSku);
        if (!platformSku) continue;
        const sku = canonicalPlatformSku(platformSku);
        const entry = identities.get(sku) ?? {
          platformSku, canonicalPlatformSku: sku, skcs: new Map(), stores: new Map(),
          attributes: new Set(), supplierNumbers: new Set(), batchIds: new Set(),
        };
        if (text(row.platformSkc)) entry.skcs.set(canonicalPlatformSkc(row.platformSkc), text(row.platformSkc));
        if (text(row.store)) entry.stores.set(key(row.store), text(row.store));
        if (text(row.attribute)) entry.attributes.add(text(row.attribute));
        if (text(row.supplierNumber)) entry.supplierNumbers.add(text(row.supplierNumber));
        if (text(row.platformSkc) && hasPositiveCatalogSale(row)) entry.hasLedgerSale = true;
        entry.batchIds.add(batchId);
        identities.set(sku, entry);
      }
    },
    finish() {
      const candidates = [], issues = [];
      for (const entry of identities.values()) {
        const reason = entry.skcs.size === 0 ? 'missing_skc' : entry.skcs.size > 1 ? 'skc_conflict'
          : entry.stores.size !== 1 ? 'store_conflict' : null;
        if (reason) { issues.push({ platformSku: entry.platformSku, reason }); continue; }
        const attributes = [...entry.attributes];
        const conflictingAttribute = new Set(attributes.map(catalogAttributeKey)).size > 1;
        if (conflictingAttribute) issues.push({ platformSku: entry.platformSku, reason: 'attribute_conflict' });
        candidates.push({
          platformSku: entry.platformSku, canonicalPlatformSku: entry.canonicalPlatformSku,
          platformSkc: [...entry.skcs.values()][0], canonicalPlatformSkc: [...entry.skcs.keys()][0],
          store: [...entry.stores.values()][0], attribute: conflictingAttribute ? '' : attributes[0] ?? '',
          supplierNumbers: [...entry.supplierNumbers], batchIds: [...entry.batchIds], hasLedgerSale: Boolean(entry.hasLedgerSale),
        });
      }
      return { candidates, issues };
    },
  };
}
