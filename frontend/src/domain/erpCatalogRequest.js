import { normalizeErpCatalogFields, normalizeErpCatalogMappings, normalizeErpCatalogCoverage, normalizeErpCatalogUrl, normalizeErpSupplierLinks } from './erpCatalogFields.js';
import { canonicalPlatformSkc, canonicalPlatformSku, canonicalWarehouseSku, normalizePlatformSkc, normalizePlatformSku, normalizeWarehouseSku, normalizeWorkspaceId } from './identifiers.js';

export function originalPurchaseTotal(value, checked) {
  if (checked == null || typeof value !== 'string') return checked;
  const source = value.trim();
  return source === String(checked) ? checked : source;
}

export const ERP_CATALOG_REQUEST_KIND = 'catalog';
export const ERP_CATALOG_MESSAGE_TYPE = 'shopeers.erp.catalog.batch';
export const ERP_CATALOG_INBOX_FORMAT = 'shopeers-erp-catalog-inbox';
export const ERP_CATALOG_BATCH_FORMAT = 'shopeers-erp-catalog-batch';
export const ERP_CATALOG_VERSION = 1;
export const ERP_CATALOG_GROUPS = Object.freeze(['directory', 'mappings', 'images', 'suppliers', 'purchaseEvidence']);

// Summarize durable catalog receipts, independently of monthly cost adoption.
// Each SKC uses its newest receipt; one complete batch cannot complete the whole request.
export function erpCatalogRequestProgress(request, receipts = []) {
  const targets = new Set((request.platformSkcs ?? []).map(canonicalPlatformSkc));
  const requestedGroups = request.missingGroups ?? ERP_CATALOG_GROUPS;
  const newest = new Map();
  for (const receipt of receipts) {
    const catalog = receipt.catalog ?? receipt.envelope?.catalog;
    if (!catalog || catalog.requestId !== (request.requestId ?? request.id) || catalog.workspaceId !== request.workspaceId
      || catalog.ledgerPeriod !== request.ledgerPeriod || (catalog.ledgerId ?? null) !== (request.ledgerId ?? null)) continue;
    for (const item of catalog.query?.platformSkcs ?? []) {
      const skc = canonicalPlatformSkc(typeof item === 'string' ? item : item.platformSkc);
      if (!targets.has(skc)) continue;
      const previous = newest.get(skc);
      if (!previous || String(catalog.generatedAt ?? '') >= String(previous.generatedAt ?? '')) newest.set(skc, catalog);
    }
  }
  const missing = new Set();
  let completeSkcCount = 0;
  for (const skc of targets) {
    const catalog = newest.get(skc);
    let complete = true;
    for (const group of requestedGroups) {
      const coverage = catalog?.coverage?.[group];
      const ready = coverage?.state === 'complete' || coverage?.state === 'partial' && coverage.reasons?.length > 0
        && coverage.reasons.every(reason => reason === 'query_scope_subset');
      if (!ready) { missing.add(group); complete = false; }
    }
    if (complete) completeSkcCount++;
  }
  return { state: targets.size > 0 && !missing.size ? 'complete' : newest.size ? 'partial' : 'pending',
    missingGroups: [...missing], completeSkcCount, totalSkcCount: targets.size };
}

const required = (value, label) => { const text = String(value ?? '').trim(); if (!text) throw new Error(`${label}不能为空。`); return text; };
const optional = value => String(value ?? '').trim() || null;
const timestamp = (value, label) => { const text = required(value, label); if (!Number.isFinite(Date.parse(text))) throw new Error(`${label}不是有效时间。`); return text; };
const unique = values => [...new Set((Array.isArray(values) ? values : []).map(optional).filter(Boolean))];
const period = value => { const text = required(value, 'ERP 资料适用月份'); if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw new Error('ERP 资料适用月份必须为 YYYY-MM。'); return text; };
const evidenceRef = sku => `warehouse:${canonicalWarehouseSku(sku)}`;

function skcs(values) {
  const result = new Map();
  for (const item of Array.isArray(values) ? values : []) { const sku = normalizePlatformSkc(typeof item === 'string' ? item : item?.platformSkc); result.set(canonicalPlatformSkc(sku), sku); }
  if (!result.size) throw new Error('ERP 资料请求至少需要一个已经确认的平台 SKC。');
  return [...result.values()];
}

