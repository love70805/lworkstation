import { validateErpCatalogRequest, buildErpCatalogInboxEnvelope, normalizeErpCatalogPurchaseEvidence } from './erp-inbox-server-catalog-contract.mjs';
import { normalizeErpCatalogCoverage, normalizeErpUnitConversion } from './erp-inbox-server-catalog-contract.mjs';
import { erpCatalogRequestProgress, originalPurchaseTotal } from './erp-inbox-server-catalog-contract.mjs';
import http from "node:http";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { holdsErpCostRequest } from '../integrations/contracts/erp-cost-attempt.mjs';
import { handleCollectionTaskRequest, recoverCollectionTasks, validateCollectionDelivery, directCatalogDelivery, recordDirectCatalogDelivery, recordCollectionDelivery, collectionCatalogSeed, collectionCostsSettled, normalizeWorkbookLimit } from './erp-collection-tasks.mjs';
import {createInboxStorage, cloneInboxMetadata} from './erp-inbox-storage.mjs';
import {DESKTOP_INBOX_BACKUP_FORMAT,INBOX_RUNTIME_KINDS,INBOX_CLEAR_MAINTENANCE_ACTION,validateDesktopInboxBackup} from '../integrations/contracts/desktop-inbox-backup.mjs';
import { normalizeErpHistoryMappings } from '../integrations/contracts/erp-history-mappings.mjs';

const port = Number(process.env.SHOPEERS_ERP_INBOX_PORT || 8790);
const bindHost = "127.0.0.1";
const spoolPath = process.env.SHOPEERS_ERP_INBOX_FILE || path.join(os.tmpdir(), "shopeers-erp-inbox.json");
const inboxCapability = String(process.env.SHOPEERS_ERP_INBOX_CAPABILITY || "").trim();
const resetCapability = String(process.env.SHOPEERS_INBOX_RESET_CAPABILITY || "").trim();
const maxBytes = 25 * 1024 * 1024;
const requestTtlMs = Math.max(Number(process.env.SHOPEERS_ERP_REQUEST_TTL_MS || 2 * 60 * 60 * 1000), 60_000);
const extensionTtlMs = Math.max(Number(process.env.SHOPEERS_ERP_EXTENSION_TTL_MS || 90_000), 30_000);
const inboxInstanceId = crypto.randomUUID();
const BASELINE = Object.freeze({
  application: "ERP Assistant",
  version: "8.0.0",
  releaseSha256: "199561b86755b93000f3fc0197e8cd4ed5e699072a76d11d48e00c18f8e4a0ed",
});
const ALGORITHM_VERSION = "erp-v8.0-compatible@1";
const LEDGER_SCOPE_EXPECTED = "expected";
const LEDGER_SCOPE_AUXILIARY = "auxiliary";
let spoolWriteChain = Promise.resolve();
let latestTransportError = null;
const spoolStorage = createInboxStorage(spoolPath,{coldAcknowledged:true});
const leaseStorage = createInboxStorage(`${spoolPath}.leases.json`);
const extensionHeartbeats = new Map();
let taskHeartbeats = new Map();
let leaseLoading;
let leaseWriteChain = Promise.resolve();
let workspaceResetRevision = 0;
let resettingBusinessData = false;
let maintenance = null;

async function businessSnapshot() {
  const business=(await spoolStorage.exportRecords()).filter(record=>!INBOX_RUNTIME_KINDS.has(record.kind));
  const leases=await leaseStorage.exportRecords();
  const snapshot={format:DESKTOP_INBOX_BACKUP_FORMAT,formatVersion:1,generatedAt:new Date().toISOString(),records:business,leases,recordCount:business.length,leaseCount:leases.length};
  validateDesktopInboxBackup(snapshot);
  return snapshot;
}
async function maintainBusinessData(payload) {
  if(payload?.action==='validate') {validateDesktopInboxBackup(payload.snapshot);if(!payload.snapshot)throw new Error('缺少桌面收件备份。');return {ok:true};}
  if(payload?.action==='export') {
    if(maintenance)throw Object.assign(new Error('已有数据备份或恢复正在进行。'),{status:409});
    // This request owns the spool queue until both tables are captured. Lease
    // renewals can continue because they only update the separate lease store.
    await leaseWriteChain.catch(()=>{});
    return {ok:true,snapshot:await businessSnapshot()};
  }
  if(payload?.action==='begin'||payload?.action===INBOX_CLEAR_MAINTENANCE_ACTION) {
    if(maintenance)throw Object.assign(new Error('已有数据备份或恢复正在进行。'),{status:409});
    resettingBusinessData=true;workspaceResetRevision++;
    try {
      await leaseWriteChain.catch(()=>{});
      if(payload.action===INBOX_CLEAR_MAINTENANCE_ACTION) {
        maintenance={id:crypto.randomUUID(),expiresAt:Date.now()+15*60*1000};
        return {ok:true,maintenanceId:maintenance.id};
      }
      const snapshot=await businessSnapshot();
      maintenance={id:crypto.randomUUID(),expiresAt:Date.now()+15*60*1000};
      return {ok:true,maintenanceId:maintenance.id,snapshot};
    } catch(e) {resettingBusinessData=false;throw e;}
  }
  if(!maintenance||payload?.maintenanceId!==maintenance.id)throw Object.assign(new Error('收件备份保护已失效，请重新备份后重试。'),{status:409});
  if(payload.action==='hold') {maintenance.expiresAt=Date.now()+15*60*1000;return {ok:true};}
  if(payload.action==='snapshot')return {ok:true,snapshot:await businessSnapshot()};
  if(payload.action==='end') {maintenance=null;resettingBusinessData=false;return {ok:true};}
  if(payload.action==='restore') {
    validateDesktopInboxBackup(payload.snapshot);
    if(!payload.snapshot)throw new Error('缺少桌面收件备份。');
    const records=await readSpool({headersOnly:false});
    const restored=structuredClone(payload.snapshot.records);
    recoverCollectionTasks(restored,crypto.randomUUID());
    await writeSpool([...records.filter(record=>INBOX_RUNTIME_KINDS.has(record.kind)),...restored]);
    await leaseStorage.write([]);taskHeartbeats.clear();leaseLoading=Promise.resolve();
    latestTransportError=null;
    return {ok:true,restoredCount:restored.length};
  }
  throw Object.assign(new Error('无效的收件维护请求。'),{status:400});
}

function loadTaskHeartbeats() {
  return leaseLoading ??= leaseStorage.read().then(records => {
    taskHeartbeats = new Map(records.filter(record => record.kind === 'task-heartbeat').map(record => [record.taskId, record]));
  }).catch(error => { leaseLoading = undefined; throw error; });
}

async function persistTaskHeartbeat(task, revision) {
  const heartbeat = {
    kind: 'task-heartbeat', taskId: task.taskId, instanceId: task.instanceId,
    workspaceId: task.workspaceId, requestId: task.requestId, scopeHash: task.scopeHash,
    status: task.status, leaseExpiresAt: task.leaseExpiresAt, updatedAt: task.updatedAt,
    runnerId: task.runnerId, runnerLeaseExpiresAt: task.runnerLeaseExpiresAt, progress: task.progress ?? null,
  };
  const operation = leaseWriteChain.catch(() => {}).then(async () => {
    const committed = await spoolStorage.read();
    if (resettingBusinessData || revision !== workspaceResetRevision
      || !committed.some(record => record.kind === 'collection-task' && record.taskId === task.taskId && record.runnerId === task.runnerId && record.status === task.status && !record.recoveryRequired)) {
      throw Object.assign(new Error('采集任务已清空，请新建任务。'), { code: 'ERP_TASK_NOT_FOUND', status: 404 });
    }
    const next = new Map(taskHeartbeats);
    next.set(task.taskId, heartbeat);
    // A tiny atomic journal preserves renewed leases across crashes without
    // serializing the historical purchase evidence on every three-second tick.
    await leaseStorage.write([...next.values()]);
    taskHeartbeats = next;
  });
  leaseWriteChain = operation;
  await operation;
}

if (inboxCapability.length < 32) {
  console.error("Lworkstation ERP inbox requires SHOPEERS_ERP_INBOX_CAPABILITY with at least 32 characters.");
  process.exit(1);
}

async function readSpool({ headersOnly }) {
  await loadTaskHeartbeats();
  const snapshot = await spoolStorage.read();
  // Polls and lease renewals replace header fields only. Give each request its
  // own headers while sharing the committed SKU scopes and historical batches.
  const records = headersOnly ? snapshot.map(record => ({ ...record })) : cloneInboxMetadata(snapshot);
  for(const heartbeat of extensionHeartbeats.values()) {
    const index=records.findIndex(record=>record.kind===heartbeat.kind && record.extensionId===heartbeat.extensionId);
    if(index<0)records.push({...heartbeat});else records[index]={...heartbeat};
  }
  for(const heartbeat of taskHeartbeats.values()) {
    const task=records.find(record=>record.kind==='collection-task' && record.taskId===heartbeat.taskId);
    if(!task || task.instanceId!==heartbeat.instanceId || task.workspaceId!==heartbeat.workspaceId || task.requestId!==heartbeat.requestId || task.scopeHash!==heartbeat.scopeHash || task.status!==heartbeat.status || task.runnerId!==heartbeat.runnerId || task.recoveryRequired) continue;
    // A later durable task mutation already contains a newer renewal. Never
    // shorten it using an older journal entry left by the preceding heartbeat.
    if(Date.parse(heartbeat.updatedAt)<Date.parse(task.updatedAt||''))continue;
    task.leaseExpiresAt=heartbeat.leaseExpiresAt;
    task.progress=heartbeat.progress ?? null;
    if (task.runnerId) task.runnerLeaseExpiresAt=heartbeat.runnerLeaseExpiresAt;
    if(Date.parse(task.updatedAt||'')<Date.parse(heartbeat.updatedAt))task.updatedAt=heartbeat.updatedAt;
    for(const request of records) {
      if(request.kind!=='request' || request.workspaceId!==task.workspaceId || !['registered','expired'].includes(request.status))continue;
      if(request.requestId===task.requestId || (request.requestKind==='catalog' && request.sourceRequestId===task.requestId && request.requestId===`${task.requestId}-CATALOG`)) {
        request.leaseExpiresAt=heartbeat.leaseExpiresAt;request.status='registered';
      }
    }
  }
  return records;
}

async function writeSpool(records) {
  await spoolStorage.write(records);
  for(const [id, heartbeat] of taskHeartbeats) {
    const task=records.find(record=>record.kind==='collection-task' && record.taskId===id);
    if(!task || task.status!==heartbeat.status || task.scopeHash!==heartbeat.scopeHash || task.runnerId!==heartbeat.runnerId || task.recoveryRequired)taskHeartbeats.delete(id);
  }
}

function json(res, status, payload) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function authorized(req) {
  const header = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;
  const match = /^Bearer\s+(.+)$/i.exec(String(header || "").trim());
  const suppliedDigest = crypto.createHash("sha256").update(match?.[1] || "").digest();
  const expectedDigest = crypto.createHash("sha256").update(inboxCapability).digest();
  return crypto.timingSafeEqual(suppliedDigest, expectedDigest);
}

function unauthorized(res) {
  return json(res, 401, { error: "UNAUTHORIZED", message: "本机收件服务鉴权失败。" });
}

function authorizedReset(req) {
  if (resetCapability.length < 32) return false;
  const supplied = crypto.createHash("sha256").update(String(req.headers["x-shopeers-reset-capability"] || "")).digest();
  const expected = crypto.createHash("sha256").update(resetCapability).digest();
  return crypto.timingSafeEqual(supplied, expected);
}

async function clearBusinessRecords(records) {
  resettingBusinessData = true;
  workspaceResetRevision++;
  try {
    // Only the active ERP transport heartbeat survives. Retired selection
    // contexts contain old workspace/member scope and must be erased too.
    const retained = records.filter(record => record.kind === 'extension-status');
    const workspaceReset = { resetId: crypto.randomUUID(), clearedAt: new Date().toISOString() };
    retained.push({ kind: 'workspace-reset', ...workspaceReset });
    await spoolStorage.reset(retained);
    const clearLeases = leaseWriteChain.catch(() => {}).then(async () => {
      await leaseStorage.reset([]);
      taskHeartbeats.clear();
    });
    leaseWriteChain = clearLeases;
    await clearLeases;
    latestTransportError = null;
    return { ok: true, clearedCount: records.filter(record => !['extension-status', 'workspace-reset'].includes(record.kind)).length, clearedAt: workspaceReset.clearedAt, workspaceReset };
  } finally {
    resettingBusinessData = false;
  }
}

function workspaceResetState(records) {
  const marker = records.find(record => record.kind === 'workspace-reset');
  return marker ? { resetId: marker.resetId, clearedAt: marker.clearedAt } : null;
}

