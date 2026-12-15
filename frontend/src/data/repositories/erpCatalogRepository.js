import { discoveryPlatform } from '../../domain/variantDiscovery';
import { db } from "../db/clientDatabase";
import { makeId } from "../db/utils";
import { getActiveMemberContext, selectionRecordVisible } from "./selectionRepository";
import { canonicalPlatformSkc, canonicalPlatformSku } from "../../domain/identifiers";
import { buildErpCatalogRequest, validateErpCatalogRequest, validateErpCatalogInboxEnvelope, ERP_CATALOG_GROUPS } from "../../domain/erpCatalogRequest";
import { registerErpBridgeRequest } from "../../lib/erpInboxTransport";
import { validateErpCostInboxEnvelope } from "../../domain/erpInboxContract";
import { readErpCatalogPublicationGate } from './erpCatalogPublicationRepository';

export const discoveryKey = (workspace, productId) => `erp-catalog:discovery:${workspace}:${productId}`;
export const requestKey = (workspace, id) => `erp-catalog:request:${workspace}:${id}`;
export const resultKey = (workspace, batch) => `erp-catalog:result:${workspace}:${batch}`;
const pair = value => `${canonicalPlatformSku(value.platformSku)}\u001f${canonicalPlatformSkc(value.platformSkc)}`;
const skc = value => canonicalPlatformSkc(value.platformSkc ?? value);
const sameCatalogBasis = (a, b) => Boolean(a.discoveryTargets) === Boolean(b.discoveryTargets) && a.workspaceId === b.workspaceId && a.ledgerId === b.ledgerId
  && a.ledgerPeriod === b.ledgerPeriod && a.sourceRequestId === b.sourceRequestId
  && JSON.stringify(a.platformSkcs.map(skc).sort()) === JSON.stringify(b.platformSkcs.map(skc).sort())
  && JSON.stringify(a.sourceProductIds.toSorted()) === JSON.stringify(b.sourceProductIds.toSorted());

async function confirmedIdentities(context, snapshot = null, discovery = false) {
  const [products, skus, batches, ledgers] = snapshot
    ? [snapshot.products, snapshot.platformSkus, snapshot.importBatches, snapshot.ledgers]
    : await Promise.all([db.products.toArray(), db.platformSkus.toArray(), db.importBatches.toArray(), db.ledgers.toArray()]);
  const visible = products.filter(product => selectionRecordVisible(product, context));
  const productIds = new Set(visible.map(product => product.id));
  const ledgerIds = new Set(ledgers.filter(ledger => ledger.workspaceId === context.workspaceId).map(ledger => ledger.id));
  const batchById = new Map(batches.filter(batch => batch.workspaceId === context.workspaceId && batch.status === "completed" && ledgerIds.has(batch.ledgerId)).map(batch => [batch.id, batch]));
  // Trust needs every distinct relationship, not one duplicate per sale.
  const byIdentity = new Map();
  const add = item => {
    if (!item.platformSku || !item.platformSkc) return;
    const identity = { platformSku: item.platformSku, platformSkc: item.platformSkc, productId: item.productId };
    byIdentity.set(JSON.stringify([pair(identity), identity.productId]), identity);
  };
  for (const item of skus) {
    if (item.workspaceId === context.workspaceId && productIds.has(item.productId) && selectionRecordVisible(item, context)) add(item);
  }
  // An excluded variant can be the last surviving link to a draft. Only
  // discovery may use that link, corroborated by a same-store ledger row.
  const excluded = new Map();
  if (discovery) {
    const owners = new Set(skus.filter(row => row.workspaceId === context.workspaceId && row.platformSku)
      .map(row => canonicalPlatformSku(row.platformSku)));
    for (const product of visible) {
      if (!product.platformSkc || !product.store) continue;
      for (const row of product.attributes?.excludedVariants ?? []) {
        if (!row.platformSku || owners.has(canonicalPlatformSku(row.platformSku)) || row.platformSkc && skc(row) !== skc(product)) continue;
        const key = pair({platformSku:row.platformSku, platformSkc:product.platformSkc});
        excluded.set(key, excluded.has(key) ? null : product);
      }
    }
  }
  const addSale = row => {
    if (row.workspaceId === context.workspaceId && ledgerIds.has(row.ledgerId) && batchById.get(row.batchId)?.ledgerId === row.ledgerId) {
      // A ledger can confirm the pair, never current ownership of a product variant.
      add({ platformSku:row.platformSku, platformSkc:row.platformSkc });
      const parent = excluded.size && row.platformSkc && row.platformSku && excluded.get(pair(row));
      if (parent && parent.store.trim() === String(row.store ?? '').trim()) {
        add({ platformSku:row.platformSku, platformSkc:row.platformSkc, productId:parent.id });
      }
    }
  };
  if (snapshot) snapshot.salesRows.forEach(addSale);
  else await db.salesRows.where('workspaceId').equals(context.workspaceId).each(addSale);
  // One index per trusted snapshot. A SKU with more than one parent remains
  // ambiguous even if the requested pair is itself present.
  const identities = [...byIdentity.values()];
  const parents = new Map(), productPairs = new Map();
  for (const identity of identities) {
    const sku = canonicalPlatformSku(identity.platformSku);
    if (!parents.has(sku)) parents.set(sku, new Set());
    parents.get(sku).add(skc(identity));
    if (!productPairs.has(identity.productId)) productPairs.set(identity.productId, new Set());
    productPairs.get(identity.productId).add(pair(identity));
  }
  return { products: visible, identities, ledgers, parents, productPairs, productIds };
}

