import "fake-indexeddb/auto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { db, saveProductCatalogRecord, getProductEditorSnapshot, getSelectionPrestorageSnapshot, getSelectionReferenceSnapshot, createWorkspaceBackupPayload, restoreWorkspaceBackupPayload, createOrGetMonthlyLedger, saveErpCostRequest } from "./database";
import { saveErpCatalogRequest, receiveErpCatalogInboxEnvelope, registerCostCatalogCompanion, prepareProductArchiveCollection, requestPrestorageCatalog } from "./repositories/erpCatalogRepository";
import { buildErpCatalogRequest, buildErpCatalogInboxEnvelope, ERP_CATALOG_GROUPS } from "../domain/erpCatalogRequest";
import { buildSelectionReferenceRows, groupSelectionReferenceRows } from "../lib/selectionReferences";
import { buildErpCostRequest } from "../domain/erpCosts";
import { buildErpCostBatchEnvelope } from "../domain/erpCostBatchEnvelope";
import { buildErpCostInboxEnvelope } from "../domain/erpInboxContract";
import { syncErpCatalogPublications, readErpCatalogPublicationGate } from './repositories/erpCatalogPublicationRepository';
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

function extensionCatalogRows(records) {
  const source = resolve(process.cwd(), "../integrations/erp-assistant-extension/src");
  const policySandbox = { window: {}, URL };
  vm.runInNewContext(readFileSync(resolve(source, "result-policy.js"), "utf8"), policySandbox);
  const policy = policySandbox.window.ShopeersErpResultPolicy;
  const chrome = { runtime: { onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } }, alarms: { onAlarm: { addListener() {} } } };
  const backgroundSandbox = { __SHOPEERS_ERP_BACKGROUND_TEST__: true, chrome, URL, AbortController, crypto: { randomUUID: () => "TEST" }, setTimeout, clearTimeout };
  vm.runInNewContext(readFileSync(resolve(source, "background.js"), "utf8"), backgroundSandbox);
  const results = records.map(({ product, mappings }) => {
    const result = policy.catalogProduct(product);
    result.catalogMappings = policy.normalizeCatalogMappings(mappings, result.warehouseSku);
    result.mappings = policy.normalizeMappings(result.catalogMappings);
    return result;
  });
  return JSON.parse(JSON.stringify(backgroundSandbox.__SHOPEERS_ERP_BACKGROUND_TEST_API__.buildCatalogRows(results, ["SKC-PRODUCTION"])));
}

beforeEach(async () => { await db.delete(); await db.open(); });
afterEach(async () => { db.close(); await db.delete(); });

it("projects a verified durable cost receipt while formal adoption is blocked, without widening original scope", async () => {
  const { product } = await saveProductCatalogRecord({ draft: { name: "人工档案", platformSkc: "SKC-A", variants: [{ platformSku: "SOLD-A" }] } });
  const ledger = await createOrGetMonthlyLedger({ period: "2026-08" });
  const expectedSkus = [{ platformSku: "SOLD-A", platformSkc: "SKC-A" }];
  const request = buildErpCostRequest({ id: "COST-REQ", workspaceId: product.workspaceId, ledgerId: ledger.id, ledgerPeriod: ledger.period, platformSkcs: ["SKC-A"], expectedSkus, requestedBy: "local-user", requestedAt: "2026-09-01T00:00:00.000Z" });
  await saveErpCostRequest(request);
  const mappings = [{ ...expectedSkus[0], productName: "ERP 档案", attribute: "红色" }, { platformSku: "UNSOLD-A", platformSkc: "SKC-A", productName: "ERP 档案", attribute: "蓝色" }];
  const batch = buildErpCostBatchEnvelope({ batchId: "COST-RAW", workspaceId: product.workspaceId, ledgerId: ledger.id, requestId: request.id, platformSkcs: ["SKC-A"], expectedSkus,
    results: [{ warehouseSku: "WH-A", mappings, previewUnitCost: 3 }],
    warehouseEvidence: [{ warehouseSku: "WH-A", evidenceComplete: false, purchaseRecords: [{ recordId: "PUR-A", purchaseDate: "2026-08-10", quantity: 1, unitPrice: 3 }] }],
  });
  const envelope = buildErpCostInboxEnvelope({ batch, deliveryId: "COST-DELIVERY" });
  await db.erpCostInbox.add({ id: "INBOX-RAW", workspaceId: product.workspaceId, ledgerId: ledger.id, requestId: request.id, batchId: batch.batchId, deliveryId: envelope.deliveryId, status: "pending", receivedAt: envelope.sentAt, adoption: { status: "blocked" }, envelope });
  const editor = await getProductEditorSnapshot({ productId: product.id });
  expect(editor.draft.name).toBe("人工档案");
  expect(editor.draft.variants.map(item => item.platformSku)).toEqual(["SOLD-A", "UNSOLD-A"]);
  expect(buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).every(row => row.referenceUnitCost == null)).toBe(true);
  expect(await db.erpCostRows.count()).toBe(0);
  expect(await db.erpCostBatches.count()).toBe(0);
  expect(await db.profitLines.count()).toBe(0);
  await db.erpCostRequests.update(request.id, { platformSkcs: ["FOREIGN-SKC"] });
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toHaveLength(0);
});