// Discovery is metadata only. Its rows must never reach the normal catalog
// projection or enlarge the registered platform pairs for a cost task.
function discoveryScope(value, skcScope, sourceProductIds) {
  if (value.discoveryTargets == null) return {};
  if (value.ledgerId || value.sourceRequestId || !Array.isArray(value.discoveryTargets)
      || unique(value.missingGroups).sort().join(',') !== 'directory,mappings'
      || !value.idempotencyKey?.startsWith('variants:')) throw new Error('同款查询仅支持独立商品档案任务。');
  const remaining = new Set(skcScope), sources = new Set(sourceProductIds);
  const discoveryTargets = value.discoveryTargets.map(item => {
    const platformSkc = normalizePlatformSkc(item.platformSkc);
    const productId = required(item.productId, '来源商品');
    if (!remaining.delete(canonicalPlatformSkc(platformSkc)) || !sources.delete(productId)) throw new Error('同款查询的商品归属或范围重复。');
    return { productId, platformSkc, store: required(item.store, '店铺'), platform: required(item.platform, '销售平台') };
  });
  if (remaining.size || sources.size) throw new Error('同款查询缺少商品或店铺。');
  return { discoveryTargets };
}

function validateDiscovery(input, scope, request) {
  if (input.discovery == null && !request?.discoveryTargets) return null;
  if (input.platformScopePolicy !== 'ledger_platform_pair' || !Array.isArray(input.discovery)
    || request && !request.discoveryTargets || input.rows.length || input.ledgerId) throw new Error('同款查询回执与档案任务不符，请使用新版助手重试。');
  const remaining = new Set(scope);
  const groups = input.discovery.map(group => {
    const platformSkc = normalizePlatformSkc(group.platformSkc);
    const parent = canonicalPlatformSkc(platformSkc);
    if (!remaining.delete(parent) || !Array.isArray(group.rows) || !Array.isArray(group.conflicts)) throw new Error('同款映射超出请求范围或重复。');
    for (const row of group.rows) {
      if (canonicalPlatformSkc(row?.platformSkc) !== parent) throw new Error('同款映射含其他 SKC。');
      normalizePlatformSku(row.platformSku);
      normalizeWarehouseSku(row.warehouseSku);
    }
    const rows = normalizeErpCatalogMappings(group.rows);
    if (rows.some(row => !row.platformSku || !row.warehouseSku || !row.platformSkc)
        || group.rows.some(row => ['platformSku','platformSkc','warehouseSku'].some(key => typeof row[key] !== 'string'))) throw new Error('同款查询含无效标识。');
    const directoryComplete = group.directoryComplete === true;
    const conflicts = unique(group.conflicts);
    const skus = new Set(rows.map(row => canonicalPlatformSku(row.platformSku)));
    if (conflicts.some(id => !skus.has(canonicalPlatformSku(id)))) throw new Error('同款冲突记录超出本款范围。');
    return { platformSkc, directoryComplete, complete: directoryComplete && group.complete === true && rows.length > 0, conflicts, rows };
  });
  if (remaining.size) throw new Error('同款查询缺少部分商品回执。');
  return groups;
}

export function validateErpCatalogRequest(value) {
  if (!value || value.kind !== ERP_CATALOG_REQUEST_KIND) throw new Error('ERP 资料请求类型不受支持。');
  const platformSkcs = skcs(value.platformSkcs);
  const scope = new Set(platformSkcs.map(canonicalPlatformSkc));
  const confirmed = new Map();
  for (const entry of Array.isArray(value.confirmedSkus) ? value.confirmedSkus : []) {
    const platformSku = normalizePlatformSku(entry?.platformSku), platformSkc = normalizePlatformSkc(entry?.platformSkc);
    if (!scope.has(canonicalPlatformSkc(platformSkc))) throw new Error('ERP 资料请求的确认身份超出目标 SKC 范围。');
    const previous = confirmed.get(canonicalPlatformSku(platformSku));
    if (previous && canonicalPlatformSkc(previous.platformSkc) !== canonicalPlatformSkc(platformSkc)) throw new Error(`平台 SKU ${platformSku} 的确认身份存在冲突。`);
    confirmed.set(canonicalPlatformSku(platformSku), { platformSku, platformSkc });
  }
  if (platformSkcs.some(skc => ![...confirmed.values()].some(entry => canonicalPlatformSkc(entry.platformSkc) === canonicalPlatformSkc(skc)))) throw new Error('ERP 资料请求的每个 SKC 均须有本机已确认的 SKU 身份。');
  const sourceRequestId = optional(value.sourceRequestId), sourceProductIds = unique(value.sourceProductIds);
  if (!sourceRequestId && !sourceProductIds.length) throw new Error('ERP 资料请求缺少已验证请求或已有商品来源。');
  const missingGroups = unique(value.missingGroups ?? ERP_CATALOG_GROUPS);
  if (!missingGroups.length || missingGroups.some(group => !ERP_CATALOG_GROUPS.includes(group))) throw new Error('ERP 资料补取分组不受支持。');
  const id = required(value.id ?? value.requestId, 'ERP 资料请求 ID');
  const supersedesRequestId = optional(value.supersedesRequestId);
  if (supersedesRequestId === id) throw new Error('ERP 资料请求不能替代自身。');
  return { ...discoveryScope(value, scope, sourceProductIds), kind: ERP_CATALOG_REQUEST_KIND, id, requestId: id, workspaceId: normalizeWorkspaceId(value.workspaceId), ledgerId: optional(value.ledgerId), ledgerPeriod: period(value.ledgerPeriod), platformSkcs, confirmedSkus: [...confirmed.values()], sourceRequestId, sourceProductIds, missingGroups, supersedesRequestId, catalogVersion: ERP_CATALOG_VERSION, idempotencyKey: required(value.idempotencyKey, 'ERP 资料幂等标识'), requestedAt: timestamp(value.requestedAt, 'ERP 资料请求时间') };
}