// Catalog metadata can be used after durable verified receipt, even when the
// separate formal cost adoption is blocked. The original financial path keeps
// its published/request checks; this projection never adopts or writes costs.
export async function readTrustedErpCostInboxCatalogRecords(context, snapshot = null, { excludedBatchIds = new Set(), requests: providedRequests = null } = {}) {
  // A published source is projected separately. Exclude its immutable receipt
  // through the batch index before cloning its potentially large envelope.
  const query = excludedBatchIds.size
    ? db.erpCostInbox.where('batchId').noneOf([...excludedBatchIds])
    : db.erpCostInbox.where('workspaceId').equals(context.workspaceId);
  const catalogAllowed = await readErpCatalogPublicationGate(context.workspaceId);
  const inboxes = await query.filter(row => row.workspaceId === context.workspaceId && !['rejected', 'voided'].includes(row.status) && catalogAllowed(row.envelope?.batch)).toArray();
  if (!inboxes.length) return [];
  const requests = providedRequests ?? await db.erpCostRequests.where('workspaceId').equals(context.workspaceId).toArray();
  const local = await confirmedIdentities(context, snapshot);
  const requestById = new Map(requests.filter(item => item.workspaceId === context.workspaceId).map(item => [item.id, item]));
  const trustedRequests = new Map();
  const trustedRequest = request => {
    if (!trustedRequests.has(request.id)) trustedRequests.set(request.id, Boolean(request.expectedSkus?.length)
      && request.expectedSkus.every(item => {
        const parents = local.parents.get(canonicalPlatformSku(item.platformSku));
        return parents?.size === 1 && parents.has(skc(item));
      }));
    return trustedRequests.get(request.id);
  };
  const ledgerById = new Map(local.ledgers.filter(item => item.workspaceId === context.workspaceId).map(item => [item.id, item]));
  const records = [];
  for (const inbox of inboxes) {
    const request = requestById.get(inbox.requestId);
    const ledger = ledgerById.get(inbox.ledgerId);
    if (inbox.workspaceId !== context.workspaceId || !request || !ledger
      || request.ledgerId !== ledger.id || request.ledgerPeriod !== ledger.period
      || ["rejected", "voided"].includes(inbox.status) || ["cancelled", "voided"].includes(request.status)
      || !trustedRequest(request)) continue;
    try {
      const verified = validateErpCostInboxEnvelope(inbox.envelope, {
        expectedWorkspaceId: context.workspaceId, expectedLedgerId: ledger.id, expectedRequestId: request.id,
        expectedPlatformSkcs: request.platformSkcs, expectedSkus: request.expectedSkus,
      });
      if (verified.batch.batchId !== inbox.batchId || verified.deliveryId !== inbox.deliveryId) continue;
      records.push({ envelope: verified.batch, batchId: verified.batch.batchId, publishedAt: inbox.receivedAt,
        period: ledger.period, coverage: verified.batch.catalogCoverage ?? null });
    } catch { /* Keep invalid history intact but out of the trusted catalog. */ }
  }
  return records;
}