async function fixture() {
  const { product } = await saveProductCatalogRecord({ draft: { name: "人工主体", platformSkc: "SKC-A", productStatus: "off_sale", imageUrl: "", store: "合成店", variants: [{ platformSku: "SOLD-A", attribute: "人工属性" }] } });
  const request = buildErpCatalogRequest({ id: "CAT-REQ", workspaceId: product.workspaceId, ledgerPeriod: "2026-08", platformSkcs: ["SKC-A"], confirmedSkus: [{ platformSku: "SOLD-A", platformSkc: "SKC-A" }], sourceProductIds: [product.id], idempotencyKey: "catalog-fixture" });
  await saveErpCatalogRequest(request);
  const rows = ["SOLD-A", "UNSOLD-A"].map(platformSku => ({ platformSku, platformSkc: "SKC-A", warehouseSku: "WH", productName: "1个蓝色星云收纳盒-FFV sh901", attribute: "平台属性", imageUrl: "", storeName: "合成店", purchaseCatalog: { purchaseProportion1688: "1-2" }, catalogMappings: [{ platformSku, platformSkc: "SKC-A", warehouseSku: "WH" }] }));
  const envelope = buildErpCatalogInboxEnvelope({ deliveryId: "CAT-DELIVERY", sentAt: "2026-09-29T00:00:00.000Z", catalog: { workspaceId: product.workspaceId, ledgerId: null, ledgerPeriod: "2026-08", requestId: request.id, batchId: "CAT-BATCH", generatedAt: "2026-09-29T00:00:00.000Z", query: { unit: "platform_skc", platformSkcs: ["SKC-A"] }, rows,
    coverage: Object.fromEntries(ERP_CATALOG_GROUPS.map(group => [group, { state: group === "images" ? "unavailable" : "complete", reasons: group === "images" ? ["image_not_provided"] : [] }])),
    warehouseEvidence: [{ warehouseSku: "WH", evidenceComplete: true, evidenceRef: "warehouse:WH", purchaseRecords: [{ recordId: "P1", warehouseSku: "WH", quantity: 4, unitPrice: 0.000001, purchaseDate: "2026-08-28", supplierName: "关联供应商", supplier1688Url: "https://detail.1688.com/offer/900000000004.html" }] }] } }, { request });
  return { product, request, envelope };
}