function readBody(req,limit=maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("ERP 收件请求体过大。"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function canonicalSku(value) {
  return String(value ?? "").normalize("NFKC").trim().toUpperCase();
}

function normalizedExpectedSkus(values, { strict = false } = {}) {
  const result = new Map();
  for (const [index, item] of (Array.isArray(values) ? values : []).entries()) {
    const platformSku = String(typeof item === "string" ? item : item?.platformSku ?? "").trim();
    const platformSkc = String(typeof item === "string" ? "" : item?.platformSkc ?? "").trim();
    if (!platformSku || !platformSkc) {
      if (strict) throw Object.assign(new Error(`ERP 请求第 ${index + 1} 个 expected SKU 缺少平台 SKU 或平台 SKC。`), { status: 400, code: "INVALID_ERP_REQUEST" });
      continue;
    }
    const canonicalPlatformSku = canonicalSku(platformSku);
    const canonicalPlatformSkc = canonicalSku(platformSkc);
    const previous = result.get(canonicalPlatformSku);
    if (previous && previous.canonicalPlatformSkc !== canonicalPlatformSkc) {
      throw Object.assign(new Error(`ERP 请求平台 SKU ${platformSku} 对应多个平台 SKC。`), { status: 400, code: "INVALID_ERP_REQUEST" });
    }
    const store = String(item?.store ?? item?.storeName ?? '').normalize('NFKC').trim();
    result.set(canonicalPlatformSku, { platformSku, platformSkc, canonicalPlatformSku, canonicalPlatformSkc, ...(store ? { store } : {}) });
  }
  return result;
}

function assertExactPlatformScope(rows, request, querySkcs, policy) {
  if (policy !== "ledger_platform_pair") return;
  const expected = normalizedExpectedSkus(request?.expectedSkus);
  const skcs = querySkcSet(querySkcs);
  const historicalWarehouses = new Set((request?.historyMappings || []).filter(row => skcs.has(canonicalSku(row.platformSkc))
    && expected.get(canonicalSku(row.platformSku))?.canonicalPlatformSkc === canonicalSku(row.platformSkc)).map(row => canonicalSku(row.warehouseSku)));
  if (!expected.size) throw invalidInbox("ERP 精确采集缺少已登记的平台 SKU/SKC 范围。");
  const matches = row => expected.get(canonicalSku(row?.platformSku))?.canonicalPlatformSkc === canonicalSku(row?.platformSkc) && skcs.has(canonicalSku(row?.platformSkc));
  for (const row of rows) {
    if (row.catalogMappings != null && !Array.isArray(row.catalogMappings)) throw invalidInbox("ERP 精确采集的档案映射必须为数组。");
    if (!row.platformSku && !row.platformSkc && !(row.catalogMappings || []).length && historicalWarehouses.has(canonicalSku(row.warehouseSku))) continue;
    if (!matches(row) || (row.catalogMappings || []).some(mapping => !matches(mapping))) throw invalidInbox("ERP 精确采集包含范围外平台 SKU/SKC 或档案映射。");
  }
}

function classifyLedgerScopeRow(row, request, queriedSkcs) {
  const platformSku = String(row?.platformSku ?? "").trim();
  const platformSkc = String(row?.platformSkc ?? "").trim();
  const warehouseSku = String(row?.warehouseSku ?? "").trim();
  const expectedBySku = normalizedExpectedSkus(request?.expectedSkus);
  const expected = platformSku ? expectedBySku.get(canonicalSku(platformSku)) : null;
  const canonicalPlatformSkc = canonicalSku(platformSkc);
  const warnings = [];
  let ledgerScopeRole = LEDGER_SCOPE_EXPECTED;

  if (expected) {
    if (!canonicalPlatformSkc || canonicalPlatformSkc !== expected.canonicalPlatformSkc) {
      warnings.push(`mapping_failure:expected_skc_mismatch:${platformSku}`);
    }
  } else if (platformSku && platformSkc && warehouseSku && queriedSkcs.has(canonicalPlatformSkc) && expectedBySku.size > 0) {
    ledgerScopeRole = LEDGER_SCOPE_AUXILIARY;
  } else if (!platformSku) {
    warnings.push("mapping_failure:missing_platform_sku");
  } else if (!platformSkc) {
    warnings.push(`mapping_failure:missing_platform_skc:${platformSku}`);
  } else if (!queriedSkcs.has(canonicalPlatformSkc)) {
    warnings.push(`mapping_failure:outside_query_skc:${platformSku}`);
  } else if (expectedBySku.size === 0) {
    warnings.push("mapping_failure:expected_scope_unavailable");
  }

  return { ledgerScopeRole, warnings, expected };
}

function stripExtensionDecisions(value, depth = 0) {
  if (value == null || depth > 8) return value ?? null;
  if (Array.isArray(value)) return value.map((item) => stripExtensionDecisions(item, depth + 1));
  if (typeof value !== "object") return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    const decisionKey = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (decisionKey.includes("confirm") || decisionKey.includes("manual") || decisionKey.includes("formal")) continue;
    if (["cacherestored", "deliveryterminal", "ledgerscoperole"].includes(decisionKey)) continue;
    if (/(token|authorization|cookie|password|secret)/i.test(key)) continue;
    result[key] = stripExtensionDecisions(child, depth + 1);
  }
  return result;
}

function requestExpired(request, now = Date.now()) {
  if (Date.parse(request?.leaseExpiresAt ?? '') > now) return false;
  const registeredAt = Date.parse(String(request?.registeredAt ?? ""));
  return !Number.isFinite(registeredAt) || now - registeredAt > requestTtlMs;
}

function expireRegisteredRequests(records, now = Date.now()) {
  const expiredAt = new Date(now).toISOString();
  let changed = false;
  for (const record of records) {
    if (record.kind !== "request" || record.status !== "registered" || !requestExpired(record, now)) continue;
    record.status = "expired";
    record.expiredAt = expiredAt;
    changed = true;
  }
  return changed;
}

function extensionIsOnline(record, now = Date.now()) {
  const lastSeenAt = Date.parse(String(record?.lastSeenAt ?? ""));
  return Number.isFinite(lastSeenAt) && now - lastSeenAt <= extensionTtlMs;
}

function sameSet(left, right) {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function costResultInputHash(payload) {
  const input = {
    requestId: String(payload?.requestId ?? "").trim(),
    ledgerId: String(payload?.ledgerId ?? "").trim(),
    workspaceId: String(payload?.workspaceId ?? "").trim(),
    querySkcs: [...querySkcSet(payload?.querySkcs)].sort(),
    rows: stripExtensionDecisions(payload?.rows ?? []),
    sourceMeta: stripExtensionDecisions(payload?.sourceMeta ?? payload?.meta ?? {}),
    warehouseEvidence: stripExtensionDecisions(payload?.warehouseEvidence ?? {}),
    ...(payload?.collectionTask ? { collectionTask: payload.collectionTask } : {}),
  };
  return crypto.createHash("sha256").update(stableJson(input)).digest("hex");
}

function optionalNumber(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function validateOptionalNumber(value, label, { minimum = null, integer = false } = {}) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw invalidInbox(`${label}不是有效数字。`);
  if (minimum != null && number < minimum) throw invalidInbox(`${label}不能小于 ${minimum}。`);
  if (integer && !Number.isInteger(number)) throw invalidInbox(`${label}必须是整数。`);
  return number;
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((value) => String(value ?? "").trim()).filter(Boolean))];
}

function evidenceRefFor(warehouseSku) {
  return `warehouse:${canonicalSku(warehouseSku)}`;
}

function catalogText(value) {
  if (!["string", "number"].includes(typeof value) || typeof value === "number" && !Number.isFinite(value)) return "";
  return String(value).normalize("NFKC").trim();
}