async function assertConfirmedRequest(request, context, localSnapshot = null) {
  if (request.workspaceId !== context.workspaceId) throw new Error("ERP 资料请求不属于当前工作区。");
  const local = localSnapshot ?? await confirmedIdentities(context, null, Boolean(request.discoveryTargets));
  const confirmed = new Set();
  for (const identity of request.confirmedSkus) {
    const parents = local.parents.get(canonicalPlatformSku(identity.platformSku));
    if (!parents?.has(skc(identity))) throw new Error(`平台 SKU ${identity.platformSku} 缺少本机已确认的 SKC 关系。`);
    if (parents.size > 1) throw new Error(`平台 SKU ${identity.platformSku} 的本机身份存在冲突。`);
    confirmed.add(pair(identity));
  }
  const requestedProducts = new Set(request.sourceProductIds);
  if (request.idempotencyKey?.startsWith('prestorage:')) {
    const owned = new Set(request.sourceProductIds.flatMap(id => Array.from(local.productPairs.get(id) ?? [])));
    if ([...confirmed].some(identity => !owned.has(identity))) throw new Error('预存区商品与 SKU 的对应关系已变化，请重新补取。');
  }
  if (request.sourceProductIds.some(id => !local.productIds.has(id))) throw new Error("ERP 资料请求的商品来源已失效或无权访问。");
  const targets = new Set(request.platformSkcs.map(skc));
  const sourceProducts = local.products.filter(product => requestedProducts.has(product.id));
  if (sourceProducts.some(product => !targets.has(skc(product))
    || !Array.from(local.productPairs.get(product.id) ?? []).some(key => confirmed.has(key)))) throw new Error("ERP 资料请求的商品来源与已确认身份或目标范围不匹配。");
  for (const target of request.discoveryTargets ?? []) {
    const product = sourceProducts.find(item => item.id === target.productId);
    if (!product || skc(product) !== skc(target) || product.store?.trim() !== target.store
      || discoveryPlatform(product) !== target.platform
      || request.confirmedSkus.some(row => skc(row) === skc(target) && !local.productPairs.get(product.id)?.has(pair(row)))) {
      throw new Error('同款查询的商品、平台、店铺或 SKU 归属已变化，请重新查询。');
    }
  }
  const sourceSkcs = new Set(sourceProducts.map(skc));
  if (!request.sourceRequestId && request.platformSkcs.some(target => !sourceSkcs.has(skc(target)))) throw new Error("ERP 资料请求的目标范围没有对应商品来源。");
  if (request.sourceRequestId) {
    const source = await db.erpCostRequests.get(request.sourceRequestId);
    if (!source || source.workspaceId !== context.workspaceId || source.ledgerId !== request.ledgerId || source.ledgerPeriod !== request.ledgerPeriod || request.platformSkcs.some(target => !source.platformSkcs.some(item => skc(item) === skc(target)))) throw new Error("ERP 资料请求的原核算来源或范围不匹配。");
  }
  return local;
}