it('holds an older companion catalog receipt when its cost task is continued with the all-cost barrier', async () => {
  const { product, envelope } = await fixture();
  const ledger = await createOrGetMonthlyLedger({ period: '2026-08' });
  const source = buildErpCostRequest({ id: 'OLD-COST', workspaceId: product.workspaceId, ledgerId: ledger.id, ledgerPeriod: ledger.period,
    platformSkcs: ['SKC-A'], expectedSkus: [{ platformSku: 'SOLD-A', platformSkc: 'SKC-A' }], requestedBy: 'local-user', requestedAt: '2026-09-01T00:00:00Z' });
  await saveErpCostRequest(source);
  const request = buildErpCatalogRequest({ id: 'OLD-COST-CATALOG', workspaceId: product.workspaceId, ledgerId: ledger.id, ledgerPeriod: ledger.period,
    platformSkcs: ['SKC-A'], confirmedSkus: source.expectedSkus, sourceRequestId: source.id, sourceProductIds: [], idempotencyKey: 'old-companion' });
  await saveErpCatalogRequest(request);
  const received = buildErpCatalogInboxEnvelope({ deliveryId: 'OLD-COMPANION', catalog: { ...envelope.catalog, requestId: request.id, ledgerId: ledger.id } }, { request });
  await receiveErpCatalogInboxEnvelope({ envelope: received });
  const task = { taskId: 'CONTINUED', workspaceId: product.workspaceId, ledgerId: ledger.id, requestId: source.id, catalogMode: 'after_costs', status: 'running',
    batches: [{ batchId: 'B1', attemptId: 'A1', status: 'delivered', deliveryId: 'D1', adoptionReportedAt: 'now' }, { batchId: 'B2', attemptId: 'A2', status: 'pending' }] };
  await syncErpCatalogPublications({ workspaceId: product.workspaceId, tasks: [task] });
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toEqual([]);
  db.close(); await db.open();
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toEqual([]);
  Object.assign(task.batches[1], { status: 'delivered', deliveryId: 'D2', adoptionReportedAt: 'now' }); task.status = 'cost_complete';
  await syncErpCatalogPublications({ workspaceId: product.workspaceId, tasks: [task] });
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toHaveLength(2);
  task.catalogMode = 'on_demand'; task.status = 'paused';
  await syncErpCatalogPublications({ workspaceId: product.workspaceId, tasks: [task] });
  const gate = await readErpCatalogPublicationGate(product.workspaceId);
  expect(gate({ requestId: source.id, ledgerId: ledger.id, sourceMeta: { catalogPublication: {
    mode: 'after_costs', taskId: task.taskId, batchId: 'B1', attemptId: 'A1',
  } } })).toBe(false);
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toHaveLength(2);
});