function catalogImageUrl(value) {
  try {
    const url = new URL(catalogText(value));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    if ([...url.searchParams.keys()].some((key) => /(token|authorization|cookie|password|secret|capability|endpoint|base.?url)/i.test(key))) return "";
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

function sanitizeCatalogMappings(values) {
  const mappings = new Map();
  for (const item of (Array.isArray(values) ? values : [])) {
    const platformSku = catalogText(item?.platformSku);
    const platformSkc = catalogText(item?.platformSkc);
    if (!platformSku || !platformSkc) continue;
    const mapping = {
      platformSku, platformSkc,
      warehouseSku: catalogText(item?.warehouseSku),
      ...(Object.hasOwn(item, "unitConversion") ? { unitConversion: normalizeErpUnitConversion(item.unitConversion) } : {}),
      productName: catalogText(item?.productName),
      imageUrl: catalogImageUrl(item?.imageUrl),
      attribute: catalogText(item?.attribute),
      storeName: catalogText(item?.storeName),
      ...(Object.hasOwn(item ?? {}, "storeId") ? { storeId: catalogText(item.storeId) } : {}),
      articleNumber: catalogText(item?.articleNumber),
      platform: catalogText(item?.platform),
    };
    mappings.set(JSON.stringify(mapping), mapping);
  }
  return [...mappings.values()];
}

function sanitizeSupplierLinks(values) {
  const links = new Map();
  for (const item of (Array.isArray(values) ? values : [])) {
    const safeUrl = catalogImageUrl(item?.url);
    if (!safeUrl) continue;
    const parsed = new URL(safeUrl);
    let url;
    if (item?.type === "product" && parsed.hostname === "detail.1688.com" && /^\/offer\/\d{7,20}\.html$/i.test(parsed.pathname)) {
      url = `https://detail.1688.com${parsed.pathname}`;
    } else if (item?.type === "store" && parsed.hostname.endsWith(".1688.com") && !["detail.1688.com", "www.1688.com"].includes(parsed.hostname)) {
      url = parsed.href;
    }
    if (!url) continue;
    const name = catalogText(item?.supplierName);
    const link = { type: item.type, url, ...(name ? { supplierName: name } : {}) };
    links.set(JSON.stringify(link), link);
  }
  return [...links.values()];
}

function sanitizeCatalogFields(source, { includeMappings = false } = {}) {
  return {
    ...(source && Object.hasOwn(source, "unitConversion") ? { unitConversion: normalizeErpUnitConversion(source.unitConversion) } : {}),
    ...(Array.isArray(source?.supplierNames) ? { supplierNames: uniqueStrings(source.supplierNames) } : {}),
    ...(source?.imageUrl !== undefined ? { imageUrl: catalogImageUrl(source.imageUrl) } : {}),
    ...(source?.attribute !== undefined ? { attribute: catalogText(source.attribute) } : {}),
    ...(typeof source?.catalogMappingsComplete === 'boolean' ? { catalogMappingsComplete: source.catalogMappingsComplete } : {}),
    ...(includeMappings && Array.isArray(source?.catalogMappings) ? { catalogMappings: sanitizeCatalogMappings(source.catalogMappings) } : {}),
    ...(Array.isArray(source?.supplier1688Links) ? { supplier1688Links: sanitizeSupplierLinks(source.supplier1688Links) } : {}),
    ...(source && Object.hasOwn(source, "purchaseCatalog") ? { purchaseCatalog: sanitizePurchaseCatalog(source.purchaseCatalog) } : {}),
  };
}

function sanitizePurchaseCatalog(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries([
    "picturesLinking", "pictureLink1688", "purchaseSpecificationAndModel1688", "model1688",
    "specificationAndModel", "productColor", "purchaseProportion1688", "purchaseOrderDetailId",
    "purchaseOrderId", "purchaseOrderNo", "lineNumber", "supplierId", "barcodeSkuid", "barcodeSkcid",
  ].map((key) => [key, (["picturesLinking", "pictureLink1688"].includes(key) ? catalogImageUrl(value[key]) : catalogText(value[key])) || null]));
}

function sanitizePurchaseRecord(record, warehouseSku, index, excluded = false) {
  const quantity = optionalNumber(record?.quantity ?? record?.qty ?? record?.purchaseQuantity);
  const unitPrice = optionalNumber(record?.unitPrice ?? record?.purchaseUnitPrice);
  const totalPrice = optionalNumber(record?.totalPrice ?? record?.price);
  if (record?.amountBasis != null && record.amountBasis !== 'purchase_total') throw Object.assign(new Error('采购金额口径无效。'), { status: 400, code: 'INVALID_ERP_EVIDENCE' });
  const purchaseTotal = record?.amountBasis === 'purchase_total';
  return {
    recordId: String(record?.recordId ?? record?.id ?? `${evidenceRefFor(warehouseSku)}:${excluded ? "excluded" : "record"}:${index + 1}`).trim(),
    warehouseSku,
    productName: String(record?.productName ?? record?.name ?? "").trim(),
    ...sanitizeCatalogFields(record),
    quantity,
    unitPrice,
    totalPrice: purchaseTotal ? originalPurchaseTotal(record.totalPrice ?? record.price, totalPrice) : totalPrice ?? (quantity != null && unitPrice != null ? Number((quantity * unitPrice).toFixed(4)) : null),
    ...(purchaseTotal ? { amountBasis: 'purchase_total', purchaseUnitPrice: optionalNumber(record.purchaseUnitPrice), serviceUnitPrice: optionalNumber(record.serviceUnitPrice) } : {}),
    purchaseDate: String(record?.purchaseDate ?? record?.date ?? "").trim(),
    order1688: String(record?.order1688 ?? "").trim(),
    purchaseOrderNo: String(record?.purchaseOrderNo ?? "").trim(),
    purchaseOrderId: String(record?.purchaseOrderId ?? "").trim(),
    supplierName: String(record?.supplierName ?? "").trim(),
    supplier1688Url: String(record?.supplier1688Url ?? record?.supplierOfferUrl ?? record?.sourceUrl ?? "").trim(),
    eligible: excluded ? false : record?.eligible !== false,
    selectedForPreview: excluded ? false : Boolean(record?.selectedForPreview),
    exclusionReasons: uniqueStrings(record?.exclusionReasons),
    warningReasons: uniqueStrings(record?.warningReasons ?? record?.anomalyReasons),
    statusFields: Object.fromEntries(Object.entries({
      ...(record?.statusFields && typeof record.statusFields === "object" && !Array.isArray(record.statusFields) ? record.statusFields : {}),
      purchaseStatus: record?.purchaseStatus ?? record?.statusFields?.purchaseStatus,
      paymentStatus: record?.paymentStatus ?? record?.payStatus ?? record?.statusFields?.paymentStatus,
      orderStatus: record?.orderStatus ?? record?.statusFields?.orderStatus,
      order1688Status: record?.order1688Status ?? record?.orderStatus1688 ?? record?.statusFields?.order1688Status,
      purchaseOrderStatus1688: record?.purchaseOrderStatus1688 ?? record?.statusFields?.purchaseOrderStatus1688,
      orderStatus1688: record?.orderStatus1688 ?? record?.statusFields?.orderStatus1688,
      purchaseOrderStatus: record?.purchaseOrderStatus ?? record?.statusFields?.purchaseOrderStatus,
      status: record?.status ?? record?.statusFields?.status,
    }).filter(([, value]) => value != null && ["string", "number", "boolean"].includes(typeof value))),
  };
}

function sanitizeWarehouseEvidence(value, warehouseSkus = [], rowWarningsBySku = new Map(), { strictSourceWarnings = true } = {}) {
  const source = Array.isArray(value) ? value : (Array.isArray(value?.warehouses) ? value.warehouses : []);
  const evidenceRefs = new Set();
  const evidenceSkus = new Set();
  source.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw Object.assign(new Error(`ERP 成本批次第 ${index + 1} 份仓库证据无效。`), { status: 400, code: "INVALID_ERP_EVIDENCE" });
    }
    sourceWarningsContract(entry, {
      strict: strictSourceWarnings,
      label: `ERP 成本批次第 ${index + 1} 份仓库证据来源警告`,
    });
    const warehouseSku = String(entry.warehouseSku ?? "").trim();
    const canonicalWarehouseSku = canonicalSku(warehouseSku);
    const expectedEvidenceRef = evidenceRefFor(warehouseSku);
    const evidenceRef = String(entry.evidenceRef ?? expectedEvidenceRef).trim();
    if (!canonicalWarehouseSku || evidenceRef !== expectedEvidenceRef) {
      throw Object.assign(new Error(`ERP 成本批次第 ${index + 1} 份仓库证据引用与仓库 SKU 不一致。`), { status: 400, code: "INVALID_ERP_EVIDENCE" });
    }
    if (evidenceRefs.has(evidenceRef) || evidenceSkus.has(canonicalWarehouseSku)) {
      throw Object.assign(new Error(`ERP 成本批次仓库证据重复：${warehouseSku}。`), { status: 400, code: "INVALID_ERP_EVIDENCE" });
    }
    evidenceRefs.add(evidenceRef);
    evidenceSkus.add(canonicalWarehouseSku);
  });
  const excluded = [
    ...(Array.isArray(value?.excludedOrders) ? value.excludedOrders : []),
    ...(Array.isArray(value?.excludedDetails) ? value.excludedDetails : []),
  ];
  const globalWarnings = [
    ...(Array.isArray(value?.detailFailures) ? value.detailFailures : []).map((item) => `detail_failure:${item?.purchaseOrderId ?? item?.message ?? "unknown"}`),
    ...(Array.isArray(value?.mappingFailures) ? value.mappingFailures : [])
      .filter((item) => !item?.warehouseSku && !item?.platformSku)
      .map((item) => `mapping_failure:${item?.message ?? "unknown"}`),
  ];
  const bySku = new Map(source.map((entry) => [canonicalSku(entry?.warehouseSku), entry]));
  return [...new Set(warehouseSkus.map(canonicalSku).filter(Boolean))].map((canonicalWarehouseSku) => {
    const entry = bySku.get(canonicalWarehouseSku);
    const warehouseSku = String(entry?.warehouseSku ?? warehouseSkus.find((sku) => canonicalSku(sku) === canonicalWarehouseSku) ?? "").trim();
    const scopedExcluded = excluded.filter((record) => canonicalSku(record?.warehouseSku) === canonicalWarehouseSku);
    const scopedMappingWarnings = (Array.isArray(value?.mappingFailures) ? value.mappingFailures : [])
      .filter((item) => canonicalSku(item?.warehouseSku) === canonicalWarehouseSku)
      .map((item) => `mapping_failure:${item?.warehouseSku ?? item?.message ?? "unknown"}`);
    const entryWarnings = sourceWarningsContract(entry, {
      strict: strictSourceWarnings,
      label: `仓库 SKU ${warehouseSku} 证据来源警告`,
    }).warnings;
    const sourceWarnings = [...entryWarnings, ...uniqueStrings(rowWarningsBySku.get(canonicalWarehouseSku)), ...scopedMappingWarnings, ...globalWarnings];
    return {
      evidenceRef: evidenceRefFor(warehouseSku),
      warehouseSku,
      purchaseRecords: (Array.isArray(entry?.purchaseRecords) ? entry.purchaseRecords : [])
        .map((record, index) => sanitizePurchaseRecord(record, warehouseSku, index)),
      excludedRecords: [
        ...(Array.isArray(entry?.excludedRecords) ? entry.excludedRecords : []),
        ...scopedExcluded,
      ].map((record, index) => sanitizePurchaseRecord(record, warehouseSku, index, true)),
      sourceWarnings,
      evidenceComplete: Boolean(entry)
        && entry?.evidenceComplete === true
        && sourceWarnings.length === 0
        && scopedMappingWarnings.length === 0
        && globalWarnings.length === 0,
    };
  });
}

function sourceWarningsContract(record, { strict = true, label = "ERP 来源警告" } = {}) {
  const hasField = Boolean(record && typeof record === "object" && !Array.isArray(record)
    && Object.prototype.hasOwnProperty.call(record, "sourceWarnings"));
  if (!hasField) return { hasField: false, warnings: [] };
  const invalid = !Array.isArray(record.sourceWarnings)
    || record.sourceWarnings.some((warning) => typeof warning !== "string");
  if (invalid && strict) {
    throw Object.assign(new Error(`${label} sourceWarnings 必须是字符串数组。`), {
      status: 400,
      code: "INVALID_ERP_EVIDENCE",
    });
  }
  return {
    hasField: true,
    warnings: invalid ? ["invalid_source_warnings_contract"] : uniqueStrings(record.sourceWarnings),
  };
}

function sanitizeSourceMeta(meta, warehouseEvidence, {
  strictSourceWarnings = true,
  expectedRows = null,
  expectedSkus = null,
} = {}) {
  const numericFields = ["orderCount", "validOrderCount", "skippedOrderCount", "detailCount", "skippedCancelledOrderCount", "skippedCurrentMonth", "skippedInvalid", "warehouseSkuCount", "platformSkuCount", "costWarningCount", "durationMs", "detailFailureCount", "mappingFailureCount", "targetMappingFailureCount", "ignoredDetailCount", "evidenceRecordCount", "excludedEvidenceCount", "orderPageCount", "reportedOrderCount", "pageSize", "firstPageRowCount", "scopeRetrySkcCount",
    "skuLookupCount", "recoveredMappingCount", "additionalWarehouseHistoryCount", "requestCount", "requestRetryCount", "requestErrorCount", "rateLimitCount", "peakRequestConcurrency", "requestDurationMs",
    "bulkSourceRows", "bulkExportCount", "bulkMappingRequests", "bulkBoundaryOrders", "bulkFallbackCount"];
  const topLevelWarnings = sourceWarningsContract(meta, { strict: strictSourceWarnings });
  const evidenceByRef = new Map(warehouseEvidence.map((entry) => [entry.evidenceRef, entry]));
  const expectedScope = normalizedExpectedSkus(expectedSkus);
  const matchedExpectedSkus = new Set((Array.isArray(expectedRows) ? expectedRows : [])
    .map((row) => canonicalSku(row?.platformSku)).filter(Boolean));
  const scopedEvidenceComplete = Array.isArray(expectedRows)
    ? expectedRows.length > 0
      && expectedScope.size > 0
      && [...expectedScope.keys()].every((sku) => matchedExpectedSkus.has(sku))
      && expectedRows.every((row) => row.ledgerScopeRole === LEDGER_SCOPE_EXPECTED
        && uniqueStrings(row.sourceWarnings).length === 0
        && evidenceByRef.get(row.evidenceRef)?.evidenceComplete === true)
    : warehouseEvidence.length > 0 && warehouseEvidence.every((entry) => entry.evidenceComplete);
  const result = {
    evidenceVersion: 1,
    evidenceComplete: scopedEvidenceComplete
      && topLevelWarnings.warnings.length === 0,
  };
  for (const field of numericFields) {
    const value = optionalNumber(meta?.[field]);
    if (value != null && value >= 0) result[field] = value;
  }
  for (const field of ["sourceFormat", "sourceName", "excludedMonth", "extensionVersion", "platformScopePolicy", "queryCapturedAt", "registeredBefore", "requestRegisteredAt", "purchaseHistoryScope", "historyQueryRange", "historyTargetSku"]) {
    const value = String(meta?.[field] ?? "").trim();
    if (value) result[field] = value;
  }
  if (typeof meta?.scopeDirectoryComplete === 'boolean') result.scopeDirectoryComplete = meta.scopeDirectoryComplete;
  if (['bulk_export', 'legacy'].includes(meta?.collectionMethod)) result.collectionMethod = meta.collectionMethod;
  if (meta?.collectionMethod === 'bulk_export') {
    if (!/^[a-f0-9]{64}$/.test(meta.bulkSourceSha256 ?? '') || !Number.isSafeInteger(meta.bulkSourceRows) || meta.bulkSourceRows < 0) {
      throw Object.assign(new Error('ERP 批量采购证据缺少有效来源校验。'), { status: 400, code: 'INVALID_ERP_EVIDENCE' });
    }
    result.bulkSourceSha256 = meta.bulkSourceSha256;
  }
  if (/^[a-z_]{1,80}$/.test(meta?.bulkFallbackReason ?? '')) result.bulkFallbackReason = meta.bulkFallbackReason;
  if (result.bulkFallbackReason === 'workbook_too_large') {
    const measurement = normalizeWorkbookLimit(meta.workbookLimit);
    if (measurement) result.workbookLimit = measurement;
  }
  for (const field of ["detailFailures", "mappingFailures", "scopeDirectoryFailures", "exclusionStats", "failureStats"]) {
    if (Array.isArray(meta?.[field])) result[field] = meta[field].map((item) => {
      if (typeof item === "string") return item.slice(0, 500);
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      return Object.fromEntries(Object.entries(item)
        .filter(([key]) => !/(token|cookie|authorization|filter)/i.test(key))
        .filter(([, value]) => value == null || ["string", "number", "boolean"].includes(typeof value))
        .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 500) : value]));
    }).filter(Boolean);
  }
  if ((result.detailFailures?.length ?? 0) > 0 || (result.mappingFailures?.length ?? 0) > 0) {
    result.evidenceComplete = false;
  }
  if (topLevelWarnings.hasField) result.sourceWarnings = topLevelWarnings.warnings;
  return result;
}