export function buildErpCatalogRequest(value = {}) {
  return validateErpCatalogRequest({ ...value, kind: ERP_CATALOG_REQUEST_KIND, requestedAt: value.requestedAt ?? new Date().toISOString() });
}

function number(value, label) {
  if (value == null || String(value).trim() === '') return null;
  const result = Number(value); if (!Number.isFinite(result) || result < 0) throw new Error(`${label}必须为非负数字。`); return result;
}

export function normalizeErpCatalogPurchaseEvidence(value) {
  const source = Array.isArray(value) ? value : value?.warehouses;
  const seen = new Set();
  return (Array.isArray(source) ? source : []).map(entry => {
    const warehouseSku = normalizeWarehouseSku(entry?.warehouseSku), canonical = canonicalWarehouseSku(warehouseSku);
    if (seen.has(canonical)) throw new Error(`ERP 资料采购证据的仓库 SKU 重复：${warehouseSku}。`);
    seen.add(canonical);
    const ref = optional(entry?.evidenceRef) ?? evidenceRef(warehouseSku);
    if (ref !== evidenceRef(warehouseSku)) throw new Error('ERP 资料采购证据与仓库 SKU 不一致。');
    const normalizeRecords = (records, excluded) => (Array.isArray(records) ? records : []).map((record, index) => {
      if (optional(record?.warehouseSku) && canonicalWarehouseSku(record.warehouseSku) !== canonical) throw new Error('ERP 资料采购记录与仓库证据不一致。');
      if (record?.amountBasis != null && record.amountBasis !== 'purchase_total') throw new Error('采购金额口径无效。');
      return {
        recordId: required(record?.recordId ?? record?.id, `ERP 资料第 ${index + 1} 条采购记录 ID`), warehouseSku,
      productName: optional(record?.productName ?? record?.name), quantity: number(record?.quantity ?? record?.qty, '采购数量'), unitPrice: number(record?.unitPrice, '采购单价'), totalPrice: originalPurchaseTotal(record?.totalPrice, number(record?.totalPrice, '采购金额')),
      ...(record?.amountBasis === 'purchase_total' ? { amountBasis: 'purchase_total', purchaseUnitPrice: number(record.purchaseUnitPrice, '原采购单价'), serviceUnitPrice: number(record.serviceUnitPrice, '服务单价') } : {}),
      purchaseDate: optional(record?.purchaseDate ?? record?.date), order1688: optional(record?.order1688), purchaseOrderNo: optional(record?.purchaseOrderNo), purchaseOrderId: optional(record?.purchaseOrderId),
      supplierName: optional(record?.supplierName), supplier1688Url: normalizeErpCatalogUrl(record?.supplier1688Url), ...normalizeErpCatalogFields(record, { includeMappings: false }),
      eligible: excluded ? false : record?.eligible !== false, selectedForPreview: false, exclusionReasons: unique(record?.exclusionReasons), warningReasons: unique(record?.warningReasons),
      statusFields: Object.fromEntries(Object.entries(record?.statusFields ?? {}).filter(([key, child]) => ['purchaseStatus', 'paymentStatus', 'payStatus', 'orderStatus', 'order1688Status', 'orderStatus1688', 'purchaseOrderStatus1688', 'purchaseOrderStatus', 'status'].includes(key) && child != null && ['string', 'number', 'boolean'].includes(typeof child))),
      };
    });
    const sourceWarnings = unique(entry?.sourceWarnings);
    return { warehouseSku, canonicalWarehouseSku: canonical, evidenceRef: ref, purchaseRecords: normalizeRecords(entry?.purchaseRecords, false), excludedRecords: normalizeRecords(entry?.excludedRecords, true), sourceWarnings, evidenceComplete: entry?.evidenceComplete === true && !sourceWarnings.length };
  });
}