export async function saveErpCatalogRequest(input) {
  const request = validateErpCatalogRequest(input), context = await getActiveMemberContext();
  return db.transaction("rw", db.settings, db.products, db.platformSkus, db.salesRows, db.importBatches, db.ledgers, db.erpCostRequests, db.auditEvents, async () => {
    const local = await assertConfirmedRequest(request, context);
    const key = requestKey(request.workspaceId, request.id), previous = await db.settings.get(key);
    if (previous && JSON.stringify(previous.request) !== JSON.stringify(request)) throw new Error("ERP 资料请求 ID 已被不同范围使用。");
    if (!previous) {
      if (request.supersedesRequestId) {
        const superseded = await db.settings.get(requestKey(request.workspaceId, request.supersedesRequestId));
        if (!superseded?.request || !sameCatalogBasis(request, validateErpCatalogRequest(superseded.request))) throw new Error("ERP 资料请求只能替代同来源、同月份和同目标的已有资料请求。");
        await db.settings.put({ ...superseded, status: "superseded", supersededBy: request.id, updatedAt: request.requestedAt });
      }
      if (request.discoveryTargets) {
        const products = new Map(local.products.map(product => [product.id, product]));
        await db.settings.bulkPut(request.discoveryTargets.map(target => ({
          key: discoveryKey(context.workspaceId, target.productId), kind: 'erp_variant_discovery', workspaceId: context.workspaceId,
          productId: target.productId, requestId: request.id, productRevision: products.get(target.productId).updatedAt,
          memberId: context.memberId, role: context.role,
        })));
      }
      await db.settings.put({ key, kind: "erp_catalog_request", workspaceId: request.workspaceId, request, status: "waiting", createdAt: request.requestedAt });
      await db.auditEvents.add({ workspaceId: request.workspaceId, objectType: "erp_catalog_request", objectId: request.id, action: "catalog_requested", actorId: context.memberId, createdAt: request.requestedAt, localOnly: true, syncState: "local_only", after: { request } });
    }
    return request;
  });
}

export async function registerCostCatalogCompanion(source) {
  const request = buildErpCatalogRequest({ id: `${source.id}-CATALOG`, workspaceId: source.workspaceId,
    ledgerId: source.ledgerId, ledgerPeriod: source.ledgerPeriod, platformSkcs: source.platformSkcs,
    confirmedSkus: source.expectedSkus, sourceRequestId: source.id, sourceProductIds: [],
    requestedAt: source.requestedAt, idempotencyKey: `cost-catalog:${source.id}` });
  await saveErpCatalogRequest(request);
  return registerErpBridgeRequest({ request, expectedSkus: request.confirmedSkus });
}

// A draft can outlive several superseded ledger imports. Establish the
// requested pairs again from the visible products, never from old price rows.
export async function requestPrestorageCatalog({ workspaceId, groups, discoverVariants = false }) {
  const context = await getActiveMemberContext();
  if (!workspaceId || context.workspaceId !== workspaceId) throw new Error('工作区已切换，请重新检查预存区。');
  const local = await confirmedIdentities(context, null, discoverVariants);
  const visible = new Map(local.products.map(product => [product.id,product]));
  const sources = new Set(), targets = new Map(), confirmed = new Map(), discoveryTargets = [];
  const byProduct = new Map();
  if (discoverVariants) for (const row of local.identities) {
    if (!row.productId) continue;
    if (!byProduct.has(row.productId)) byProduct.set(row.productId, []);
    byProduct.get(row.productId).push(row);
  }
  let skipped = 0;
  for (const group of groups) {
    const product = visible.get(group.productId);
    const valid = product?.platformSkc && group.platformSkc && skc(product) === skc(group);
    if (discoverVariants && (product?.status === 'inactive' || !product?.store?.trim() || !valid || targets.has(skc(product)))) { skipped++; continue; }
    const variants = discoverVariants ? (byProduct.get(product.id) ?? []) : group.variants ?? [];
    const before = confirmed.size;
    if (valid) for (const row of variants) {
      const platformSku = row.platformSku || row.canonicalPlatformSku;
      if (!platformSku || !row.platformSkc || row.platformSkcConflict || skc(row) !== skc(product)
        || row.productId && row.productId !== product.id) continue;
      const identity = {platformSku, platformSkc:product.platformSkc};
      if (local.parents.get(canonicalPlatformSku(platformSku))?.size !== 1
        || !local.productPairs.get(product.id)?.has(pair(identity))) continue;
      confirmed.set(pair(identity),identity);
    }
    if (confirmed.size === before) { skipped++; continue; }
    if (discoverVariants) discoveryTargets.push({ productId: product.id, store: product.store, platform: discoveryPlatform(product), platformSkc:product.platformSkc });
    sources.add(product.id);
    targets.set(skc(product),product.platformSkc);
  }
  if (!targets.size) throw new Error('当前筛选没有可确认归属的 SKU，请先核对预存商品的 SKC 和 SKU。');
  const ledgerPeriod = local.ledgers.filter(item => item.workspaceId === workspaceId).map(item=>item.period).sort().at(-1);
  if (!ledgerPeriod) throw new Error('请先在月度账本建立月份，再获取预存区档案。');
  const id = makeId('ERP-CATALOG-REQ');
  const request = buildErpCatalogRequest({id,workspaceId,ledgerId:null,ledgerPeriod,sourceRequestId:null,
    sourceProductIds:[...sources],platformSkcs:[...targets.values()],confirmedSkus:[...confirmed.values()],
    ...(discoverVariants ? { discoveryTargets, missingGroups:['directory','mappings'] } : {}),
    idempotencyKey:(discoverVariants ? 'variants:' : 'prestorage:') + id});
  await saveErpCatalogRequest(request);
  const registration = await registerErpBridgeRequest({ request, expectedSkus: request.confirmedSkus });
  if (!registration?.accepted) throw new Error('预存区档案请求尚未登记，请重试。');
  return { request, skipped };
}