function sanitizeDirectBatch(batch, {
  sourceFormatVersion = Number(batch?.formatVersion) === 1 ? 1 : 2,
  strictSourceWarnings = Number(batch?.formatVersion) !== 1,
  request = null,
} = {}) {
  const strippedBatch = stripExtensionDecisions(batch);
  const querySkcs = Array.isArray(strippedBatch?.query?.platformSkcs) ? strippedBatch.query.platformSkcs : [];
  const queriedSkcs = querySkcSet(querySkcs);
  const suppliedRows = Array.isArray(strippedBatch?.rows) ? strippedBatch.rows : [];
  const suppliedWarehouseSkus = new Set(suppliedRows.map((row) => canonicalSku(row?.warehouseSku)).filter(Boolean));
  const inputRows = [
    ...suppliedRows,
    ...evidenceWarehouseSkus(strippedBatch?.warehouseEvidence)
      .filter((warehouseSku) => !suppliedWarehouseSkus.has(canonicalSku(warehouseSku)))
      .map((warehouseSku) => ({
        warehouseSku,
        platformSku: "",
        previewUnitCost: null,
        sourceWarnings: ["evidence_only_warehouse_sku"],
      })),
  ];
  assertExactPlatformScope(inputRows, request, querySkcs, strippedBatch.sourceMeta?.platformScopePolicy);
  const rows = inputRows.map((row, index) => {
    const warehouseSku = String(row?.warehouseSku ?? "").trim();
    const scope = classifyLedgerScopeRow(row, request, queriedSkcs);
    return {
      platformSku: String(row?.platformSku ?? "").trim(),
      platformSkc: String(row?.platformSkc ?? "").trim() || null,
      warehouseSku,
      evidenceRef: evidenceRefFor(warehouseSku),
      orderNumber: String(row?.orderNumber ?? "").trim(),
      orderType: String(row?.orderType ?? row?.sourceType ?? "").trim(),
      productName: String(row?.productName ?? row?.name ?? "").trim(),
      ...sanitizeCatalogFields(row, { includeMappings: true }),
      calculationCount: optionalNumber(row?.calculationCount ?? row?.calcTimes),
      dateRange: String(row?.dateRange ?? "").trim(),
      totalQuantity: optionalNumber(row?.totalQuantity ?? row?.totalQty),
      totalPrice: optionalNumber(row?.totalPrice),
      supplierName: String(row?.supplierName ?? "").trim(),
      supplier1688Url: String(row?.supplier1688Url ?? row?.supplierOfferUrl ?? row?.sourceUrl ?? "").trim(),
      selectedRecordIds: uniqueStrings(row?.selectedRecordIds),
      previewUnitCost: optionalNumber(row?.previewUnitCost ?? row?.unitCost),
      unitCost: optionalNumber(row?.previewUnitCost ?? row?.unitCost),
      currency: "CNY",
      costRole: "preview",
      ledgerScopeRole: scope.ledgerScopeRole,
      mappingFallback: Boolean(row?.mappingFallback),
      sourceWarnings: [
        ...sourceWarningsContract(row, {
          strict: strictSourceWarnings,
          label: `ERP 成本批次第 ${index + 1} 行来源警告`,
        }).warnings,
        ...scope.warnings,
      ],
      sourceRow: Number(row?.sourceRow) || index + 1,
    };
  });
  const warehouseEvidence = sanitizeWarehouseEvidence(
    strippedBatch?.warehouseEvidence,
    rows.map((row) => row.warehouseSku),
    new Map(),
    { strictSourceWarnings },
  );
  const expectedRows = rows.filter((row) => row.ledgerScopeRole === LEDGER_SCOPE_EXPECTED);
  const sourceMeta = sanitizeSourceMeta(strippedBatch?.sourceMeta, warehouseEvidence, {
    strictSourceWarnings,
    expectedRows,
    expectedSkus: request?.expectedSkus ?? [],
  });
  if (sourceFormatVersion === 1) sourceMeta.evidenceComplete = false;
  const expectedBySku = normalizedExpectedSkus(request?.expectedSkus);
  const matchedExpectedSkus = new Set(expectedRows.map((row) => canonicalSku(row.platformSku)).filter(Boolean));
  const missingExpectedWarnings = [...expectedBySku.values()]
    .filter((item) => !matchedExpectedSkus.has(item.canonicalPlatformSku))
    .map((item) => `mapping_failure:missing_expected_platform_sku:${item.platformSku}`);
  if (missingExpectedWarnings.length > 0) {
    if (sourceMeta.platformScopePolicy === 'ledger_platform_pair') {
      const failures = sourceMeta.mappingFailures || [];
      sourceMeta.mappingFailures = [...failures, ...[...expectedBySku.values()].filter(item => !matchedExpectedSkus.has(item.canonicalPlatformSku) && !failures.some(failure => canonicalSku(failure.platformSku) === item.canonicalPlatformSku)).map(item => ({ platformSku: item.platformSku, platformSkc: item.platformSkc, message: '目标平台 SKU/SKC 映射未确认' }))];
    } else sourceMeta.sourceWarnings = uniqueStrings([...(sourceMeta.sourceWarnings ?? []), ...missingExpectedWarnings]);
    sourceMeta.evidenceComplete = false;
  }
  return {
    ...strippedBatch,
    formatVersion: Number(strippedBatch?.formatVersion) === 1 ? 1 : 2,
    sourceFormatVersion,
    currency: "CNY",
    summary: {
      outputRowCount: rows.length,
      warehouseSkuCount: new Set(rows.map((row) => canonicalSku(row.warehouseSku)).filter(Boolean)).size,
      mappingFallbackCount: rows.filter((row) => row.mappingFallback).length,
      querySkcCount: querySkcSet(querySkcs).size,
    },
    ...(request?.historyMappings?.length ? { historyMappings: request.historyMappings.filter(row => querySkcSet(querySkcs).has(canonicalSku(row.platformSkc))) } : {}),
    sourceMeta,
    warehouseEvidence,
    rows,
  };
}

function batchEvidenceStatus(record) {
  const envelope = record?.envelope ?? {};
  const batch = envelope.batch ?? {};
  const sourceFormatVersion = Number(envelope.sourceFormatVersion ?? batch.sourceFormatVersion ?? envelope.formatVersion ?? batch.formatVersion) === 1 ? 1 : 2;
  if (sourceFormatVersion === 1) return "legacy_partial";
  if (batch.sourceMeta?.evidenceComplete === false
    || (Array.isArray(batch.sourceMeta?.sourceWarnings) && batch.sourceMeta.sourceWarnings.length > 0)) return "legacy_partial";
  if (batch.evidenceStatus === "complete" || batch.evidenceStatus === "legacy_partial") return batch.evidenceStatus;
  const evidence = Array.isArray(batch.warehouseEvidence) ? batch.warehouseEvidence : [];
  return evidence.length > 0 && evidence.every((entry) => entry?.evidenceComplete === true) ? "complete" : "legacy_partial";
}

function publicRequest(record) {
  if (!record) return null;
  return Object.fromEntries(["requestId", "workspaceId", "ledgerId", "status", "requestedAt", "registeredAt", "usedAt", "expiredAt"]
    .map((key) => [key, record[key]])
    .filter(([, value]) => value != null));
}

function publicBatch(record) {
  if (!record) return null;
  const envelope = record.envelope ?? {};
  if(envelope.__inboxArchive)return {...publicRequest(record),deliveryId:record.deliveryId,batchId:record.batchId,receivedAt:record.receivedAt,acknowledgedAt:record.acknowledgedAt??null,...envelope.__inboxArchive};
  const batch = envelope.batch ?? {};
  const sourceFormatVersion = Number(envelope.sourceFormatVersion ?? batch.sourceFormatVersion ?? envelope.formatVersion ?? batch.formatVersion) === 1 ? 1 : 2;
  return {
    deliveryId: record.deliveryId,
    batchId: record.batchId,
    requestId: record.requestId,
    workspaceId: record.workspaceId,
    ledgerId: record.ledgerId,
    status: record.status,
    receivedAt: record.receivedAt,
    acknowledgedAt: record.acknowledgedAt ?? null,
    sourceFormatVersion,
    batchFormatVersion: Number(batch.formatVersion) || null,
    evidenceStatus: batchEvidenceStatus(record),
    warehouseEvidenceCount: Array.isArray(batch.warehouseEvidence) ? batch.warehouseEvidence.length : 0,
    rowCount: Array.isArray(batch.rows) ? batch.rows.length : 0,
  };
}

function runtimeStatus(records) {
  const requests = records.filter((item) => item.kind === "request")
    .toSorted((left, right) => String(right.registeredAt ?? "").localeCompare(String(left.registeredAt ?? "")));
  const batches = records.filter((item) => item.kind === "batch" || item.envelope?.type === "shopeers.erp.cost.batch")
    .toSorted((left, right) => String(right.receivedAt ?? "").localeCompare(String(left.receivedAt ?? "")));
  return {
    ok: true,
    application: "shopeers-erp-inbox",
    apiVersion: 2,
    inboxFormatVersions: [1, 2],
    batchFormatVersions: [1, 2],
    activeRequestCount: requests.filter((item) => item.status === "registered").length,
    pendingBatchCount: batches.filter((item) => item.status === "pending").length,
    latestRequest: publicRequest(requests[0]),
    latestBatch: publicBatch(batches[0]),
    latestTransportError,
    latestExtension: records.find(item => item.kind === 'extension-status' && item.extensionId === 'erp-assistant' && item.inboxInstanceId === inboxInstanceId) ?? null,
  };
}

function normalizeSkc(value) {
  return canonicalSku(value);
}

function evidenceWarehouseSkus(value) {
  const source = value && typeof value === "object" ? value : {};
  const candidates = [
    ...(Array.isArray(value) ? value : []),
    ...(Array.isArray(source.warehouses) ? source.warehouses : []),
    ...(Array.isArray(source.excludedOrders) ? source.excludedOrders : []),
    ...(Array.isArray(source.excludedDetails) ? source.excludedDetails : []),
    ...(Array.isArray(source.mappingFailures) ? source.mappingFailures : []),
  ];
  return [...new Map(candidates
    .map((item) => [canonicalSku(item?.warehouseSku), String(item?.warehouseSku ?? "").trim()])
    .filter(([canonicalWarehouseSku]) => canonicalWarehouseSku)).values()];
}

function invalidInbox(message) {
  return Object.assign(new Error(message), { status: 400, code: "INVALID_INBOX_MESSAGE" });
}

function assertSupportedBaseline(value, label) {
  if (value?.application !== BASELINE.application
    || value?.version !== BASELINE.version
    || String(value?.releaseSha256 ?? "").toLowerCase() !== BASELINE.releaseSha256) {
    throw invalidInbox(`${label}未声明受支持的 ERP Assistant v8.0.0 权威基线。`);
  }
}

function assertTimestamp(value, label) {
  const text = String(value ?? "").trim();
  if (!text || !Number.isFinite(Date.parse(text))) throw invalidInbox(`${label}不是有效时间。`);
}

function validateDirectInboxContract(payload, { innerFormatVersion }) {
  if (payload?.type !== "shopeers.erp.cost.batch"
    || payload?.source !== "erp-assistant-v8"
    || payload?.format !== "shopeers-erp-cost-inbox") {
    throw invalidInbox("ERP 收件包来源或格式不受支持。");
  }
  assertTimestamp(payload.sentAt, "ERP 收件时间");
  assertSupportedBaseline(payload.baseline, "ERP 收件包");
  const batch = payload?.batch;
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) throw invalidInbox("ERP 收件包缺少成本批次。");
  if (batch.format !== "shopeers-erp-cost-batch") throw invalidInbox("ERP 成本批次格式不受支持。");
  if (batch.complete !== true || batch.status !== "completed") throw invalidInbox("ERP 成本批次尚未完整完成。");
  if (String(batch.currency ?? "").trim().toUpperCase() !== "CNY") throw invalidInbox("ERP 成本批次币种必须为 CNY。");
  assertSupportedBaseline(batch.baseline, "ERP 成本批次");
  if (batch.algorithmVersion !== ALGORITHM_VERSION) throw invalidInbox("ERP 成本批次算法版本不受支持。");
  for (const [value, label] of [
    [batch.batchId, "ERP 成本批次 ID"],
    [batch.workspaceId, "ERP 成本批次工作区"],
    [batch.ledgerId, "ERP 成本批次账本 ID"],
    [batch.requestId, "ERP 成本请求 ID"],
  ]) {
    if (!String(value ?? "").trim()) throw invalidInbox(`${label}不能为空。`);
  }
  assertTimestamp(batch.generatedAt, "ERP 成本批次生成时间");
  const querySkcs = validateQuerySkcs(batch.query?.platformSkcs);
  if (batch.query?.unit !== "platform_skc" || querySkcs.size === 0) {
    throw invalidInbox("ERP 成本批次缺少完整的平台 SKC 查询范围。");
  }
  if (!Array.isArray(batch.rows) || batch.rows.length === 0) throw invalidInbox("ERP 成本批次没有可导入的成本行。");
  const warehouseSkus = new Set();
  for (const [index, row] of batch.rows.entries()) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw invalidInbox(`ERP 成本批次第 ${index + 1} 行格式无效。`);
    }
    const warehouseSku = String(row?.warehouseSku ?? "").trim();
    if (!warehouseSku) throw invalidInbox(`ERP 成本批次第 ${index + 1} 行缺少仓库 SKU。`);
    warehouseSkus.add(canonicalSku(warehouseSku));
    const rowCurrency = String(row.currency ?? "CNY").trim().toUpperCase();
    if (rowCurrency !== "CNY") throw invalidInbox(`ERP 成本批次第 ${index + 1} 行币种必须为 CNY。`);
    const hasPreviewUnitCost = Object.prototype.hasOwnProperty.call(row, "previewUnitCost");
    const previewUnitCost = validateOptionalNumber(
      hasPreviewUnitCost ? row.previewUnitCost : row.unitCost,
      `ERP 成本批次第 ${index + 1} 行预览单件成本`,
      { minimum: 0 },
    );
    const compatibilityUnitCost = validateOptionalNumber(
      row.unitCost,
      `ERP 成本批次第 ${index + 1} 行兼容预览成本`,
      { minimum: 0 },
    );
    if (hasPreviewUnitCost && previewUnitCost != null && compatibilityUnitCost != null
      && previewUnitCost !== compatibilityUnitCost) {
      throw invalidInbox(`ERP 成本批次第 ${index + 1} 行预览成本字段不一致。`);
    }
    validateOptionalNumber(row.calculationCount ?? row.calcTimes, `ERP 成本批次第 ${index + 1} 行核算次数`, { minimum: 0, integer: true });
    validateOptionalNumber(row.totalQuantity ?? row.totalQty, `ERP 成本批次第 ${index + 1} 行总采购量`, { minimum: 0 });
    validateOptionalNumber(row.totalPrice, `ERP 成本批次第 ${index + 1} 行总采购价`, { minimum: 0 });
    if (innerFormatVersion === 2 && String(row?.evidenceRef ?? "").trim() !== evidenceRefFor(warehouseSku)) {
      throw invalidInbox(`ERP 成本批次第 ${index + 1} 行证据引用与仓库 SKU 不一致。`);
    }
  }
  const summary = batch.summary ?? {};
  if (Number(summary.outputRowCount) !== batch.rows.length
    || Number(summary.warehouseSkuCount) !== warehouseSkus.size
    || Number(summary.mappingFallbackCount) !== batch.rows.filter((row) => Boolean(row?.mappingFallback)).length
    || Number(summary.querySkcCount) !== querySkcs.size) {
    throw invalidInbox("ERP 成本批次汇总校验失败。");
  }
  if (innerFormatVersion === 2) {
    const evidence = Array.isArray(batch.warehouseEvidence)
      ? batch.warehouseEvidence
      : (Array.isArray(batch.warehouseEvidence?.warehouses) ? batch.warehouseEvidence.warehouses : []);
    const evidenceBySku = new Map();
    const evidenceRefs = new Set();
    for (const [index, entry] of evidence.entries()) {
      const warehouseSku = String(entry?.warehouseSku ?? "").trim();
      const canonicalWarehouseSku = canonicalSku(warehouseSku);
      const expectedEvidenceRef = evidenceRefFor(warehouseSku);
      const evidenceRef = String(entry?.evidenceRef ?? expectedEvidenceRef).trim();
      if (!canonicalWarehouseSku || evidenceRef !== expectedEvidenceRef) {
        throw invalidInbox(`ERP 成本批次第 ${index + 1} 份仓库证据引用与仓库 SKU 不一致。`);
      }
      if (evidenceBySku.has(canonicalWarehouseSku) || evidenceRefs.has(evidenceRef)) {
        throw invalidInbox(`ERP 成本批次仓库证据重复：${warehouseSku}。`);
      }
      for (const [recordIndex, record] of (Array.isArray(entry?.purchaseRecords) ? entry.purchaseRecords : []).entries()) {
        validateDirectPurchaseRecord(record, warehouseSku, recordIndex, false);
      }
      for (const [recordIndex, record] of (Array.isArray(entry?.excludedRecords) ? entry.excludedRecords : []).entries()) {
        validateDirectPurchaseRecord(record, warehouseSku, recordIndex, true);
      }
      evidenceBySku.set(canonicalWarehouseSku, entry);
      evidenceRefs.add(evidenceRef);
    }
    for (const warehouseSku of warehouseSkus) {
      if (!evidenceBySku.has(warehouseSku)) throw invalidInbox(`ERP 成本批次缺少仓库 SKU ${warehouseSku} 的采购证据。`);
    }
  }
}

