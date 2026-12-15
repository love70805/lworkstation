import { db } from '../db/clientDatabase';
import { makeId } from '../db/utils';
import { getActiveMemberContext, selectionRecordVisible } from './selectionRepository';
import { discoveryKey, requestKey, resultKey } from './erpCatalogRepository';
import { validateErpCatalogInboxEnvelope, validateErpCatalogRequest } from '../../domain/erpCatalogRequest';
import { canonicalPlatformSkc as parent, canonicalPlatformSku as sku, canonicalWarehouseSku } from '../../domain/identifiers';
import { discoveryPlatform, inspectVariantDiscovery } from '../../domain/variantDiscovery';
import { catalogProductName } from '../../domain/erpProductCatalog';

const stale = () => new Error('商品、查询结果或成员权限已变化，请重新查找同款规格。');
const tables = () => [db.settings, db.products, db.platformSkus, db.salesRows, db.importBatches, db.ledgers];

async function preview(workspaceId, ids) {
  const context = await getActiveMemberContext();
  if (context.workspaceId !== workspaceId) throw stale();
  const keys = [...new Set(ids)];
  const markers = await db.settings.bulkGet(keys.map(id => discoveryKey(workspaceId,id)));
  const loaded = markers.filter(m => m?.batchId && m.memberId === context.memberId && m.role === context.role);
  if (!loaded.length) return { groups: [], waiting:keys.length, context, loaded:[] };
  const requestIds = [...new Set(loaded.map(m=>m.requestId))];
  const batchIds = [...new Set(loaded.map(m=>m.batchId))];
  const [requests, records, products, variants, batches, ledgers] = await Promise.all([
    db.settings.bulkGet(requestIds.map(id=>requestKey(workspaceId,id))),
    db.settings.bulkGet(batchIds.map(id=>resultKey(workspaceId,id))),
    db.products.bulkGet(keys),
    db.platformSkus.where('workspaceId').equals(workspaceId).toArray(),
    db.importBatches.where('workspaceId').equals(workspaceId).toArray(),
    db.ledgers.where('workspaceId').equals(workspaceId).primaryKeys(),
  ]);
  const byProduct = new Map(products.filter(Boolean).map(p=>[p.id,p]));
  const owners = new Map(), local = new Map();
  for (const row of variants) {
    if (!row.platformSku) continue;
    const id = sku(row.platformSku);
    owners.set(id, owners.has(id) && owners.get(id) !== row.productId ? null : row.productId);
    if (!local.has(row.productId)) local.set(row.productId, []);
    local.get(row.productId).push(row);
  }
  // Validate once per receipt. Re-run the same checks inside the write transaction.
  const byRequest = new Map(requests.filter(r=>r?.request && r.status !== 'superseded').map(r=>[r.request.id,validateErpCatalogRequest(r.request)]));
  const byBatch = new Map(), candidates = new Set(), seenParents = new Map(), disputed = new Set();
  const relevant = new Set(loaded.map(marker=>marker.productId));
  for (const record of records) {
    const request = byRequest.get(record?.requestId);
    if (!request?.discoveryTargets) throw stale();
    const {catalog, deliveryId} = validateErpCatalogInboxEnvelope(record.envelope,{request,expectedWorkspaceId:workspaceId});
    if (record.deliveryId !== deliveryId || record.key !== resultKey(workspaceId,catalog.batchId)) throw stale();
    byBatch.set(catalog.batchId, catalog);
    for (const group of catalog.discovery) for (const row of group.rows) {
      const id = sku(row.platformSku), family = parent(group.platformSkc);
      if (seenParents.has(id) && seenParents.get(id)!==family) disputed.add(id);
      seenParents.set(id,family);
      candidates.add(id);
    }
  }
  for (const request of byRequest.values()) {
    const families = new Set(request.discoveryTargets.filter(t=>relevant.has(t.productId)).map(t=>parent(t.platformSkc)));
    for (const row of request.confirmedSkus) if (families.has(parent(row.platformSkc))) candidates.add(sku(row.platformSku));
  }
  const completed = new Map(batches.filter(b=>b.status==='completed' && ledgers.includes(b.ledgerId)).map(b=>[b.id,b.ledgerId]));
  const ledger = new Map();
  // Single-product lookups only need a few indexed SKU ranges. For large
  // batches use one cursor instead of seeking for every possible spelling.
  const sales = candidates.size <= 32 ? db.salesRows.where('platformSku').anyOfIgnoreCase([...candidates])
    : db.salesRows.where('workspaceId').equals(workspaceId);
  if (candidates.size) await sales.each(row => {
    if (row.workspaceId !== workspaceId || !row.platformSku || !row.ledgerId || completed.get(row.batchId)!==row.ledgerId) return;
    const id = sku(row.platformSku);
    if (!candidates.has(id)) return;
    if (!ledger.has(id)) ledger.set(id, []);
    const rows = ledger.get(id);
    if (!rows.some(r => r.platformSkc === row.platformSkc && r.store === row.store)) rows.push({platformSkc:row.platformSkc,store:row.store});
  });
  const groups = [];
  for (const marker of loaded) {
    const product = byProduct.get(marker.productId);
    const request = byRequest.get(marker.requestId);
    const target = request?.discoveryTargets.find(t=>t.productId===marker.productId);
    const catalog = byBatch.get(marker.batchId);
    if (!target || !product || !selectionRecordVisible(product,context) || product.workspaceId !== workspaceId ||
      catalog?.requestId !== request.id || marker.workspaceId !== workspaceId) throw stale();
    const skc = parent(target.platformSkc);
    const existing = local.get(product.id) ?? [];
    const registered = request.confirmedSkus.filter(item=>parent(item.platformSkc)===skc);
    const group = catalog.discovery.find(item=>parent(item.platformSkc)===skc);
    if (!group) throw stale();
    const retained = new Set((product.attributes?.excludedVariants ?? [])
      .filter(row=>row.platformSku && (!row.platformSkc || parent(row.platformSkc)===skc))
      .map(row=>sku(row.platformSku)));
    const confirmed = row => {
      const id = sku(row.platformSku);
      if (owners.has(id)) return owners.get(id)===product.id && existing.some(item=>sku(item.platformSku)===id
        && item.platformSkc && parent(item.platformSkc)===skc);
      const sales = ledger.get(id);
      return retained.has(id) && sales?.length && sales.every(s=>s.platformSkc && parent(s.platformSkc)===skc && String(s.store ?? '').trim()===target.store);
    };
    const changed = product.status==='inactive' || marker.productRevision !== product.updatedAt || product.store?.trim() !== target.store
      || discoveryPlatform(product) !== target.platform || !product.platformSkc || parent(product.platformSkc) !== skc
      || registered.some(row=>!confirmed(row));
    if (changed) {
      groups.push({ productId:product.id, platformSkc:target.platformSkc, store:target.store, stale:true, rows:[], complete:false });
      continue;
    }
    const otherParents = new Set(disputed);
    for (const item of existing) if (item.platformSkc && parent(item.platformSkc)!==skc) otherParents.add(sku(item.platformSku));
    const view = inspectVariantDiscovery({ product, target, registered, group, existing, owners, ledger, otherParents });
    groups.push({ ...view, requestId: request.id, batchId: catalog.batchId, generatedAt: catalog.generatedAt });
  }
  return {groups, waiting: keys.length - groups.length, context, byProduct, local, loaded};
}