export function validateErpCatalogInboxEnvelope(value, { request = null, expectedWorkspaceId = null } = {}) {
  if (!value || value.type !== ERP_CATALOG_MESSAGE_TYPE || value.source !== 'erp-assistant-v8' || value.format !== ERP_CATALOG_INBOX_FORMAT || Number(value.formatVersion) !== ERP_CATALOG_VERSION) throw new Error('ERP 资料收件包来源或版本不受支持。');
  const input = value.catalog;
  if (!input || input.format !== ERP_CATALOG_BATCH_FORMAT || Number(input.formatVersion) !== ERP_CATALOG_VERSION) throw new Error('ERP 资料批次版本不受支持。');
  const workspaceId = normalizeWorkspaceId(input.workspaceId), requestId = required(input.requestId, 'ERP 资料请求 ID');
  const ledgerPeriod = period(input.ledgerPeriod), platformSkcs = skcs(input.query?.platformSkcs);
  if (input.query?.unit !== 'platform_skc') throw new Error('ERP 资料查询单位必须为平台 SKC。');
  const trustedRequest = request ? validateErpCatalogRequest(request) : null;
  if (expectedWorkspaceId && workspaceId !== normalizeWorkspaceId(expectedWorkspaceId)) throw new Error('ERP 资料工作区不匹配。');
  if (trustedRequest && (workspaceId !== trustedRequest.workspaceId || requestId !== trustedRequest.id || ledgerPeriod !== trustedRequest.ledgerPeriod || optional(input.ledgerId) !== trustedRequest.ledgerId)) throw new Error('ERP 资料请求、工作区、账本或适用月份不匹配。');
  const scope = new Set(platformSkcs.map(canonicalPlatformSkc));
  if (trustedRequest && platformSkcs.some(skc => !trustedRequest.platformSkcs.some(target => canonicalPlatformSkc(target) === canonicalPlatformSkc(skc)))) throw new Error('ERP 资料返回扩大了已登记的 SKC 范围。');
  if (!Array.isArray(input.rows)) throw new Error('ERP 资料行必须为数组。');
  const discovery = validateDiscovery(input, scope, trustedRequest);
  const rowsByKey = new Map();
  for (const source of input.rows) {
    const platformSku = normalizePlatformSku(source?.platformSku), platformSkc = normalizePlatformSkc(source?.platformSkc), warehouseSku = normalizeWarehouseSku(source?.warehouseSku);
    if (!scope.has(canonicalPlatformSkc(platformSkc))) throw new Error('ERP 资料包含目标 SKC 之外的身份。');
    const fields = normalizeErpCatalogFields(source);
    if (input.platformScopePolicy === 'ledger_platform_pair' && source.archive1688Links?.length) {
      const links = normalizeErpSupplierLinks(source.archive1688Links);
      if (links.length) fields.archive1688Links = links.map(({type,url}) => ({type,url}));
    }
    const sourceWarnings = unique(source?.sourceWarnings);
    const confirmed = trustedRequest?.confirmedSkus.find(item => canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(platformSku));
    if (input.platformScopePolicy === 'ledger_platform_pair' && trustedRequest && (!confirmed || canonicalPlatformSkc(confirmed.platformSkc) !== canonicalPlatformSkc(platformSkc))) throw new Error('ERP 精确资料采集超出已确认的平台 SKU/SKC 范围。');
    if (confirmed && canonicalPlatformSkc(confirmed.platformSkc) !== canonicalPlatformSkc(platformSkc)) sourceWarnings.push('catalog_identity_conflict:confirmed_skc');
    const mappings = normalizeErpCatalogMappings(fields.catalogMappings ?? [{ platformSku, platformSkc, warehouseSku }]);
    if (input.platformScopePolicy === 'ledger_platform_pair' && trustedRequest && mappings.some(mapping => !trustedRequest.confirmedSkus.some(target => canonicalPlatformSku(target.platformSku) === canonicalPlatformSku(mapping.platformSku) && canonicalPlatformSkc(target.platformSkc) === canonicalPlatformSkc(mapping.platformSkc)))) throw new Error('ERP 精确资料档案包含范围外平台映射。');
    if (!mappings.some(mapping => mapping.platformSku && mapping.platformSkc && mapping.warehouseSku && canonicalPlatformSku(mapping.platformSku) === canonicalPlatformSku(platformSku) && canonicalPlatformSkc(mapping.platformSkc) === canonicalPlatformSkc(platformSkc) && canonicalWarehouseSku(mapping.warehouseSku) === canonicalWarehouseSku(warehouseSku))) throw new Error('ERP 资料行缺少准确对应的 SKC—SKU—仓库映射。');
    const row = { platformSku, platformSkc, warehouseSku, canonicalPlatformSku: canonicalPlatformSku(platformSku), canonicalPlatformSkc: canonicalPlatformSkc(platformSkc), canonicalWarehouseSku: canonicalWarehouseSku(warehouseSku), productName: optional(source?.productName ?? source?.name), supplierName: optional(source?.supplierName), supplier1688Url: normalizeErpCatalogUrl(source?.supplier1688Url), evidenceRef: evidenceRef(warehouseSku), ...fields, catalogMappings: mappings, sourceWarnings: unique(sourceWarnings) };
    const key = JSON.stringify(row);
    if (!rowsByKey.has(key)) rowsByKey.set(key, { ...row, sourceRow: rowsByKey.size + 1 });
  }
  const rows = [...rowsByKey.values()], warehouses = new Set(rows.map(row => row.canonicalWarehouseSku));
  const warehouseEvidence = normalizeErpCatalogPurchaseEvidence(input.warehouseEvidence);
  if (warehouseEvidence.some(entry => !warehouses.has(entry.canonicalWarehouseSku))) throw new Error('ERP 资料采购证据超出已确认仓库映射。');
  const coverage = normalizeErpCatalogCoverage(input.coverage);
  const catalog = { format: ERP_CATALOG_BATCH_FORMAT, formatVersion: ERP_CATALOG_VERSION, catalogVersion: ERP_CATALOG_VERSION, batchId: required(input.batchId, 'ERP 资料批次 ID'), workspaceId, ledgerId: optional(input.ledgerId), ledgerPeriod, requestId, generatedAt: timestamp(input.generatedAt, 'ERP 资料采集时间'), query: { unit: 'platform_skc', platformSkcs }, coverage, rows, warehouseEvidence, status: Object.values(coverage).every(group => group.state === 'complete') ? 'completed' : rows.length ? 'partial' : 'retry_required' };
  if (discovery) {
    catalog.discovery = discovery;
    catalog.status = discovery.every(item => item.complete) ? 'completed' : 'partial';
  }
  const deliveryId = required(value.deliveryId, 'ERP 资料投递 ID');
  if (input.platformScopePolicy === 'ledger_platform_pair') catalog.platformScopePolicy = input.platformScopePolicy;
  return { envelope: { type: ERP_CATALOG_MESSAGE_TYPE, source: 'erp-assistant-v8', format: ERP_CATALOG_INBOX_FORMAT, formatVersion: ERP_CATALOG_VERSION, deliveryId, sentAt: timestamp(value.sentAt, 'ERP 资料投递时间'), transport: required(value.transport ?? 'local-http', 'ERP 资料传输方式'), catalog }, catalog, rows, warehouseEvidence, deliveryId, workspaceId, requestId };
}

export function buildErpCatalogInboxEnvelope({ catalog, deliveryId, sentAt = new Date().toISOString(), transport = 'local-http' } = {}, options = {}) {
  return validateErpCatalogInboxEnvelope({ type: ERP_CATALOG_MESSAGE_TYPE, source: 'erp-assistant-v8', format: ERP_CATALOG_INBOX_FORMAT, formatVersion: ERP_CATALOG_VERSION, deliveryId, sentAt, transport, catalog: { ...catalog, format: ERP_CATALOG_BATCH_FORMAT, formatVersion: ERP_CATALOG_VERSION } }, options).envelope;
}

export { normalizeErpCatalogCoverage, normalizeErpUnitConversion } from './erpCatalogFields.js';