function validateDirectPurchaseRecord(record, warehouseSku, index, excluded) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw invalidInbox(`仓库 SKU ${warehouseSku} 的第 ${index + 1} 条${excluded ? "排除" : "采购"}证据无效。`);
  }
  validateOptionalNumber(record.quantity ?? record.qty ?? record.purchaseQuantity, "采购数量", { minimum: 0 });
  validateOptionalNumber(record.unitPrice ?? record.purchaseUnitPrice, "采购单价", { minimum: 0 });
  validateOptionalNumber(record.totalPrice ?? record.price, "采购金额", { minimum: 0 });
}

function validateQuerySkcs(values) {
  if (!Array.isArray(values)) throw invalidInbox("ERP 成本批次缺少平台 SKC 查询范围。");
  const canonicalSkcs = new Set();
  for (const [index, item] of values.entries()) {
    const source = typeof item === "string" ? item : item?.platformSkc;
    const canonical = normalizeSkc(source);
    if (!canonical) throw invalidInbox(`ERP 成本批次第 ${index + 1} 个平台 SKC 查询项无效。`);
    canonicalSkcs.add(canonical);
  }
  return canonicalSkcs;
}

function querySkcSet(values) {
  const list = Array.isArray(values)
    ? values
    : String(values ?? "").split(/[\s,，;；、]+/);
  return new Set(list
    .map((item) => normalizeSkc(typeof item === "string" ? item : item?.platformSkc))
    .filter(Boolean));
}

function requestSkcSet(request) {
  return new Set((request?.platformSkcs ?? []).map((item) => normalizeSkc(item?.platformSkc ?? item)).filter(Boolean));
}

function queryWithinRequest(request, queried) {
  const registered = requestSkcSet(request);
  return queried.size > 0 && [...queried].every((skc) => registered.has(skc));
}

function scopedRequest(request, queried) {
  return { ...request,
    platformSkcs: request.platformSkcs.filter((item) => queried.has(normalizeSkc(item?.platformSkc ?? item))),
    expectedSkus: (request.expectedSkus ?? []).filter((item) => queried.has(normalizeSkc(item.platformSkc))),
  };
}

function recordCompletedQuery(records, index, queried) {
  if (index < 0) return;
  const request = records[index];
  const completedSkcs = [...new Set([...(request.completedSkcs ?? []), ...queried])];
  const complete = [...requestSkcSet(request)].every((skc) => completedSkcs.includes(skc));
  records[index] = { ...request, completedSkcs, status: "registered", ...(complete ? { lastCompletedAt: new Date().toISOString() } : {}) };
}

function scopeMismatch(message) {
  return Object.assign(new Error(message), { status: 409, code: "ERP_REQUEST_SCOPE_MISMATCH" });
}

function chooseRequest(records, { requestId, ledgerId, workspaceId, querySkcs }) {
  const now = Date.now();
  const active = records.filter((item) => item.kind === "request" && item.requestKind !== "catalog" && item.status === "registered" && !requestExpired(item, now));
  const queriedSkcs = querySkcSet(querySkcs);
  const candidates = active.filter((item) => (
    item.requestId === requestId
    && String(item.ledgerId ?? "").trim() === ledgerId
    && String(item.workspaceId ?? "").trim() === workspaceId
    && queryWithinRequest(item, queriedSkcs)
  ));
  if (candidates.length > 1) {
    throw Object.assign(new Error("多个 ERP 请求同时匹配 requestId、ledgerId、工作区和完整 SKC 集合。"), {
      status: 409,
      code: "ERP_REQUEST_AMBIGUOUS",
      candidates: candidates.map(publicRequest),
    });
  }
  if (candidates.length === 1) return scopedRequest(candidates[0], queriedSkcs);
  const sameId = active.find((item) => item.requestId === requestId);
  if (sameId) throw scopeMismatch("成本结果的 ledgerId、工作区或平台 SKC 集合与 ERP 请求不完整匹配。");
  return null;
}

function requestInputHash({ requestId, workspaceId, ledgerId, ledgerPeriod, ledgerVersion, platformSkcs, expectedSkus, historyMappings = [] }) {
  const normalizedExpectedScope = normalizedExpectedSkus(expectedSkus);
  const input = {
    requestId: String(requestId ?? "").trim(),
    workspaceId: String(workspaceId ?? "").trim(),
    ledgerId: String(ledgerId ?? "").trim(),
    ...(ledgerPeriod == null ? {} : { ledgerPeriod }),
    ...(ledgerVersion == null ? {} : { ledgerVersion }),
    ...(historyMappings.length ? { historyMappings: normalizeErpHistoryMappings(historyMappings, expectedSkus) } : {}),
    querySkcs: [...querySkcSet(platformSkcs)].sort(),
    expectedSkus: [...normalizedExpectedScope.values()]
      .map((item) => ({
        platformSku: item.canonicalPlatformSku,
        platformSkc: item.canonicalPlatformSkc,
        ...(item.store ? { store: canonicalSku(item.store) } : {}),
      }))
      .sort((left, right) => left.platformSku.localeCompare(right.platformSku)
        || left.platformSkc.localeCompare(right.platformSkc)),
  };
  return crypto.createHash("sha256").update(stableJson(input)).digest("hex");
}

function directInboxInputHash(payload) {
  return crypto.createHash("sha256").update(stableJson(payload)).digest("hex");
}

function findDirectRequestContext(records, batch) {
  const requestedSkcs = querySkcSet(batch?.query?.platformSkcs);
  const candidates = records.filter((item) => item.kind === "request"
    && item.requestKind !== "catalog"
    && item.status === "registered"
    && !requestExpired(item)
    && item.requestId === String(batch?.requestId ?? "").trim()
    && String(item.ledgerId ?? "").trim() === String(batch?.ledgerId ?? "").trim()
    && String(item.workspaceId ?? "").trim() === String(batch?.workspaceId ?? "").trim()
    && queryWithinRequest(item, requestedSkcs));
  if (candidates.length > 1) {
    throw Object.assign(new Error("多个 ERP 请求同时匹配 direct 成本批次上下文。"), { status: 409, code: "ERP_REQUEST_AMBIGUOUS" });
  }
  return candidates[0] ? scopedRequest(candidates[0], requestedSkcs) : null;
}

