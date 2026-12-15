import { selectionTrafficReason } from './erpProductCatalog';
import { canonicalPlatformSku, canonicalPlatformSkc } from './identifiers';

const key = value => String(value ?? '').normalize('NFKC').trim().toUpperCase();
const values = (rows, name) => new Set(rows.map(row => key(row[name])).filter(Boolean));
const different = (rows, name) => values(rows, name).size > 1;
const shopFields = ['storeId', 'storeName'];
const conflicts = (rows, fields) => fields.some(field => different(rows, field));
const shopKnown = row => shopFields.some(field => key(row[field]));
const sameShop = (a, b) => !conflicts([a,b], shopFields) &&
  shopFields.some(field => key(a[field]) && key(a[field]) === key(b[field]));

export const discoveryPlatform = product => key(product.salesPlatform) || 'SHEIN';

// A local store label may be an internal number. Resolve ERP store aliases
// only through an unambiguous, previously registered SKU in the same product.
// Matching a suffix, a warehouse prefix or a picture is never sufficient.
export function inspectVariantDiscovery({ product, target, registered, group, existing, owners, ledger, otherParents }) {
  const choices = product.attributes?.variantChoices ?? {};
  const excluded = new Set([...(product.attributes?.excludedVariants ?? []).map(row => row.platformSku),
    ...(product.attributes?.excludedIdentitySkus ?? [])].map(key));
  const known = new Map(existing.map(row => [key(row.platformSku), row]));
  const expected = new Set(registered.map(item => key(item.platformSku)));
  const blocked = new Set(group.conflicts.map(key));
  const parent = canonicalPlatformSkc(target.platformSkc);
  const buckets = new Map();
  for (const row of group.rows) {
    const id = canonicalPlatformSku(row.platformSku);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(row);
  }

  function identityIssue(id, rows) {
    if (blocked.has(id) || otherParents.has(id) || rows.some(r => key(r.platformSkc) !== parent)) return '平台 SKU 对应多个 SKC';
    if (owners.has(id) && owners.get(id) !== product.id) return '平台 SKU 已归其他商品';
    if (rows.some(row => key(row.platform) !== key(target.platform))) return '平台缺失或不一致';
    if (rows.some(row => !shopKnown(row)) || conflicts(rows, shopFields)) return '店铺缺失或不一致';
    if (different(rows, 'warehouseSku')) return '对应多个仓库 SKU';
    const previous = known.get(id);
    if (previous?.warehouseSku && key(previous.warehouseSku) !== key(rows[0].warehouseSku)) return '仓库 SKU 与原档案不一致';
    const sales = ledger.get(id) ?? [];
    if (sales.some(row => key(row.platformSkc) !== parent || key(row.store) !== key(target.store))) return '店铺或父款与台账不一致';
    if (conflicts(rows, ['attribute','productName'])) return '规格或名称来源冲突';
    return '';
  }

  const anchors = [];
  for (const [id, rows] of buckets) {
    if (expected.has(id) && !identityIssue(id, rows)
        && (ledger.has(id) || known.get(id)?.warehouseSku)) anchors.push(...rows);
  }
  const shopConflict = conflicts(anchors, shopFields) || anchors.some(anchor => !sameShop(anchor, anchors[0]));
  const rows = [];
  for (const [id, sources] of buckets) {
    const first = sources[0];
    let issue = identityIssue(id, sources);
    if (!issue && (shopConflict || !sources.every(row => anchors.length
      ? anchors.some(anchor => sameShop(row, anchor))
      : key(row.storeName) === key(target.store) || key(row.storeId) === key(target.store)))) issue = '无法确认同店归属';
    const row = { ...first };
    for (const field of ['productName','attribute','imageUrl','storeId','storeName']) row[field] = sources.find(r => r[field])?.[field] ?? '';
    const choice = choices[id];
    const traffic = Boolean(selectionTrafficReason(row) || selectionTrafficReason(known.get(id)));
    const previous = known.get(id);
    const removed = excluded.has(id) || choice?.state === 'excluded';
    const kind = issue ? 'conflict' : removed ? 'excluded' : previous ? 'existing' : traffic ? 'traffic' : 'new';
    rows.push({ ...row, id, kind, issue, traffic, manual: choice?.source === 'manual', hasSalesRows: ledger.has(id),
      selectable: group.complete && (kind === 'new' || kind === 'traffic'),
      warehouseSkus: [...values(sources, 'warehouseSku')] });
  }
  const matched = rows.filter(r => expected.has(r.id) && !r.issue).length;
  const missing = registered.filter(r => !buckets.has(key(r.platformSku))).map(r => r.platformSku);
  return { rows, matched, missing, registeredCount: expected.size, warehouseCount: values(group.rows,'warehouseSku').size,
    complete: group.complete, store: product.store, platformSkc: product.platformSkc, productId:product.id,
    name: product.name, status: product.status, updatedAt: product.updatedAt };
}