describe("independent trusted catalog lifecycle", () => {
  it("recovers 56 draft scopes from visible product identities with no usable cost task, rejecting stale or mismatched variants", async () => {
    const transport = await import("../lib/erpInboxTransport");
    const spy = vi.spyOn(transport, 'registerErpBridgeRequest').mockResolvedValue({accepted:true,status:'registered'});
    try {
      const ledger = await createOrGetMonthlyLedger({period:'2026-11'});
      const products = [];
      for (let i=0; i<56; i++) {
        const variants = Array.from({ length: i<4 ? 3 : 2 }, (_,j) => ({ platformSku: `SKU-${i}-${j}` }));
        const {product} = await saveProductCatalogRecord({status:'draft',draft:{prestorage:true,name:i===1?'人工名称':'',fieldEdits:{name:i===1},platformSkc:'SKC-'+i,variants}});
        products.push(product);
      }
      const workspaceId = products[0].workspaceId;
      const rows = buildSelectionReferenceRows(await getSelectionReferenceSnapshot());
      const groups = groupSelectionReferenceRows(rows);
      expect(groups).toHaveLength(56);
      expect(rows).toHaveLength(116);
      const {request} = await requestPrestorageCatalog({workspaceId,groups});
      expect(request).toMatchObject({ledgerPeriod:ledger.period,ledgerId:null,sourceRequestId:null});
      expect(request.sourceProductIds.toSorted()).toEqual(products.map(p=>p.id).toSorted());
      expect(request.confirmedSkus).toHaveLength(116);
      const deliveries = [];
      for (let offset=0;offset<56;offset+=20) {
        const skcs=request.platformSkcs.slice(offset,offset+20);
        const rows=request.confirmedSkus.filter(row=>skcs.includes(row.platformSkc)).map(row=>{
          const mapping={...row,warehouseSku:'WH-'+row.platformSku,attribute:'银色',productName:'收纳挂钩',imageUrl:'https://images.example.invalid/hook.jpg'};
          return {...mapping,catalogMappings:[mapping],supplierName:'合成供应商',
            archive1688Links:[{type:'product',url:'https://detail.1688.com/offer/900000000004.html'}]};
        });
        const envelope=buildErpCatalogInboxEnvelope({deliveryId:'DIRECT-'+offset,catalog:{workspaceId,ledgerId:null,
          ledgerPeriod:ledger.period,requestId:request.id,batchId:'BATCH-'+offset,generatedAt:new Date().toISOString(),
          query:{unit:'platform_skc',platformSkcs:skcs},platformScopePolicy:'ledger_platform_pair',
          rows,coverage:Object.fromEntries(ERP_CATALOG_GROUPS.map(group=>[group,{state:'partial',reasons:['query_scope_subset']}])),
          warehouseEvidence:rows.map(row=>({warehouseSku:row.warehouseSku,evidenceComplete:true,purchaseRecords:[]}))}},{request});
        deliveries.push(envelope);
        await receiveErpCatalogInboxEnvelope({envelope});
      }
      const drafts=await getSelectionPrestorageSnapshot();
      expect(drafts.products.filter(product=>product.name==='收纳挂钩')).toHaveLength(55);
      expect(drafts.products.find(product=>product.id===products[1].id).name).toBe('人工名称');
      const restored=await getProductEditorSnapshot({productId:products[0].id});
      expect(restored.draft.name).toBe('收纳挂钩');
      expect(restored.draft.imageUrl).toBe('https://images.example.invalid/hook.jpg');
      const linkOnly = restored.draft.suppliers.find(item=>item.sourceLinks?.length);
      expect(linkOnly.sourceLinks[0].url).toBe('https://detail.1688.com/offer/900000000004.html');
      expect(linkOnly.supplierName).toBe('');
      expect(restored.draft.suppliers.find(item=>item.supplierName==='合成供应商').sourceLinks).toEqual([]);
      expect(restored.draft.variants).toHaveLength(3);
      expect(spy).toHaveBeenCalledWith({request,expectedSkus:request.confirmedSkus});
      const first = groups[0];
      const variants = [first.variants[0],{...first.variants[1],platformSkcConflict:true}, {...first.variants[1],productId:'OTHER'}, {...first.variants[1],platformSku:'UNBOUND'}];
      const filtered = await requestPrestorageCatalog({workspaceId,groups:[{...first,variants},{...groups[1],productId:'MISSING'}]});
      expect(filtered.skipped).toBe(1);
      expect(filtered.request.confirmedSkus).toHaveLength(1);
      expect(filtered.request.confirmedSkus[0].platformSku).toBe(first.variants[0].platformSku);
      await expect(requestPrestorageCatalog({workspaceId,groups:[{...first,variants:variants.slice(1)}]})).rejects.toThrow('没有可确认');
      await expect(requestPrestorageCatalog({workspaceId:'OTHER',groups})).rejects.toThrow('工作区');
      db.close(); await db.open();
      await prepareProductArchiveCollection({catalogOnly:true,requestId:request.id,workspaceId,ledgerId:null});
      // Model a promotion between deliveries. The next receipt is still pending
      // when a variant drops out of the second batch. Other SKCs stay usable.
      const [firstBatch,middle,last] = deliveries;
      const changed = middle.catalog.rows.find(row=>row.platformSkc !== 'SKC-1');
      const lost = await db.platformSkus.filter(s=>s.platformSku === changed.platformSku).first();
      const received = await db.settings.filter(s=>s.kind==='erp_catalog_result').toArray();
      await db.settings.delete(received.find(row=>row.deliveryId===last.deliveryId).key);
      await db.platformSkus.delete(lost.id);
      expect(await receiveErpCatalogInboxEnvelope({envelope:firstBatch})).toMatchObject({idempotent:true});
      await expect(receiveErpCatalogInboxEnvelope({envelope:middle})).rejects.toThrow('对应关系已变化');
      expect(await receiveErpCatalogInboxEnvelope({envelope:last})).toMatchObject({idempotent:false});
      expect(await receiveErpCatalogInboxEnvelope({envelope:last})).toMatchObject({idempotent:true});
      db.close(); await db.open();
      const remaining=await getSelectionPrestorageSnapshot();
      expect(remaining.products.filter(product=>product.name==='收纳挂钩')).toHaveLength(54);
      expect(remaining.products.find(product=>product.id===products[1].id).name).toBe('人工名称');
      expect(remaining.products.find(product=>product.id===lost.productId).name).not.toBe('收纳挂钩');
      // Historical evidence is intact and reappears only after exact ownership returns.
      const kept = await db.settings.get(received.find(row=>row.deliveryId===middle.deliveryId).key);
      expect(kept.envelope).toEqual(middle);
      await db.platformSkus.add(lost);
      expect((await getSelectionPrestorageSnapshot()).products.filter(p=>p.name==='收纳挂钩')).toHaveLength(55);
      expect(await db.erpCostRows.count()).toBe(0);
      expect(await db.erpCostRequests.count()).toBe(0);
    } finally { spy.mockRestore(); }
  }, 30000);
  it("carries production extension catalog output through receipt, save and reopen without inventing a platform unit conversion", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { name: "人工商品", platformSkc: "SKC-PRODUCTION", variants: [{ platformSku: "SKU-SOLD" }] } });
    const request = buildErpCatalogRequest({ id: "PRODUCTION-CAT", workspaceId: product.workspaceId, ledgerPeriod: "2026-08", platformSkcs: ["SKC-PRODUCTION"], confirmedSkus: [{ platformSku: "SKU-SOLD", platformSkc: "SKC-PRODUCTION" }], sourceProductIds: [product.id], idempotencyKey: "production-catalog" });
    await saveErpCatalogRequest(request);
    const rows = extensionCatalogRows(["SKU-SOLD", "SKU-UNSOLD", "SKU-SPLIT"].map((sku, index) => ({ product: { itemId: `WH-${index}`, tradeName: `1个蓝色商品-${index}`, picturesLinking: `https://images.example.invalid/${index}.jpg`, proportionOfGoodsPurchased1688: ["1-1", "1-2", "2-1"][index], supplierData: [{ supplierName: "来源供货方" }] }, mappings: [{ barcodeSkuid: sku, barcodeSkcid: "SKC-PRODUCTION", associatedProductId: `WH-${index}`, barcodeImageLink: `https://images.example.invalid/sku-${index}.jpg`, barcodeAttributeSet: index ? "蓝色" : "红色" }] })));
    expect(rows).toHaveLength(3);
    expect(rows.every(row => row.unitConversion === undefined && row.catalogMappings.every(mapping => mapping.unitConversion === undefined))).toBe(true);
    const envelope = buildErpCatalogInboxEnvelope({ deliveryId: "PRODUCTION-DELIVERY", catalog: { workspaceId: product.workspaceId, ledgerId: null, ledgerPeriod: "2026-08", requestId: request.id, batchId: "PRODUCTION-BATCH", generatedAt: "2026-09-30T00:00:00Z", query: { unit: "platform_skc", platformSkcs: ["SKC-PRODUCTION"] }, rows, coverage: Object.fromEntries(ERP_CATALOG_GROUPS.map(group => [group, { state: "complete" }])), warehouseEvidence: rows.map(row => ({ warehouseSku: row.warehouseSku, evidenceComplete: true, purchaseRecords: [0, 1].map(index => ({ recordId: `PUR-${row.platformSku}-${index}`, warehouseSku: row.warehouseSku, quantity: row.platformSku === "SKU-SPLIT" ? 20 : 2, unitPrice: row.platformSku === "SKU-SPLIT" ? 3 : 4, totalPrice: row.platformSku === "SKU-SPLIT" ? 60 : 8, purchaseDate: "2026-08-15", supplierName: "来源供货方", supplier1688Url: index ? "https://detail.1688.com/offer/900000000004.html" : "", purchaseCatalog: { supplierId: "ERP-SUP-1", purchaseProportion1688: row.purchaseCatalog.purchaseProportion1688 } })) })) } }, { request });
    await receiveErpCatalogInboxEnvelope({ envelope });
    const editor = await getProductEditorSnapshot({ productId: product.id });
    expect(editor.draft.variants.map(item => item.platformSku).toSorted()).toEqual(["SKU-SOLD", "SKU-SPLIT", "SKU-UNSOLD"]);
    expect(editor.draft.variants.find(item => item.platformSku === "SKU-UNSOLD")).toMatchObject({ attribute: "蓝色", imageUrl: "https://images.example.invalid/sku-1.jpg" });
    expect(editor.draft.suppliers).toHaveLength(1);
    expect(editor.draft.suppliers[0].sourceLinks).toMatchObject([{ url: "https://detail.1688.com/offer/900000000004.html" }]);
    expect(buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).find(item => item.platformSku === "SKU-UNSOLD")).toMatchObject({ referenceUnitCost: 4, referenceKind: "erp_catalog_reference", latestQuantity: 0 });
    expect(buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).find(item => item.platformSku === "SKU-SPLIT")).toMatchObject({ referenceUnitCost: 3, referenceKind: "erp_catalog_reference", latestQuantity: 0 });
    await saveProductCatalogRecord({ productId: product.id, draft: editor.draft });
    db.close(); await db.open();
    const reopened = await getProductEditorSnapshot({ productId: product.id });
    expect(reopened.draft.variants.map(item => item.platformSku).toSorted()).toEqual(["SKU-SOLD", "SKU-SPLIT", "SKU-UNSOLD"]);
    expect(reopened.draft.suppliers).toHaveLength(1);
    expect(reopened.draft.suppliers[0].sourceLinks).toMatchObject([{ url: "https://detail.1688.com/offer/900000000004.html" }]);
    expect(buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).find(item => item.platformSku === "SKU-UNSOLD").referenceUnitCost).toBe(4);
    expect(buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).find(item => item.platformSku === "SKU-SPLIT").referenceUnitCost).toBe(3);
    expect(await db.salesRows.count()).toBe(0);
    expect(await db.erpCostRows.count()).toBe(0);
  });
  it("supersedes only a matching catalog request while keeping previous evidence immutable", async () => {
    const { request, envelope } = await fixture();
    await receiveErpCatalogInboxEnvelope({ envelope });
    const previous = (await db.settings.toArray()).find(item => item.kind === "erp_catalog_result");
    const replacement = buildErpCatalogRequest({ ...request, id: "RETRY-CAT", supersedesRequestId: request.id, missingGroups: ["images"], idempotencyKey: "retry-missing-images" });
    await saveErpCatalogRequest(replacement);
    expect((await db.settings.toArray()).find(item => item.kind === "erp_catalog_request" && item.request.id === request.id).status).toBe("superseded");
    expect((await db.settings.toArray()).find(item => item.kind === "erp_catalog_result")).toEqual(previous);
    await expect(receiveErpCatalogInboxEnvelope({ envelope })).rejects.toThrow("替代");
    await expect(saveErpCatalogRequest(buildErpCatalogRequest({ ...replacement, id: "BAD-RETRY", ledgerPeriod: "2026-09" }))).rejects.toThrow("同月份");
  });
  it("receives unsold SKU evidence without sales, adoption, or finalization; preserves user fields", async () => {
    const { product, envelope } = await fixture();
    const results = await Promise.all([receiveErpCatalogInboxEnvelope({ envelope }), receiveErpCatalogInboxEnvelope({ envelope })]);
    expect(results.filter(result => result.idempotent)).toHaveLength(1);
    db.close(); await db.open();
    const snapshot = await getSelectionReferenceSnapshot();
    const rows = buildSelectionReferenceRows(snapshot);
    expect(rows.find(row => row.platformSku === "UNSOLD-A")).toMatchObject({ referenceUnitCost: 0.000001, referenceKind: "erp_catalog_reference", latestQuantity: 0 });
    const editor = await getProductEditorSnapshot({ productId: product.id });
    expect(editor.draft).toMatchObject({ name: "人工主体", productStatus: "off_sale" });
    expect(editor.draft.variants).toHaveLength(2);
    expect(editor.draft.variants[0].attribute).toBe("人工属性");
    await saveProductCatalogRecord({ productId: product.id, draft: editor.draft });
    for (const table of [db.salesRows, db.erpCostRows, db.erpCostBatches, db.erpCostInbox, db.profitLines, db.costApprovals, db.supplierOffers]) expect(await table.count()).toBe(0);
    const backup = await createWorkspaceBackupPayload();
    await db.delete(); await db.open(); await restoreWorkspaceBackupPayload(backup);
    expect((await getProductEditorSnapshot({ productId: product.id })).draft.variants).toHaveLength(2);
    expect(buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).find(row => row.platformSku === "UNSOLD-A").referenceUnitCost).toBe(0.000001);
  });

  it("requires persisted local identity and rejects a broadened request or a mutated retry", async () => {
    const { request, envelope } = await fixture();
    const foreign = buildErpCatalogRequest({ ...request, id: "UNKNOWN", platformSkcs: ["SKC-OTHER"], confirmedSkus: [{ platformSku: "OTHER", platformSkc: "SKC-OTHER" }] });
    await expect(saveErpCatalogRequest(foreign)).rejects.toThrow("缺少本机");
    await expect(receiveErpCatalogInboxEnvelope({ envelope: { ...envelope, catalog: { ...envelope.catalog, requestId: "UNKNOWN" } } })).rejects.toThrow("匹配");
    await receiveErpCatalogInboxEnvelope({ envelope });
    const mutated = structuredClone(envelope); mutated.catalog.warehouseEvidence[0].purchaseRecords[0].unitPrice = 99;
    await expect(receiveErpCatalogInboxEnvelope({ envelope: mutated })).rejects.toThrow("不同证据");
    const broad = structuredClone(envelope); broad.catalog.query.platformSkcs.push("SKC-OTHER");
    await expect(receiveErpCatalogInboxEnvelope({ envelope: broad })).rejects.toThrow("扩大");
    const stored = (await db.settings.toArray()).find(item => item.kind === "erp_catalog_request");
    await db.settings.delete(stored.key);
    expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toEqual([]);
  });
});