const server = http.createServer(async (req, res) => {
  if (!req.url?.startsWith("/erp/v1/") && !req.url?.startsWith("/selection/v1/")) return json(res, 404, { error: "NOT_FOUND" });
  if (req.url?.split('?')[0] === '/erp/v1/identity') {
    // This endpoint discloses no business state and requires no bearer. A fresh
    // bounded challenge proves server identity before the desktop sends secrets.
    const match = /^\/erp\/v1\/identity\?challenge=([a-f0-9]{64})$/.exec(req.url);
    if (req.method !== 'GET' || !match) return json(res, 400, { error: 'INVALID_IDENTITY_CHALLENGE' });
    const challenge = match[1];
    const proof = crypto.createHmac('sha256', inboxCapability).update('lworkstation-inbox-identity@1\0').update(challenge).digest('hex');
    return json(res, 200, { challenge, proof });
  }
  if (!authorized(req)) return unauthorized(res);
  if (req.method === "OPTIONS") return json(res, 204, null);

  let releaseSpool = null;
  try {
    // Receive the bounded body before reserving the spool; a slow sender must
    // not block status polling or other completed requests.
    const route = new URL(req.url, `http://${bindHost}:${port}`).pathname;
    const protectedRoute=['/erp/v1/workspace-reset','/erp/v1/workspace-maintenance'].includes(route);
    if (protectedRoute && !authorizedReset(req)) {
      return json(res, 403, { error: 'WORKSPACE_RESET_FORBIDDEN', message: '仅允许桌面工作站清理本机收件数据。' });
    }
    const payload = req.method === "POST" ? JSON.parse(await readBody(req,protectedRoute?512*1024*1024:maxBytes)) : null;
    const resetRevision = workspaceResetRevision;
    const extensionHeartbeat = req.method==='POST' && ['/erp/v1/extension-status','/selection/v1/extension-status'].includes(route);
    const taskHeartbeat = req.method==='POST' && /^\/erp\/v1\/collection-tasks\/[^/]+\/control$/.test(route) && payload?.action==='heartbeat';
    // Only successful durable business responses wake the workspace. Context
    // publications and lease renewals must not create a feedback polling loop.
    let notifyWorkspace = req.method === 'POST' && !taskHeartbeat && (
      /^\/erp\/v1\/collection-tasks(?:\/|$)/.test(route)
      || ['/erp/v1/cost-results', '/erp/v1/cost-batches', '/erp/v1/catalog-results', '/erp/v1/catalog-batches', '/erp/v1/workspace-reset'].includes(route));
    if (notifyWorkspace) res.once('finish', () => {
      if (notifyWorkspace && res.statusCode >= 200 && res.statusCode < 300 && process.connected) {
        try { process.send({ type: 'workspace-inbox-changed', version: 1 }, () => {}); } catch { /* Recovery polling survives IPC disconnects. */ }
      }
    });
    const runtimeOnly = req.method==='GET' || extensionHeartbeat || taskHeartbeat;
    if(!runtimeOnly) {
      const previousWrite = spoolWriteChain;
      spoolWriteChain = new Promise((resolve) => { releaseSpool = resolve; });
      await previousWrite;
    }
    if(maintenance?.expiresAt<Date.now()) {maintenance=null;resettingBusinessData=false;}
    if(maintenance&&!protectedRoute&&req.method!=='GET')throw Object.assign(new Error('正在保存或恢复本机备份，请稍后重试。'),{status:503,code:'WORKSPACE_MAINTENANCE'});
    // Release and hold must work even when a damaged index prevents reading
    // records. Restore itself loads the current runtime records before writing.
    if(route==='/erp/v1/workspace-maintenance'&&req.method==='POST')return json(res,200,await maintainBusinessData(payload));
    // Status reads and validated leases use a committed snapshot. Historical
    // evidence is serialized/fsynced in a worker; it cannot block heartbeats.
    const statusPoll = req.method === 'GET' && (
      route === '/erp/v1/status' || route === '/erp/v1/extension-status' ||
      /^\/erp\/v1\/collection-tasks(?:\/[^/]+)?\/?$/.test(route)
    );
    const records = await readSpool({ headersOnly: statusPoll || extensionHeartbeat || taskHeartbeat });
    if (route === '/erp/v1/workspace-reset' && req.method === 'POST') {
      if(!maintenance||payload?.maintenanceId!==maintenance.id)throw Object.assign(new Error('本机数据清空维护锁未就绪，请重试。'),{status:409});
      return json(res, 200, await clearBusinessRecords(records));
    }
    const expiredChanged = expireRegisteredRequests(records);
    const recoveredTasks = recoverCollectionTasks(records, inboxInstanceId);
    if (!runtimeOnly && (expiredChanged || recoveredTasks)) await writeSpool(records);
    const taskResponse = handleCollectionTaskRequest(records, { method: req.method, url: new URL(req.url, `http://${bindHost}:${port}`), payload: payload ?? {}, instanceId: inboxInstanceId });
    if (taskResponse) {
      if (taskResponse.body.catalogSeedReceipt) {
        const receipt = records.find(item => item.kind === 'batch' && item.deliveryId === taskResponse.body.catalogSeedReceipt);
        const hydrated = await spoolStorage.hydrate(receipt);
        return json(res, 200, { seed: collectionCatalogSeed(hydrated.envelope.batch) });
      }
      if(taskHeartbeat) {
        const task=taskResponse.body.task;
        await persistTaskHeartbeat(task, resetRevision);
      } else if (taskResponse.body.idempotent && route.endsWith('/adoption')) {
        notifyWorkspace = false;
      } else if (req.method === 'POST') await writeSpool(records);
      return json(res, taskResponse.status, { ...taskResponse.body, workspaceReset: workspaceResetState(records) });
    }
    const selectionRoute = new URL(req.url, `http://${bindHost}:${port}`).pathname;
    if (["/selection/v1/context", "/selection/v1/extension-status"].includes(selectionRoute)
      || (req.method === "POST" && selectionRoute === "/selection/v1/captures")) {
      return json(res, 410, { ok: false, code: "SELECTION_CAPTURE_RETIRED", error: "1688 采集扩展已移除，请在商品库直接建立商品资料。" });
    }
    if (req.method === "GET") {
      const url = new URL(req.url, `http://${bindHost}:${port}`);
      if (url.pathname === "/erp/v1/status") return json(res, 200, runtimeStatus(records));
      if (url.pathname === "/selection/v1/status") {
        return json(res, 200, { ok: true, status: "ok", application: "selection-workbench-inbox", apiVersion: 1, retired: true });
      }
      if (url.pathname === "/selection/v1/captures") {
        const workspaceId = String(url.searchParams.get("workspaceId") || "workspace-default").trim();
        const memberId = String(url.searchParams.get("memberId") || "").trim();
        const includeAll = url.searchParams.get("includeAll") === "true";
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 100);
        const pending = records
          .filter((item) => item.kind === "selection-capture" && item.status === "pending" && item.workspaceId === workspaceId)
          .filter((item) => includeAll || item.visibility !== "private" || (memberId && item.ownerId === memberId))
          .toSorted((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
          .slice(0, limit);
        return json(res, 200, { ok: true, records: pending });
      }
      if (url.pathname === "/erp/v1/requests") {
        const includeHistory = url.searchParams.get("includeHistory") === "true";
        const workspaceId = String(url.searchParams.get("workspaceId") || "").trim();
        if (!workspaceId) return json(res, 400, { error: "INVALID_ERP_REQUEST_QUERY", message: "ERP 请求查询缺少 workspaceId。" });
        const registeredBefore = Date.parse(String(url.searchParams.get("registeredBefore") || ""));
        const requestRecords = records
          .filter((item) => item.kind === "request")
          .filter((item) => !workspaceId || item.workspaceId === workspaceId)
          .filter((item) => !Number.isFinite(registeredBefore) || Date.parse(String(item.registeredAt ?? "")) <= registeredBefore);
        const visibleRequests = includeHistory ? requestRecords : requestRecords.filter((item) => item.status === "registered");
        if (url.searchParams.get('view') === 'summary') {
          return json(res, 200, { records: visibleRequests.map(({status, registeredAt, requestedAt}) => ({status, registeredAt, requestedAt})) });
        }
        const catalogReceipts = new Map();
        for (const receipt of records) {
          if (receipt.kind !== 'catalog-batch' || receipt.workspaceId !== workspaceId || !['pending', 'acknowledged'].includes(receipt.status)) continue;
          const entries = catalogReceipts.get(receipt.requestId) ?? [];
          entries.push(receipt); catalogReceipts.set(receipt.requestId, entries);
        }
        return json(res, 200, { records: visibleRequests.map(request => request.requestKind === 'catalog'
          ? { ...request, catalogProgress: erpCatalogRequestProgress(request, catalogReceipts.get(request.requestId) ?? []) } : request) });
      }
      if (url.pathname === "/erp/v1/extension-status") {
        const now = Date.now();
        const extensionRecords = records
          .filter((item) => item.kind === "extension-status")
          .map((item) => ({ ...item, online: item.inboxInstanceId === inboxInstanceId && extensionIsOnline(item, now) }))
          .toSorted((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
        return json(res, 200, { records: extensionRecords, online: extensionRecords.some((item) => item.online), ttlMs: extensionTtlMs });
      }
      if (url.pathname === '/erp/v1/catalog-batches') {
        const workspaceId = String(url.searchParams.get('workspaceId') || '').trim();
        if (!workspaceId) return json(res, 400, { error: 'INVALID_INBOX_QUERY', message: '资料收件查询缺少 workspaceId。' });
        const pending = records.filter(item => item.kind === 'catalog-batch' && item.status === 'pending' && item.workspaceId === workspaceId).toSorted((a,b) => String(a.receivedAt).localeCompare(String(b.receivedAt))).slice(0,100);
        return json(res, 200, { records: pending });
      }
      if (url.pathname !== "/erp/v1/cost-batches") return json(res, 404, { error: "NOT_FOUND" });
      const workspaceId = String(url.searchParams.get("workspaceId") || "").trim();
      if (!workspaceId) return json(res, 400, { error: "INVALID_INBOX_QUERY", message: "成本收件查询缺少 workspaceId。" });
      const ledgerId = url.searchParams.get("ledgerId");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 100);
      const pending = records
        .filter((item) => item.kind === "batch" && item.status === "pending")
        .filter((item) => item.workspaceId === workspaceId)
        .filter((item) => !ledgerId || item.ledgerId === ledgerId)
        .toSorted((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
        .slice(0, limit);
      return json(res, 200, { records: pending });
    }

    if (req.method !== "POST") return json(res, 405, { error: "METHOD_NOT_ALLOWED" });
    const requestUrl = new URL(req.url, `http://${bindHost}:${port}`);
    if (requestUrl.pathname === "/selection/v1/captures/ack") {
      const deliveryId = String(payload?.deliveryId ?? "").trim();
      const workspaceId = String(payload?.workspaceId ?? "").trim();
      if (!deliveryId || !workspaceId) return json(res, 400, { ok: false, code: "INVALID_CAPTURE_ACK", error: "缺少 deliveryId 或 workspaceId。" });
      const index = records.findIndex((item) => item.kind === "selection-capture" && item.deliveryId === deliveryId && item.workspaceId === workspaceId);
      if (index < 0) return json(res, 404, { ok: false, code: "CAPTURE_NOT_FOUND", error: "采集投递不存在。" });
      records[index] = { ...records[index], status: "acknowledged", acknowledgedAt: new Date().toISOString() };
      await writeSpool(records);
      return json(res, 200, { ok: true, acknowledged: true, deliveryId });
    }
    if (requestUrl.pathname === '/erp/v1/catalog-batches') {
      const deliveryId = String(payload?.deliveryId || '').trim(), workspaceId = String(payload?.workspaceId || '').trim();
      if (payload?.status !== 'acknowledged' || !deliveryId || !workspaceId) return json(res, 400, { error: 'INVALID_INBOX_ACK', message: '资料收件确认缺少投递标识或工作区。' });
      const index = records.findIndex(item => item.kind === 'catalog-batch' && item.deliveryId === deliveryId && item.workspaceId === workspaceId);
      if (index < 0) return json(res, 404, { error: 'DELIVERY_NOT_FOUND' });
      records[index] = { ...records[index], status: 'acknowledged', acknowledgedAt: new Date().toISOString() };
      await writeSpool(records);
      return json(res, 200, { acknowledged: true, deliveryId });
    }
    if (requestUrl.pathname === '/erp/v1/catalog-results') {
      const resultDeliveryId = String(payload?.resultDeliveryId || '').trim();
      if (!resultDeliveryId) return json(res, 400, { error: 'INVALID_RESULT_DELIVERY', message: '资料结果缺少稳定投递标识。' });
      const inputHash = crypto.createHash('sha256').update(stableJson(stripExtensionDecisions(payload))).digest('hex');
      const duplicate = records.find(item => item.kind === 'catalog-batch' && item.resultDeliveryId === resultDeliveryId);
      if (duplicate) {
        if (duplicate.resultInputHash !== inputHash) return json(res, 409, { error: 'ERP_RESULT_DELIVERY_CONFLICT', message: '资料投递标识已绑定不同内容。' });
        return json(res, 200, { accepted: true, idempotent: true, deliveryId: duplicate.deliveryId, batchId: duplicate.batchId, envelope: (await spoolStorage.hydrate(duplicate)).envelope });
      }
      const request = records.find(item => item.kind === 'request' && item.requestKind === 'catalog' && item.status === 'registered' && !requestExpired(item) && item.requestId === payload?.requestId && item.workspaceId === payload?.workspaceId);
      if (!request) return json(res, 409, { error: 'ERP_REQUEST_NOT_FOUND', message: '没有匹配且有效的已登记资料请求。' });
      const directBatch = directCatalogDelivery(records, request, payload);
      if (request.discoveryTargets && !directBatch) throw invalidInbox('同款查询须绑定正在进行的档案任务。');
      const sourceTask = records.findLast(item => item.kind === 'collection-task' && item.requestId === request.sourceRequestId && item.workspaceId === request.workspaceId);
      if (sourceTask?.catalogMode === 'after_costs' && !collectionCostsSettled(sourceTask)) return json(res, 409, { error: 'ERP_TASK_COST_FIRST', message: '全部成本采集和本机核算完成后才能统一整理资料。' });
      const rawEvidence = normalizeErpCatalogPurchaseEvidence(stripExtensionDecisions(payload?.warehouseEvidence ?? []));
      const warehouseScope = new Set((payload?.rows ?? []).map(row => canonicalSku(row?.warehouseSku)).filter(Boolean));
      if (rawEvidence.some(entry => !warehouseScope.has(entry.canonicalWarehouseSku))) return json(res, 400, { error: 'INVALID_ERP_EVIDENCE', message: '资料采购证据超出已确认仓库映射。' });
      const now = new Date().toISOString();
      const envelope = buildErpCatalogInboxEnvelope({ deliveryId: 'ERP-CATALOG-DELIVERY-' + crypto.randomUUID(), sentAt: now, catalog: { batchId: 'ERP-CATALOG-BATCH-' + crypto.randomUUID(), workspaceId: request.workspaceId, requestId: request.requestId, ledgerId: request.ledgerId, ledgerPeriod: request.ledgerPeriod, generatedAt: now, platformScopePolicy: payload?.platformScopePolicy, discovery: stripExtensionDecisions(payload?.discovery), query: { unit: 'platform_skc', platformSkcs: payload?.querySkcs }, rows: stripExtensionDecisions(payload?.rows ?? []), warehouseEvidence: sanitizeWarehouseEvidence(stripExtensionDecisions(payload?.warehouseEvidence ?? []), (payload?.rows ?? []).map(row => row?.warehouseSku).filter(Boolean)), coverage: payload?.catalogCoverage } }, { request: request.catalogRequest });
      if (directBatch) recordDirectCatalogDelivery(directBatch, request, envelope);
      records.push({ kind: 'catalog-batch', resultDeliveryId, resultInputHash: inputHash, deliveryId: envelope.deliveryId, batchId: envelope.catalog.batchId, workspaceId: request.workspaceId, requestId: request.requestId, receivedAt: now, status: 'pending', envelope });
      await writeSpool(records);
      return json(res, 202, { accepted: true, idempotent: false, deliveryId: envelope.deliveryId, batchId: envelope.catalog.batchId, envelope });
    }
    if (requestUrl.pathname === "/erp/v1/requests") {
      if (payload?.request?.kind === 'catalog') {
        if (payload.request.cancel === true) {
          const requestId = String(payload.request.id ?? payload.request.requestId ?? '').trim();
          const workspaceId = String(payload.request.workspaceId ?? '').trim();
          const existing = records.find(item => item.kind === 'request' && item.requestKind === 'catalog' && item.requestId === requestId && item.workspaceId === workspaceId);
          if (!existing) return json(res, 409, { error: 'ERP_REQUEST_CONFLICT', message: '取消资料请求的身份或工作区不匹配。' });
          if (existing.status === 'registered') { existing.status = 'superseded'; existing.supersededAt = new Date().toISOString(); await writeSpool(records); }
          return json(res, 200, { accepted: true, requestId, status: existing.status });
        }
        const catalogRequest = validateErpCatalogRequest(payload.request);
        const inputHash = crypto.createHash('sha256').update(stableJson(catalogRequest)).digest('hex');
        const existing = records.find(item => item.kind === 'request' && item.requestId === catalogRequest.id);
        if (existing) {
          if (existing.requestInputHash !== inputHash) return json(res, 409, { error: 'ERP_REQUEST_CONFLICT', message: '请求标识已绑定不同资料范围。' });
          return json(res, 200, { accepted: true, idempotent: true, requestId: existing.requestId, status: existing.status });
        }
        if (catalogRequest.supersedesRequestId) {
          const previous = records.find(item => item.kind === 'request' && item.requestId === catalogRequest.supersedesRequestId);
          if (previous && (previous.requestKind !== 'catalog' || previous.workspaceId !== catalogRequest.workspaceId)) return json(res, 409, { error: 'ERP_REQUEST_CONFLICT', message: '被替代资料请求的类型或工作区不匹配。' });
          if (previous?.status === 'registered') { previous.status = 'superseded'; previous.supersededAt = new Date().toISOString(); }
        }
        records.push({ ...catalogRequest, kind: 'request', requestKind: 'catalog', requestId: catalogRequest.id, expectedSkus: catalogRequest.confirmedSkus, catalogRequest, requestInputHash: inputHash, registeredAt: new Date().toISOString(), status: 'registered' });
        await writeSpool(records);
        return json(res, 202, { accepted: true, idempotent: false, requestId: catalogRequest.id, status: 'registered' });
      }
      const requestId = String(payload?.request?.id ?? payload?.requestId ?? "").trim();
      const workspaceId = String(payload?.request?.workspaceId ?? payload?.workspaceId ?? "").trim();
      const ledgerId = payload?.request?.ledgerId ?? payload?.ledgerId ?? null;
      const ledgerPeriod = payload?.request?.ledgerPeriod ?? null;
      const ledgerVersion = payload?.request?.ledgerVersion ?? null;
      if (ledgerVersion != null && (typeof ledgerVersion !== 'string' || ledgerVersion.length > 100000)) return json(res, 400, { error: 'INVALID_ERP_REQUEST', message: '台账导入版本无效。' });
      if (ledgerPeriod != null && (typeof ledgerPeriod !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(ledgerPeriod))) return json(res, 400, { error: "INVALID_ERP_REQUEST", message: "ERP 请求核算月份必须为 YYYY-MM。" });
      const platformSkcs = Array.isArray(payload?.request?.platformSkcs) ? payload.request.platformSkcs : [];
      const expectedSkus = Array.isArray(payload?.expectedSkus) ? payload.expectedSkus : [];
      const replaceLedgerScope = payload?.request?.replaceLedgerScope === true;
      if (replaceLedgerScope && (!requestId || !workspaceId || !String(ledgerId ?? "").trim())) return json(res, 400, { error: "INVALID_ERP_REQUEST", message: "替换账本关联必须提供工作区、账本与请求标识。" });
      const assertTaskNotActive = (targetRequestId) => {
        if (records.some(item => item.kind === 'collection-task' && item.requestId === targetRequestId && holdsErpCostRequest(item))) {
          throw Object.assign(new Error('该请求有未完成的采集任务，请先停止任务；展示筛选不能更改采集范围。'), { status: 409, code: 'ERP_TASK_ACTIVE' });
        }
      };
      const supersedeLedgerRequests = (exceptRequestId = null) => {
        for (const record of records) {
          if (record.kind === 'request' && record.requestKind !== 'catalog' && ['registered','expired'].includes(record.status) && record.workspaceId === workspaceId && record.ledgerId === ledgerId && record.requestId !== exceptRequestId) assertTaskNotActive(record.requestId);
        }
        let changed = false;
        for (const record of records) {
          if (record.kind === "request" && record.requestKind !== "catalog" && record.status === "registered" && record.workspaceId === workspaceId && record.ledgerId === ledgerId && record.requestId !== exceptRequestId) {
            record.status = "superseded"; changed = true;
          }
        }
        return changed;
      };
      if (payload?.request?.cancel === true) {
        const existing = records.find((item) => item.kind === "request" && item.requestKind !== "catalog" && item.requestId === requestId);
        if (replaceLedgerScope) {
          if (existing && (existing.workspaceId !== workspaceId || existing.ledgerId !== ledgerId)) return json(res, 409, { error: "ERP_REQUEST_CONFLICT", message: "取消请求的工作区或账本不匹配。" });
          if (supersedeLedgerRequests()) await writeSpool(records);
          return json(res, 200, { accepted: true, requestId, status: "superseded" });
        }
        if (!existing || existing.workspaceId !== workspaceId || existing.ledgerId !== ledgerId) return json(res, 409, { error: "ERP_REQUEST_CONFLICT", message: "取消请求的工作区或账本不匹配。" });
        assertTaskNotActive(existing.requestId);
        if (existing.status === "registered") { existing.status = "superseded"; await writeSpool(records); }
        return json(res, 200, { accepted: true, requestId, status: existing.status });
      }
      if (!requestId || !workspaceId || platformSkcs.length === 0) return json(res, 400, { error: "INVALID_ERP_REQUEST", message: "请求缺少 requestId、workspaceId 或平台 SKC。" });
      const queryScope = querySkcSet(platformSkcs);
      const normalizedExpectedScope = normalizedExpectedSkus(expectedSkus, { strict: expectedSkus.length > 0 });
      if ([...normalizedExpectedScope.values()].some((item) => !queryScope.has(item.canonicalPlatformSkc))) {
        return json(res, 400, { error: "INVALID_ERP_REQUEST", message: "expectedSkus 包含不在完整平台 SKC 查询范围内的项目。" });
      }
      const historyMappings = normalizeErpHistoryMappings(payload?.request?.historyMappings, [...normalizedExpectedScope.values()]);
      const inputHash = requestInputHash({ requestId, workspaceId, ledgerId, ledgerPeriod, ledgerVersion, platformSkcs, expectedSkus: [...normalizedExpectedScope.values()], historyMappings });
      const existingRequest = records.find((item) => item.kind === "request" && item.requestId === requestId);
      if (existingRequest) {
        const existingInputHash = existingRequest.requestInputHash || requestInputHash(existingRequest);
        if (existingInputHash !== inputHash) {
          return json(res, 409, {
            error: "ERP_REQUEST_CONFLICT",
            message: "requestId 已被不同的工作区、账本或 SKU/SKC 查询范围使用。",
            requestId,
          });
        }
        if (replaceLedgerScope && existingRequest.status === "registered" && supersedeLedgerRequests(requestId)) await writeSpool(records);
        return json(res, 200, { accepted: true, idempotent: true, requestId, status: existingRequest.status });
      }
      const superseded = records.find((item) => item.kind === "request" && item.requestId === payload.request?.supersedesRequestId);
      if (superseded && superseded.requestKind === "catalog") return json(res, 409, { error: "ERP_REQUEST_CONFLICT", message: "成本请求不能替代资料请求。" });
      if (superseded && superseded.workspaceId === workspaceId && superseded.ledgerId === ledgerId) assertTaskNotActive(superseded.requestId);
      if (superseded && superseded.workspaceId === workspaceId && superseded.ledgerId === ledgerId) superseded.status = "superseded";
      if (replaceLedgerScope) supersedeLedgerRequests(requestId);
      records.push({
        kind: "request",
        requestId,
        workspaceId,
        ledgerId,
        platformSkcs,
        ledgerPeriod,
        ...(ledgerVersion == null ? {} : { ledgerVersion }),
        expectedSkus: [...normalizedExpectedScope.values()].map(({ platformSku, platformSkc, store }) => ({ platformSku, platformSkc, ...(store ? { store } : {}) })),
        ...(payload?.request?.historyRecoveryVersion === 1 ? { historyRecoveryVersion: 1, historyMappings } : historyMappings.length ? { historyMappings } : {}),
        requestInputHash: inputHash,
        requestedAt: payload?.request?.requestedAt ?? new Date().toISOString(),
        registeredAt: new Date().toISOString(),
        status: "registered",
      });
      await writeSpool(records);
      return json(res, 202, { accepted: true, idempotent: false, requestId, status: "registered" });
    }
    if (requestUrl.pathname === "/erp/v1/extension-status") {
      const extensionId = String(payload?.extensionId ?? "erp-assistant").trim();
      const version = String(payload?.version ?? "").trim();
      const pageUrl = String(payload?.pageUrl ?? "").trim();
      if (!extensionId || !version) return json(res, 400, { error: "INVALID_EXTENSION_STATUS", message: "扩展状态缺少 extensionId 或 version。" });
      const record = {
        kind: "extension-status",
        extensionId,
        version,
        pageUrl,
        ready: payload?.ready !== false,
        context: payload?.context === 'extension-isolated' ? 'extension-isolated' : 'extension-background',
        handshakeVersion: Number(payload?.handshakeVersion) === 1 ? 1 : 0,
        workspaceId: String(payload?.workspaceId ?? '').trim(),
        sessionState: ['authenticated', 'login_required'].includes(payload?.sessionState) ? payload.sessionState : 'unknown',
        pageState: ['purchase_ready', 'query_ready', 'login_required'].includes(payload?.pageState) ? payload.pageState : 'page_ready',
        queryAvailable: payload?.queryAvailable === true,
        inboxInstanceId,
        lastSeenAt: new Date().toISOString(),
        userAgent: String(payload?.userAgent ?? "").slice(0, 240),
      };
      const existingIndex = records.findIndex((item) => item.kind === "extension-status" && item.extensionId === extensionId);
      if (existingIndex >= 0) records[existingIndex] = record;
      else records.push(record);
      extensionHeartbeats.set(`erp:${extensionId}`,record);
      return json(res, 202, { accepted: true, extensionId, version, lastSeenAt: record.lastSeenAt, workspaceReset: workspaceResetState(records) });
    }
    if (requestUrl.pathname === "/erp/v1/cost-results") {
      const resultDeliveryId = String(payload?.resultDeliveryId ?? "").trim();
      if (!resultDeliveryId) return json(res, 400, { error: "INVALID_RESULT_DELIVERY", message: "成本结果缺少稳定的 resultDeliveryId。" });
      const requestId = String(payload?.requestId ?? "").trim();
      if (!requestId) return json(res, 400, { error: "INVALID_ERP_RESULT_CONTEXT", message: "成本结果缺少 requestId。" });
      const ledgerId = String(payload?.ledgerId ?? "").trim();
      if (!ledgerId) return json(res, 400, { error: "INVALID_ERP_RESULT_CONTEXT", message: "成本结果缺少 ledgerId。" });
      if (!Array.isArray(payload?.querySkcs) || querySkcSet(payload.querySkcs).size === 0) {
        return json(res, 400, { error: "INVALID_ERP_RESULT_CONTEXT", message: "成本结果缺少完整的 querySkcs canonical 集合。" });
      }
      const querySkcs = payload.querySkcs;
      const workspaceId = String(payload?.workspaceId ?? "").trim();
      if (!workspaceId) return json(res, 400, { error: "INVALID_ERP_RESULT_CONTEXT", message: "成本结果缺少 workspaceId。" });
      const suppliedRows = Array.isArray(payload?.rows) ? payload.rows : [];
      const evidenceSkus = evidenceWarehouseSkus(payload?.warehouseEvidence);
      const suppliedWarehouseSkus = new Set(suppliedRows.map((row) => canonicalSku(row?.warehouseSku)).filter(Boolean));
      const rawRows = [
        ...suppliedRows,
        ...evidenceSkus.filter((warehouseSku) => !suppliedWarehouseSkus.has(canonicalSku(warehouseSku))).map((warehouseSku) => ({
          warehouseSku,
          platformSku: "",
          previewUnitCost: null,
          sourceWarnings: ["evidence_only_warehouse_sku"],
        })),
      ];
      if (rawRows.length === 0) return json(res, 400, { error: "EMPTY_COST_RESULTS", message: "成本结果和仓库 SKU 证据均为空。" });
      const resultInputHash = costResultInputHash(payload);
      const collectionContext = validateCollectionDelivery(records, payload);
      const duplicate = records.find((item) => item.kind === "batch" && item.resultDeliveryId === resultDeliveryId);
      if (duplicate) {
        if (!duplicate.resultInputHash || duplicate.resultInputHash !== resultInputHash) {
          return json(res, 409, {
            error: "ERP_RESULT_DELIVERY_CONFLICT",
            message: "resultDeliveryId 已被不同的请求范围或成本输入使用。",
            resultDeliveryId,
          });
        }
        return json(res, 200, {
          accepted: true,
          idempotent: true,
          resultDeliveryId,
          deliveryId: duplicate.deliveryId,
          batchId: duplicate.batchId,
          requestId: duplicate.requestId,
          envelope: (await spoolStorage.hydrate(duplicate)).envelope,
        });
      }
      const request = chooseRequest(records, { requestId, ledgerId, workspaceId, querySkcs });
      if (!request) return json(res, 409, { error: "ERP_REQUEST_NOT_FOUND", message: "没有可关联的 Lworkstation ERP 成本请求。" });
      const queriedSkcs = requestSkcSet(request);
      const expectedBySku = normalizedExpectedSkus(request.expectedSkus);
      assertExactPlatformScope(rawRows, request, querySkcs, (payload.sourceMeta ?? payload.meta)?.platformScopePolicy);
      const rows = rawRows.map((rawRow, index) => {
        const row = stripExtensionDecisions(rawRow);
        const platformSku = String(row?.platformSku ?? "").trim();
        const platformSkc = String(row?.platformSkc ?? "").trim();
        const scope = classifyLedgerScopeRow({ ...row, platformSku, platformSkc }, request, queriedSkcs);
        return {
          platformSku,
          platformSkc: platformSkc || null,
          warehouseSku: String(row?.warehouseSku ?? "").trim(),
          orderNumber: String(row?.orderNumber ?? "").trim(),
          orderType: String(row?.sourceType ?? row?.orderType ?? "").trim(),
          productName: String(row?.name ?? row?.productName ?? "").trim(),
          ...sanitizeCatalogFields(row, { includeMappings: true }),
          calculationCount: Number(row?.calcTimes ?? row?.calculationCount) || null,
          dateRange: String(row?.dateRange ?? "").trim(),
          totalQuantity: Number(row?.totalQty ?? row?.totalQuantity) || null,
          totalPrice: Number(row?.totalPrice) || null,
          supplierName: String(row?.supplierName ?? "").trim(),
          supplier1688Url: String(row?.supplier1688Url ?? row?.supplierOfferUrl ?? row?.sourceUrl ?? "").trim(),
          selectedRecordIds: Array.isArray(row?.selectedRecordIds) ? row.selectedRecordIds.map((id) => String(id)).filter(Boolean) : [],
          evidenceRef: evidenceRefFor(String(row?.warehouseSku ?? "").trim()),
          previewUnitCost: optionalNumber(row?.previewUnitCost ?? row?.unitCost),
          unitCost: optionalNumber(row?.previewUnitCost ?? row?.unitCost),
          currency: "CNY",
          costRole: "preview",
          ledgerScopeRole: scope.ledgerScopeRole,
          mappingFallback: false,
          sourceWarnings: [
            ...sourceWarningsContract(row, {
              strict: true,
              label: `ERP 成本结果第 ${index + 1} 行来源警告`,
            }).warnings,
            ...scope.warnings,
          ],
          sourceRow: index + 1,
        };
      });
      if (rows.some((row) => !row.warehouseSku || (row.previewUnitCost != null && row.previewUnitCost < 0))) {
        return json(res, 400, { error: "INVALID_COST_RESULTS", message: "成本结果包含无效仓库 SKU 或预览单件成本。" });
      }
      const warehouseEvidence = sanitizeWarehouseEvidence(
        stripExtensionDecisions(payload?.warehouseEvidence),
        rows.map((row) => row.warehouseSku),
        new Map(),
        { strictSourceWarnings: true },
      );
      const expectedRows = rows.filter((row) => row.ledgerScopeRole === LEDGER_SCOPE_EXPECTED);
      const sourceMeta = sanitizeSourceMeta(
        stripExtensionDecisions(payload?.sourceMeta ?? payload?.meta),
        warehouseEvidence,
        { expectedRows, expectedSkus: request.expectedSkus },
      );
      const matchedExpectedSkus = new Set(expectedRows.map((row) => canonicalSku(row.platformSku)).filter(Boolean));
      const missingExpectedWarnings = [...expectedBySku.values()]
        .filter((item) => !matchedExpectedSkus.has(item.canonicalPlatformSku))
        .map((item) => `mapping_failure:missing_expected_platform_sku:${item.platformSku}`);
      if (missingExpectedWarnings.length > 0) {
        if (sourceMeta.platformScopePolicy === 'ledger_platform_pair') {
      const failures = sourceMeta.mappingFailures || [];
      sourceMeta.mappingFailures = [...failures, ...[...expectedBySku.values()].filter(item => !matchedExpectedSkus.has(item.canonicalPlatformSku) && !failures.some(failure => canonicalSku(failure.platformSku) === item.canonicalPlatformSku)).map(item => ({ platformSku: item.platformSku, platformSkc: item.platformSkc, message: '目标平台 SKU/SKC 映射未确认' }))];
    } else sourceMeta.sourceWarnings = uniqueStrings([...(sourceMeta.sourceWarnings ?? []), ...missingExpectedWarnings]);
        sourceMeta.evidenceComplete = false;
      }
      const batchId = `ERP-BATCH-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const platformSkcs = request.platformSkcs.map((item) => ({
        platformSkc: String(item.platformSkc ?? item).trim(),
      }));
      const batch = {
        format: "shopeers-erp-cost-batch",
        formatVersion: 2,
        batchId,
        workspaceId: request.workspaceId,
        ledgerId: request.ledgerId,
        requestId: request.requestId,
        generatedAt: new Date().toISOString(),
        complete: true,
        status: "completed",
        currency: "CNY",
        baseline: BASELINE,
        algorithmVersion: ALGORITHM_VERSION,
        query: { unit: "platform_skc", platformSkcs },
        summary: {
          outputRowCount: rows.length,
          warehouseSkuCount: new Set(rows.map((row) => row.warehouseSku.toUpperCase())).size,
          mappingFallbackCount: 0,
          querySkcCount: platformSkcs.length,
        },
        ...(payload?.sourceMeta?.catalogCoverage ? { catalogVersion: 1, catalogCoverage: normalizeErpCatalogCoverage(payload.sourceMeta.catalogCoverage) } : {}),
        ...(request.historyMappings?.length ? { historyMappings: request.historyMappings.filter(row => querySkcSet(querySkcs).has(canonicalSku(row.platformSkc))) } : {}),
        sourceMeta: { ...sourceMeta, sourceFormat: "erp-v8-http-bridge",
          ...(collectionContext?.task.catalogMode ? { catalogPublication: {
            mode: collectionContext.task.catalogMode, taskId: collectionContext.task.taskId,
            batchId: collectionContext.batch.batchId, attemptId: collectionContext.batch.attemptId,
          } } : {}) },
        warehouseEvidence,
        evidenceStatus: sourceMeta.evidenceComplete ? "complete" : "legacy_partial",
        rows,
      };
      const envelope = {
        type: "shopeers.erp.cost.batch",
        source: "erp-assistant-v8",
        format: "shopeers-erp-cost-inbox",
        formatVersion: 2,
        deliveryId: `ERP-DELIVERY-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        sentAt: new Date().toISOString(),
        transport: "local-http",
        baseline: BASELINE,
        batch,
      };
      records.push({
        kind: "batch",
        resultDeliveryId,
        resultInputHash,
        deliveryId: envelope.deliveryId,
        batchId,
        workspaceId: request.workspaceId,
        ledgerId: request.ledgerId,
        requestId: request.requestId,
        receivedAt: new Date().toISOString(),
        status: "pending",
        envelope,
      });
      const requestIndex = records.findIndex((item) => item.kind === "request" && item.requestId === request.requestId);
      recordCompletedQuery(records, requestIndex, querySkcSet(payload.querySkcs));
      recordCollectionDelivery(collectionContext, { deliveryId: envelope.deliveryId, resultDeliveryId, evidenceComplete: sourceMeta.evidenceComplete === true });
      await writeSpool(records);
      latestTransportError = null;
      return json(res, 202, { accepted: true, idempotent: false, resultDeliveryId, deliveryId: envelope.deliveryId, batchId, requestId: request.requestId, envelope });
    }
    if (requestUrl.pathname !== "/erp/v1/cost-batches") return json(res, 404, { error: "NOT_FOUND" });
    const deliveryId = String(payload?.deliveryId ?? "").trim();
    if (payload?.status === "acknowledged" && deliveryId) {
      const workspaceId = String(payload?.workspaceId ?? "").trim();
      if (!workspaceId) return json(res, 400, { error: "INVALID_INBOX_ACK", message: "成本收件确认缺少 workspaceId。" });
      const index = records.findIndex((item) => item.kind === "batch" && item.deliveryId === deliveryId && item.workspaceId === workspaceId);
      if (index < 0) return json(res, 404, { error: "DELIVERY_NOT_FOUND" });
      records[index] = { ...records[index], status: "acknowledged", acknowledgedAt: new Date().toISOString() };
      await writeSpool(records);
      return json(res, 200, { acknowledged: true, deliveryId });
    }
    const batchId = String(payload?.batch?.batchId ?? "").trim();
    if (!deliveryId || !batchId) return json(res, 400, { error: "INVALID_INBOX_MESSAGE", message: "缺少 deliveryId 或 batch.batchId。" });
    const directInputHash = directInboxInputHash(payload);

    const existing = records.find((item) => item.kind === "batch" && (item.deliveryId === deliveryId || item.batchId === batchId));
    if (existing) {
      if (existing.deliveryId !== deliveryId || existing.batchId !== batchId || existing.directInputHash !== directInputHash) {
        return json(res, 409, {
          error: "ERP_DIRECT_DELIVERY_CONFLICT",
          message: "deliveryId 或 batchId 已绑定到不同的 direct 成本批次。",
        });
      }
      return json(res, 200, { accepted: true, idempotent: true, deliveryId: existing.deliveryId, batchId: existing.batchId });
    }

    const outerFormatVersion = Number(payload?.formatVersion);
    const outerSourceFormatVersion = payload?.sourceFormatVersion == null
      ? outerFormatVersion
      : Number(payload.sourceFormatVersion);
    const innerFormatVersion = Number(payload?.batch?.formatVersion);
    const innerSourceFormatVersion = payload?.batch?.sourceFormatVersion == null
      ? innerFormatVersion
      : Number(payload.batch.sourceFormatVersion);
    if (![outerFormatVersion, outerSourceFormatVersion, innerFormatVersion, innerSourceFormatVersion]
      .every((version) => [1, 2].includes(version))) {
      return json(res, 400, { error: "INVALID_INBOX_MESSAGE", message: "ERP 收件包或内层成本批次版本不受支持。" });
    }
    validateDirectInboxContract(payload, { innerFormatVersion });
    const sourceFormatVersion = [outerFormatVersion, outerSourceFormatVersion, innerFormatVersion, innerSourceFormatVersion].includes(1) ? 1 : 2;
    const directRequest = findDirectRequestContext(records, payload.batch);
    if (!directRequest) {
      return json(res, 409, {
        error: "ERP_REQUEST_NOT_FOUND",
        message: "direct 成本批次没有匹配的已登记 ERP 请求上下文。",
      });
    }
    const sanitizedBatch = sanitizeDirectBatch(payload.batch, {
      sourceFormatVersion,
      strictSourceWarnings: innerFormatVersion === 2,
      request: directRequest,
    });
    sanitizedBatch.evidenceStatus = sourceFormatVersion === 1
      ? "legacy_partial"
      : (sanitizedBatch.sourceMeta?.evidenceComplete === true ? "complete" : "legacy_partial");
    const sanitizedPayload = {
      ...stripExtensionDecisions(payload),
      formatVersion: 2,
      sourceFormatVersion,
      batch: sanitizedBatch,
    };
    const record = {
      kind: "batch",
      deliveryId,
      batchId,
      directInputHash,
      workspaceId: String(sanitizedPayload.batch.workspaceId ?? "").trim(),
      ledgerId: sanitizedPayload.batch.ledgerId ?? null,
      requestId: String(sanitizedPayload.batch.requestId ?? "").trim(),
      receivedAt: new Date().toISOString(),
      status: "pending",
      envelope: sanitizedPayload,
    };
    records.push(record);
    const directRequestIndex = records.findIndex((item) => item.kind === "request" && item.requestId === directRequest.requestId);
    recordCompletedQuery(records, directRequestIndex, querySkcSet(sanitizedPayload.batch.query.platformSkcs));
    await writeSpool(records);
    latestTransportError = null;
    return json(res, 202, { accepted: true, idempotent: false, deliveryId, batchId });
  } catch (error) {
    if (req.url?.startsWith("/erp/v1/")) {
      latestTransportError = {
        code: error.code || "ERP_INBOX_ERROR",
        message: error.message || "ERP 收件失败。",
        path: req.url,
        occurredAt: new Date().toISOString(),
      };
    }
    return json(res, Number(error.status) || 400, {
      error: error.code || "ERP_INBOX_ERROR",
      message: error.message || "ERP 收件失败。",
      candidates: error.candidates,
    });
  } finally {
    releaseSpool?.();
  }
});

server.listen(port, bindHost, () => {
  console.log(`Lworkstation ERP inbox listening on http://${bindHost}:${port}/erp/v1/cost-batches`);
  console.log(`ERP inbox spool: ${spoolPath}`);
});

process.on("SIGINT", () => server.close(() => process.exit(0)));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