export function readVariantDiscovery(workspaceId, productIds) {
  return db.transaction('r',tables(), async () => {
    const {groups,waiting} = await preview(workspaceId,productIds);
    return {groups,waiting};
  });
}

// Append only selected identities. Re-saving the entire product draft would
// also re-price supplier packs, remove excluded variants and touch user edits.
export async function confirmVariantDiscovery(workspaceId, selections) {
  if (!selections.length) throw new Error('请先选择要加入的规格。');
  return db.transaction('rw', [...tables(),db.supplierOffers,db.auditEvents], async () => {
    const ids = selections.map(s=>s.productId);
    if (new Set(ids).size !== ids.length) throw stale();
    const {groups,context,byProduct,local,loaded} = await preview(workspaceId,ids);
    const added = [], unique = new Set();
    for (const selection of selections) {
      const view = groups.find(g=>g.productId===selection.productId);
      const marker = loaded?.find(m=>m.productId===selection.productId);
      const chosen = [...new Set(selection.skus.map(sku))].sort();
      if (!marker || marker.batchId!==selection.batchId || marker.requestId!==selection.requestId || !chosen.length) throw stale();
      if (marker.saved && chosen.every(id=>marker.saved.includes(id))) continue;
      if (!view?.complete || view.stale || selection.updatedAt!==view.updatedAt) throw stale();
      const product = byProduct.get(view.productId);
      const now = new Date().toISOString();
      const choices = {...product.attributes?.variantChoices};
      const rows = chosen.map(id => {
        const item = view.rows.find(row=>row.id===id);
        if (!item?.selectable || unique.has(id)) throw stale();
        unique.add(id);
        choices[id] = {state:'included',source:'manual'};
        return {id:makeId('SKU'), workspaceId, productId:product.id, platformSkc:product.platformSkc,
          canonicalPlatformSkc:parent(product.platformSkc), platformSku:item.platformSku, canonicalPlatformSku:id,
          warehouseSku:item.warehouseSku, canonicalWarehouseSku:canonicalWarehouseSku(item.warehouseSku),
          attribute:item.attribute, imageUrl:item.imageUrl, sourceSku:'', color:'', swatch:'#9ca3af',
          salePrice:null, salePriceSource:null, status:product.status, createdAt:now, updatedAt:now};
      });
      const normal = view.rows.find(r=>chosen.includes(r.id) && !r.traffic);
      const updated = {...product, skuCount:(local.get(product.id)?.length ?? 0)+rows.length, updatedAt:now,
        attributes:{...product.attributes,variantChoices:choices}};
      const edits = product.attributes?.fieldEdits;
      if (normal && !edits?.name && !catalogProductName(product.name)) updated.name = catalogProductName(normal.productName);
      if (normal && !edits?.imageUrl && !product.imageUrl && normal.imageUrl) updated.imageUrl=normal.imageUrl;
      await db.platformSkus.bulkAdd(rows);
      await db.products.put(updated);
      await db.settings.put({...marker,saved:[...(marker.saved ?? []),...chosen],productRevision:now});
      await db.auditEvents.add({workspaceId,objectType:'product',objectId:product.id,action:'product_updated',actorId:context.memberId,
        createdAt:now,after:{status:updated.status,platformSkc:updated.platformSkc,platformSkuCount:updated.skuCount,
          systemSource:'erp-variant-discovery',requestId:view.requestId,batchId:view.batchId,addedSkus:chosen,
          snapshot:{product:updated,platformSkus:[...(local.get(product.id) ?? []),...rows],
            supplierOffers:await db.supplierOffers.where('productId').equals(product.id).toArray()}}});
      added.push({productId:product.id,platformSkc:product.platformSkc,variants:rows});
    }
    return added;
  });
}