export async function prepareProductArchiveCollection(task) {
  const context = await getActiveMemberContext();
  if (task?.catalogOnly) {
    const stored = await db.settings.get(requestKey(context.workspaceId, task.requestId));
    if (!stored?.request || stored.status === 'superseded' || task.workspaceId !== context.workspaceId || task.ledgerId !== null
      || stored.request.sourceRequestId || stored.request.ledgerId !== null) throw new Error('预存区范围已变化，请按当前筛选重新补取。');
    const request = validateErpCatalogRequest(stored.request);
    await assertConfirmedRequest(request,context);
    const registration = await registerErpBridgeRequest({ request, expectedSkus: request.confirmedSkus });
    if (!registration?.accepted || registration.status === 'superseded') throw new Error('档案登记已失效，请按当前筛选重新补取。');
    return;
  }
  const source = await db.erpCostRequests.get(task?.requestId);
  if (!source || source.workspaceId !== context.workspaceId || task.workspaceId !== context.workspaceId || source.ledgerId !== task.ledgerId
    || ['cancelled', 'voided'].includes(source.status)) throw new Error('商品范围已变化，请重新选择有效的采集记录。');
  const registration = await registerCostCatalogCompanion(source);
  if (registration?.accepted !== true) throw new Error('商品档案请求尚未登记，请重试。');
}

export async function requestErpProductCatalog({ platformSkcs = [], productId = null, period = null, missingGroups = ERP_CATALOG_GROUPS } = {}) {
  const context = await getActiveMemberContext(), local = await confirmedIdentities(context);
  const targets = [...new Set(platformSkcs.filter(Boolean).map(value => String(value).trim()))];
  const confirmedSkus = [...new Map(local.identities.filter(item => targets.some(target => skc(target) === skc(item))).map(item => [pair(item), { platformSku: item.platformSku, platformSkc: item.platformSkc }])).values()];
  const sourceProducts = local.products.filter(product => (productId ? product.id === productId : true) && targets.some(target => skc(target) === skc(product)));
  const sources = (await db.erpCostRequests.toArray()).filter(request => request.workspaceId === context.workspaceId && targets.every(target => request.platformSkcs.some(item => skc(target) === skc(item)))).sort((a, b) => String(b.ledgerPeriod ?? "").localeCompare(String(a.ledgerPeriod ?? "")));
  const source = sourceProducts.length ? null : sources.find(request => !period || request.ledgerPeriod === period);
  const ledgerPeriod = period || source?.ledgerPeriod || local.ledgers.filter(ledger => ledger.workspaceId === context.workspaceId).map(ledger => ledger.period).sort().at(-1);
  if (!ledgerPeriod) throw new Error("请选择资料采购截止月份；没有台账时也可按明确月份补充资料。");
  const idempotencyKey = JSON.stringify([context.workspaceId, ledgerPeriod, targets.map(skc).sort(), missingGroups.slice().sort(), source?.id ?? null, sourceProducts.map(product => product.id).sort()]);
  const activeRequests = (await db.settings.toArray()).filter(item => item.kind === "erp_catalog_request" && !item.request?.discoveryTargets && item.workspaceId === context.workspaceId && ["waiting", "retry_required", "partial", "completed"].includes(item.status));
  const existing = activeRequests.find(item => item.request.idempotencyKey === idempotencyKey && item.status !== "completed");
  const basis = { workspaceId: context.workspaceId, ledgerId: source?.ledgerId ?? null, ledgerPeriod, platformSkcs: targets, sourceRequestId: source?.id ?? null, sourceProductIds: sourceProducts.map(product => product.id) };
  const superseded = existing ? null : activeRequests.find(item => sameCatalogBasis(basis, validateErpCatalogRequest(item.request)));
  const request = existing?.request ?? buildErpCatalogRequest({ id: makeId("ERP-CATALOG-REQ"), workspaceId: context.workspaceId, ledgerId: source?.ledgerId ?? null, ledgerPeriod, platformSkcs: targets, confirmedSkus,
    sourceRequestId: source?.id ?? null, sourceProductIds: sourceProducts.map(product => product.id), missingGroups, idempotencyKey, supersedesRequestId: superseded?.request.id ?? null });
  await saveErpCatalogRequest(request);
  const registration = await registerErpBridgeRequest({ request, expectedSkus: request.confirmedSkus });
  return { request, registered: registration?.accepted === true, status: existing?.status ?? "waiting", registration };
}