it("persists the cost catalog companion before registration and reuses it across restart", async () => {
  const transport = await import("../lib/erpInboxTransport");
  const { product } = await saveProductCatalogRecord({ draft: { name: "合成主体", platformSkc: "SKC-C", variants: [{ platformSku: "SKU-C" }] } });
  const ledger = await createOrGetMonthlyLedger({ period: "2026-08" });
  const source = buildErpCostRequest({ id: "COMPANION-SOURCE", workspaceId: product.workspaceId, ledgerId: ledger.id,
    ledgerPeriod: ledger.period, platformSkcs: ["SKC-C"], expectedSkus: [{ platformSku: "SKU-C", platformSkc: "SKC-C" }], requestedBy: "local-user", requestedAt: "2026-09-30T01:00:00.000Z" });
  await saveErpCostRequest(source);
  const spy = vi.spyOn(transport, "registerErpBridgeRequest").mockImplementation(async ({ request }) => {
    const persisted = await db.settings.get(`erp-catalog:request:${source.workspaceId}:${source.id}-CATALOG`);
    expect(persisted.request).toEqual(request);
    return { accepted: true, status: "registered" };
  });
  try {
    await registerCostCatalogCompanion(source);
    db.close(); await db.open();
    await prepareProductArchiveCollection({ requestId: source.id, workspaceId: source.workspaceId, ledgerId: source.ledgerId });
    await expect(prepareProductArchiveCollection({ requestId: source.id, workspaceId: "FOREIGN", ledgerId: source.ledgerId })).rejects.toThrow("范围已变化");
    expect((await db.settings.toArray()).filter(item => item.kind === "erp_catalog_request")).toHaveLength(1);
    expect((await db.auditEvents.toArray()).filter(item => item.action === "catalog_requested")).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await db.erpCostRows.count()).toBe(0);
    await expect(registerCostCatalogCompanion({ ...source, expectedSkus: [{ platformSku: "FOREIGN", platformSkc: "SKC-C" }] })).rejects.toThrow("缺少本机");
  } finally { spy.mockRestore(); }
});
