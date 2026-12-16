import { canonicalPlatformSkc, canonicalPlatformSku, canonicalWarehouseSku } from "./identifiers";
import { erpSupplierLink, matchingErpCatalogSuppliers } from "./erpProductCatalog";

const text = value => String(value ?? "").trim();
const identifier = (normalize, value) => text(value) ? normalize(value) : "";
const objectKey = value => JSON.stringify(Object.entries(value ?? {}).toSorted(([a], [b]) => a.localeCompare(b)));
const addSource = (sources, source) => {
  if (source && !sources.some(item => objectKey(item) === objectKey(source))) sources.push(source);
};

// Presentation only: repeated deliveries share a card, while all provenance and
// different content remain available. No source envelope or draft is mutated.
export function groupErpCatalogSources(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const key = identifier(canonicalPlatformSku, row.platformSku);
    if (!groups.has(key)) groups.set(key, { key, platformSku: row.platformSku, versions: [] });
    const group = groups.get(key);
    const versionKey = JSON.stringify([identifier(canonicalPlatformSkc, row.platformSkc), identifier(canonicalWarehouseSku, row.warehouseSku),
      row.attribute, row.productName, row.imageUrl, row.storeName, row.trusted !== false, row.reason, row.supplierSummary]);
    let version = group.versions.find(item => item.key === versionKey);
    if (!version) { version = { ...row, key: versionKey, sources: [] }; group.versions.push(version); }
    addSource(version.sources, row.source);
  }
  return [...groups.values()];
}

export function groupErpCatalogPurchases(rows = []) {
  const groups = new Map();
  for (const [index, row] of rows.entries()) {
    const purchase = row.purchaseCatalog ?? {};
    const platformSkus = [...new Set((row.platformSkus ?? [row.platformSku]).filter(text).map(canonicalPlatformSku))].sort();
    const key = JSON.stringify([text(row.supplierName), purchase.supplierId, identifier(canonicalWarehouseSku, row.warehouseSku), platformSkus,
      purchase.purchaseSpecificationAndModel1688, purchase.model1688, purchase.specificationAndModel, purchase.productColor,
      purchase.purchaseProportion1688, purchase.pictureLink1688, purchase.picturesLinking]);
    if (!groups.has(key)) groups.set(key, { ...row, key, platformSkus, records: [] });
    const group = groups.get(key), source = row.source ?? {};
    const identified = source.recordId || purchase.purchaseOrderDetailId || ((source.purchaseOrderId || source.purchaseOrderNo) && source.lineNumber != null);
    const recordKey = JSON.stringify([identified ? null : index, source.recordId, source.purchaseOrderId, source.purchaseOrderNo, source.lineNumber, objectKey(purchase)]);
    let record = group.records.find(item => item.key === recordKey);
    if (!record) { record = { ...row, key: recordKey, sources: [] }; group.records.push(record); }
    addSource(record.sources, source);
  }
  return [...groups.values()];
}

export function erpSupplierLinks(supplier, candidates = []) {
  const identified = matchingErpCatalogSuppliers(supplier, candidates);
  const matches = [supplier, ...(identified.length === 1 ? identified : [])];
  const links = new Map();
  for (const match of matches) {
    const urls = new Set([match.sourceUrl, ...(match.sourceLinks ?? []).map(item => item.url)]);
    let records;
    for (const url of urls) {
      const link = erpSupplierLink(url);
      if (!link) continue;
      if (!links.has(link.url)) links.set(link.url, { ...link, sources: new Map() });
      const { sources } = links.get(link.url);
      // All links for this supplier share the same evidence. Key it once, only for valid URLs.
      records ??= (match.sourceRecords ?? []).filter(Boolean).map(source => [objectKey(source), source]);
      for (const [key, source] of records) {
        if (!sources.has(key)) sources.set(key, source);
      }
    }
  }
  return [...links.values()].map(link => ({ ...link, sources: [...link.sources.values()] }));
}