// One prestorage request may span many deliveries. Promotion can exclude a
// traffic-only SKU while the next delivery is still in flight. Check the full
// original scope first, then require current ownership for every returned SKC.
// For historical evidence keep the valid parents, without rewriting receipts.
function currentPrestorageCatalog(request, catalog, local, reading) {
  const sources = new Set(request.sourceProductIds);
  const byParent = new Map();
  for (const product of local.products) {
    if (!sources.has(product.id) || !product.platformSkc) continue;
    const key = skc(product);
    byParent.set(key, byParent.has(key) ? null : local.productPairs.get(product.id));
  }
  const allowed = new Set(request.platformSkcs.map(skc));
  for (const item of request.confirmedSkus) {
    const key = skc(item), parents = local.parents.get(canonicalPlatformSku(item.platformSku));
    if (parents?.size !== 1 || !parents.has(key) || !byParent.get(key)?.has(pair(item))) allowed.delete(key);
  }
  // Do not trim an ambiguous mapping into a seemingly unique match.
  const included = key => allowed.has(skc(key));
  const blocked = new Set(catalog.rows.filter(row => !row.catalogMappings.every(included)).map(skc));
  const eligible = item => included(item) && !blocked.has(skc(item));
  const platformSkcs = catalog.query.platformSkcs.filter(eligible);
  if (platformSkcs.length === catalog.query.platformSkcs.length) return catalog;
  if (!reading || !platformSkcs.length) throw new Error('预存区商品与 SKU 的对应关系已变化，请重新补取。');
  const rows = catalog.rows.filter(eligible);
  const warehouses = new Set(rows.map(row => row.canonicalWarehouseSku));
  return { ...catalog, rows, query: { ...catalog.query, platformSkcs },
    warehouseEvidence: catalog.warehouseEvidence.filter(item => warehouses.has(item.canonicalWarehouseSku)) };
}

async function verifiedReceipt(request, envelope, context, { local, reading = false } = {}) {
  const result = validateErpCatalogInboxEnvelope(envelope, { request, expectedWorkspaceId: context.workspaceId });
  if (request.idempotencyKey.startsWith('prestorage:') && !request.sourceRequestId && !request.ledgerId
    && result.catalog.platformScopePolicy === 'ledger_platform_pair') {
    const catalog = currentPrestorageCatalog(request, result.catalog, local ?? await confirmedIdentities(context), reading);
    return { ...result, catalog, rows:catalog.rows, warehouseEvidence:catalog.warehouseEvidence, envelope:{ ...result.envelope, catalog } };
  }
  await assertConfirmedRequest(request, context, local);
  return result;
}

export async function receiveErpCatalogInboxEnvelope({ envelope } = {}) {
  const context = await getActiveMemberContext();
  return db.transaction("rw", db.settings, db.products, db.platformSkus, db.salesRows, db.importBatches, db.ledgers, db.erpCostRequests, db.auditEvents, async () => {
    const stored = await db.settings.get(requestKey(context.workspaceId, envelope?.catalog?.requestId));
    if (!stored?.request) throw new Error("ERP 资料返回没有匹配的本机请求。");
    if (stored.status === "superseded") throw new Error("ERP 资料请求已被新的补取请求替代，请使用当前请求。");
    const request = validateErpCatalogRequest(stored.request);
    const validated = await verifiedReceipt(request, envelope, context);
    const key = resultKey(context.workspaceId, validated.catalog.batchId), previous = await db.settings.get(key);
    const delivery = (await db.settings.toArray()).find(item => item.kind === "erp_catalog_result" && item.deliveryId === validated.deliveryId);
    if (delivery && delivery.key !== key) throw new Error("ERP 资料投递标识已被其它批次使用。");
    if (previous) {
      if (JSON.stringify(previous.envelope.catalog) !== JSON.stringify(validated.catalog)) throw new Error("ERP 资料批次 ID 已被不同证据使用。");
      return { id: key, deliveryId: validated.deliveryId, batchId: validated.catalog.batchId, status: previous.status, idempotent: true };
    }
    const receivedAt = new Date().toISOString();
    if (request.discoveryTargets) {
      for (const group of validated.catalog.discovery) {
        const target = request.discoveryTargets.find(item => skc(item) === skc(group));
        const marker = await db.settings.get(discoveryKey(request.workspaceId, target.productId));
        // A late receipt stays in the audit trail but can never replace a newer query.
        if (marker?.requestId === request.id && !marker.saved && (!marker.receivedAt || marker.receivedAt < validated.catalog.generatedAt)) {
          await db.settings.put({ ...marker, receivedAt: validated.catalog.generatedAt, batchId:validated.catalog.batchId });
        }
      }
    }
    await db.settings.put({ key, kind: "erp_catalog_result", workspaceId: context.workspaceId, requestId: request.id, deliveryId: validated.deliveryId, status: validated.catalog.status, envelope: validated.envelope, receivedAt });
    await db.settings.put({ ...stored, status: validated.catalog.status, receivedAt });
    await db.auditEvents.add({ workspaceId: context.workspaceId, objectType: "erp_catalog_result", objectId: key, action: "catalog_received", actorId: context.memberId, createdAt: receivedAt, localOnly: true, syncState: "local_only", after: { requestId: request.id, batchId: validated.catalog.batchId, status: validated.catalog.status } });
    return { id: key, deliveryId: validated.deliveryId, batchId: validated.catalog.batchId, status: validated.catalog.status, idempotent: false };
  });
}

export async function readTrustedErpCatalogRecords(context, snapshot = null) {
  const settings = await db.settings.toArray(), records = [];
  const catalogAllowed = await readErpCatalogPublicationGate(context.workspaceId);
  const byKey = new Map(settings.map(record => [record.key, record]));
  let local;
  for (const record of settings.filter(item => item.kind === "erp_catalog_result" && item.workspaceId === context.workspaceId)) {
    const stored = byKey.get(requestKey(context.workspaceId, record.requestId));
    if (!stored?.request || stored.request.discoveryTargets) continue;
    if (stored.request.sourceRequestId && !catalogAllowed({ requestId: stored.request.sourceRequestId, ledgerId: stored.request.ledgerId })) continue;
    try {
      local ??= await confirmedIdentities(context, snapshot);
      const request = validateErpCatalogRequest(stored.request);
      const result = await verifiedReceipt(request, record.envelope, context, { local, reading: true });
      if (result.catalog.batchId && record.key === resultKey(context.workspaceId, result.catalog.batchId)) records.push({ receivedAt:record.receivedAt, catalog:result.catalog });
    } catch { /* Preserve invalid source history but exclude it from trusted display. */ }
  }
  return records;
}
