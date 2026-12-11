import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { verifyErpCatalogTransport } from "../../../tools/erp-catalog-transport.test.mjs";
import { buildErpCostRequest } from "../domain/erpCosts";
import { buildSelectionReferenceRows } from "../lib/selectionReferences";
import { syncErpCatalogPublications, readErpCatalogPublicationGate } from './repositories/erpCatalogPublicationRepository';
import { buildErpCatalogRequest } from '../domain/erpCatalogRequest';
import { saveErpCatalogRequest, receiveErpCatalogInboxEnvelope } from './repositories/erpCatalogRepository';
import { getSelectionPrestorageSnapshot, promoteSelectionPrestorageRecord, listProductCatalogRecords } from './repositories/selectionRepository';
import { createOrGetMonthlyLedger, db, getProductEditorSnapshot, getSelectionReferenceSnapshot, receiveErpCostInboxEnvelope, saveErpCostRequest, saveProductCatalogRecord, setActiveMemberContext, voidPublishedErpCostBatch } from "./database";

beforeEach(async () => { await db.delete(); await db.open(); await setActiveMemberContext({ workspaceId: "workspace-default" }); });
afterEach(async () => { db.close(); await db.delete(); });

async function nativeCatalogDelivery(options = {}) {
  const ledger = await createOrGetMonthlyLedger({ period: "2026-09" });
  const expectedSkus = options.expectedSkus || [{ platformSku: "SKU-RED", platformSkc: "SKC-CATALOG" }];
  const request = buildErpCostRequest({ id: "REQ-NATIVE-CATALOG", workspaceId: ledger.workspaceId, ledgerId: ledger.id, platformSkcs: ["SKC-CATALOG"], expectedSkus, requestedAt: "2026-09-20T10:00:00.000Z", requestedBy: "catalog-test" });
  await saveErpCostRequest(request);
  // The ledger supplies only cost scope, with no product name, image or attribute.
  await db.salesRows.add({ workspaceId: ledger.workspaceId, ledgerId: ledger.id, batchId: "IMPORT-COST-SCOPE", platformSku: "SKU-RED", platformSkc: "SKC-CATALOG", store: "隔离测试店铺", quantity: 1, amount: 30 });
  if (expectedSkus.some(item => item.platformSku === 'SKU-BLUE')) await db.salesRows.add({ workspaceId: ledger.workspaceId, ledgerId: ledger.id, batchId: "IMPORT-COST-SCOPE", platformSku: "SKU-BLUE", platformSkc: "SKC-CATALOG", store: "隔离测试店铺", quantity: 2, amount: 40 });
  if (expectedSkus.some(item => item.platformSku === 'SKU-MISSING')) await db.salesRows.add({ workspaceId: ledger.workspaceId, ledgerId: ledger.id, batchId: "IMPORT-COST-SCOPE", platformSku: "SKU-MISSING", platformSkc: "SKC-CATALOG", store: "隔离测试店铺", quantity: 1, amount: 50 });
  const { batch, envelope, catalogEnvelope } = await verifyErpCatalogTransport({ workspaceId: ledger.workspaceId, ledgerId: ledger.id, requestId: request.id, expectedSkus, includeConflict: false, ...options });
  return { ledger, request, batch, envelope, catalogEnvelope };
}

it('uses an adopted cost-only receipt for the same shop SKU in prestorage and after promotion', async () => {
  const expectedSkus = ['SKU-RED','SKU-BLUE'].map(platformSku => ({platformSku,platformSkc:'SKC-CATALOG'}));
  const { ledger, envelope } = await nativeCatalogDelivery({legacyScope:false, expectedSkus});
  const { workspaceId } = ledger;
  const store = '隔离测试店铺';
  const { product } = await saveProductCatalogRecord({status:'draft', draft:{
    name:'合成商品', platformSkc:'SKC-CATALOG', store, productStatus:'observing', prestorage:true,
    imageUrl:'https://example.com/photo', sourceUrl:'https://example.com/source',
    variants:[{platformSku:'SKU-RED',attribute:'红色'},{platformSku:'SKU-BLUE',attribute:'蓝色'}],
  }});
  await db.importBatches.add({id:'IMPORT-COST-SCOPE',workspaceId,ledgerId:ledger.id,store,status:'completed'});
  await db.salesRows.where('ledgerId').equals(ledger.id).modify(row => {
    row.amount = 5.19 * row.quantity;
    row.amountExact = String(row.amount);
    row.unitPriceRaw = '5.19';
    row.quantityExact = String(row.quantity);
    row.rawAddedAt = '2026-09-10 12:00:00';
    row.sourceRow = row.platformSku === 'SKU-RED' ? 2 : 3;
  });
  await db.ledgers.update(ledger.id, {warehouseRate:0.80});
  const receipt = await receiveErpCostInboxEnvelope({envelope, receivedVia:'isolated-prestorage'});
  expect(receipt.status, receipt.adoptionError).toBe('applied');
  const snapshot = await getSelectionPrestorageSnapshot();
  const row = snapshot.rows.find(item => item.platformSku === 'SKU-RED');
  expect(row).toMatchObject({referenceKind:'adopted_erp',referenceUnitCost:5,referenceUnitProfit:-0.61,
    referenceStore:store, referencePeriod:'2026-09', catalogSalePrice:5.19});
  expect(snapshot.products.find(item => item.id === product.id)?.readiness.ready).toBe(true);
  const originalCosts = await db.erpCostRows.toArray();
  const outcome = await promoteSelectionPrestorageRecord({productId:product.id,expectedWorkspaceId:workspaceId});
  expect(outcome.product.status).toBe('active');
  const catalog = (await listProductCatalogRecords()).find(item => item.id === product.id);
  expect(catalog.skuReferences.find(item => item.platformSku === 'SKU-RED')).toMatchObject({unitCost:5, salePrice:5.19, referenceUnitProfit:-0.61});
  expect(await db.erpCostRows.toArray()).toEqual(originalCosts);
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toEqual([]);
  await voidPublishedErpCostBatch({inboxId:receipt.id, reason:'隔离测试撤回'});
  const after = await getSelectionPrestorageSnapshot();
  expect(after.rows.find(item => item.platformSku === 'SKU-RED')?.referenceUnitCost).toBeNull();
  expect((await db.products.get(product.id)).status).toBe('active');
});

it('adopts current cost-only receipts without product projection until a separate manual catalog receipt arrives', async () => {
  const { envelope, ledger, request, catalogEnvelope } = await nativeCatalogDelivery({ legacyScope: false,
    expectedSkus: [{ platformSku: 'SKU-RED', platformSkc: 'SKC-CATALOG' }, { platformSku: 'SKU-BLUE', platformSkc: 'SKC-CATALOG' }] });
  expect(envelope.batch.sourceMeta.catalogPublication.mode).toBe('on_demand');
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: 'isolated-cost-only' });
  expect(receipt.status, receipt.adoptionError).toBe('applied');
  const financialBefore = await db.erpCostRows.toArray();
  expect(financialBefore[0].unitCost).toBe(5);
  const binding = envelope.batch.sourceMeta.catalogPublication;
  await syncErpCatalogPublications({ workspaceId: ledger.workspaceId, tasks: [{ ...binding, catalogMode: 'on_demand',
    workspaceId: ledger.workspaceId, ledgerId: ledger.id, requestId: request.id, status: 'cost_complete',
    batches: [{ batchId: binding.batchId, attemptId: binding.attemptId, status: 'delivered', deliveryId: envelope.deliveryId, adoptionReportedAt: 'now' }] }] });
  db.close(); await db.open();
  const costOnly = await getSelectionReferenceSnapshot();
  expect(costOnly.erpCatalogRows).toEqual([]);
  expect(costOnly.erpCatalogReferences).toEqual([]);
  expect(costOnly.erpCosts.every(row => row.catalogEligible === false)).toBe(true);
  expect((await getProductEditorSnapshot({ platformSku: 'SKU-RED', platformSkc: 'SKC-CATALOG' })).draft.imageUrl).toBe('');
  expect(await db.products.count()).toBe(0);

  await db.importBatches.add({ id: 'IMPORT-COST-SCOPE', workspaceId: ledger.workspaceId, ledgerId: ledger.id, status: 'completed' });
  const catalogRequest = buildErpCatalogRequest({ id: `${request.id}-CATALOG`, workspaceId: ledger.workspaceId, ledgerId: ledger.id,
    ledgerPeriod: ledger.period, platformSkcs: request.platformSkcs, confirmedSkus: request.expectedSkus,
    sourceRequestId: request.id, idempotencyKey: 'explicit-manual-catalog' });
  await saveErpCatalogRequest(catalogRequest);
  await receiveErpCatalogInboxEnvelope({ envelope: catalogEnvelope });
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toHaveLength(2);
  const manualDraft = (await getProductEditorSnapshot({ platformSku: 'SKU-RED', platformSkc: 'SKC-CATALOG' })).draft;
  expect(manualDraft.imageUrl).toBe('https://images.example.invalid/1688-blue.jpg');
  expect(manualDraft.variants.map(row => row.platformSku).sort()).toEqual(['SKU-BLUE', 'SKU-RED']);
  expect(await db.erpCostRows.toArray()).toEqual(financialBefore);
}, 20000);

it('stages received and published metadata across reopen until every cost batch calculation settles', async () => {
  const { envelope, ledger, request } = await nativeCatalogDelivery();
  const binding = { mode: 'after_costs', taskId: 'STAGED-TASK', batchId: 'COST-1', attemptId: 'ATTEMPT-1' };
  envelope.batch.sourceMeta.catalogPublication = binding;
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: 'isolated-staging-test' });
  expect(receipt.status, receipt.adoptionError).toBe('applied');
  const financialBefore = await db.erpCostRows.toArray();
  expect(financialBefore[0].unitCost).toBe(5);
  const task = { taskId: binding.taskId, workspaceId: ledger.workspaceId, ledgerId: ledger.id, requestId: request.id,
    catalogMode: 'after_costs', status: 'running', batches: [
      { batchId: 'COST-1', attemptId: 'ATTEMPT-1', status: 'delivered', deliveryId: envelope.deliveryId, adoptionReportedAt: '2026-10-22T00:00:00Z' },
      { batchId: 'COST-2', attemptId: 'ATTEMPT-2', status: 'running' },
    ] };
  const sync = () => syncErpCatalogPublications({ workspaceId: ledger.workspaceId, tasks: [task] });
  await sync();
  expect((await readErpCatalogPublicationGate(ledger.workspaceId))({ requestId: request.id, ledgerId: ledger.id })).toBe(false);
  db.close(); await db.open();
  for (const batch of [task.batches[1], { ...task.batches[1], status: 'delivered', deliveryId: 'DEL-2' }]) {
    task.batches[1] = batch; await sync();
    const snapshot = await getSelectionReferenceSnapshot();
    expect(snapshot.erpCatalogRows).toEqual([]);
    expect(snapshot.erpCatalogReferences).toEqual([]);
    expect(snapshot.erpCosts.every(row => row.catalogEligible === false)).toBe(true);
    expect((await getProductEditorSnapshot({ platformSku: 'SKU-RED', platformSkc: 'SKC-CATALOG' })).draft.imageUrl).toBe('');
  }
  task.status = 'cost_complete'; task.batches[1].adoptionReportedAt = '2026-10-22T00:01:00Z';
  await sync();
  expect((await readErpCatalogPublicationGate(ledger.workspaceId))({ requestId: request.id, ledgerId: ledger.id })).toBe(true);
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toHaveLength(2);
  expect((await getProductEditorSnapshot({ platformSku: 'SKU-RED', platformSkc: 'SKC-CATALOG' })).draft.name).toBe('ERP 合成商品');
  expect(await db.erpCostRows.toArray()).toEqual(financialBefore);
  task.batches[0].attemptId = 'RETRY-ATTEMPT'; delete task.batches[0].adoptionReportedAt;
  await sync();
  expect((await getSelectionReferenceSnapshot()).erpCatalogRows).toEqual([]);
}, 20000);

it('preserves historical broad-scope deliveries through cancellation, persisted reopen and formal/reference selection', async () => {
  const { envelope } = await nativeCatalogDelivery({ includeCancelled: true });
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: 'isolated-cancelled-status-test' });
  expect(receipt.status, receipt.adoptionError).toBe('applied');
  db.close(); await db.open();
  const evidence = (await db.erpCostBatches.toArray())[0].sourceContract.warehouseEvidence;
  const storedContract = (await db.erpCostBatches.toArray())[0].sourceContract;
  expect(storedContract.sourceMeta.exclusionStats.find(row => row.purchaseOrderId === 'PO-CANCELLED')).toMatchObject({ purchaseOrderStatus1688: 4, exclusionReasons: 'cancelled_or_closed' });
  expect(storedContract.sourceMeta).toMatchObject({ purchaseHistoryScope: 'complete_target_history', historyQueryRange: '0', historyTargetSku: 'SKC-CATALOG' });
  for (const warehouseSku of ['WH-CATALOG', 'WH-BLUE']) {
    const warehouse = evidence.find(row => row.warehouseSku === warehouseSku);
    expect(warehouse.excludedRecords.find(row => row.recordId === 'CANCELLED-' + warehouseSku)).toMatchObject({ eligible: false, exclusionReasons: ['cancelled_or_closed'], statusFields: { purchaseOrderStatus1688: '4' } });
    expect(warehouse.purchaseRecords[0].statusFields).toMatchObject({ purchaseStatus: 4, paymentStatus: 4, purchaseOrderStatus1688: 2 });
  }
  expect((await db.erpCostRows.toArray())[0].unitCost).toBe(5);
  const editor = await getProductEditorSnapshot({ platformSku: 'SKU-BLUE', platformSkc: 'SKC-CATALOG' });
  await saveProductCatalogRecord({ draft: editor.draft });
  const references = buildSelectionReferenceRows(await getSelectionReferenceSnapshot());
  expect(references.find(row => row.platformSku === 'SKU-BLUE')).toMatchObject({ referenceUnitCost: 5, referenceKind: 'erp_catalog_reference', latestQuantity: 0 });
}, 20000);

it("parses verified purchase field shapes through the actual extension, inbox, persistence, reopening and explicit cross-warehouse catalog save", async () => {
  const { ledger, request, batch, envelope } = await nativeCatalogDelivery();
  expect(batch.rows).toHaveLength(2);
  expect(batch.rows.find(row => row.platformSku === "SKU-BLUE").ledgerScopeRole).toBe("auxiliary");
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: "isolated-native-field-test" });
  expect(receipt.status, receipt.adoptionError).toBe("applied");
  const formalRows = await db.erpCostRows.toArray();
  expect(formalRows).toHaveLength(1);
  expect(formalRows[0]).toMatchObject({ platformSku: "SKU-RED", unitCost: 5, purchaseCatalog: { purchaseOrderDetailId: "DETAIL-NEW", lineNumber: "0", purchaseProportion1688: "1-2" } });
  const storedBatch = (await db.erpCostBatches.toArray())[0];
  expect(storedBatch.sourceContract.catalogRows.map(row => row.platformSku).sort()).toEqual(["SKU-BLUE", "SKU-RED"]);
  expect(storedBatch.sourceContract.catalogRows.every(row => row.unitCost === undefined && row.quantity === undefined)).toBe(true);
  db.close(); await db.open();
  const editor = await getProductEditorSnapshot({ platformSku: "SKU-BLUE", platformSkc: "SKC-CATALOG" });
  expect(editor.draft).toMatchObject({ name: "ERP 合成商品", imageUrl: "https://images.example.invalid/1688-blue.jpg" });
  expect(editor.draft.variants.map(variant => [variant.platformSku, variant.warehouseSku, variant.imageUrl]).sort()).toEqual([
    ["SKU-BLUE", "WH-BLUE", "https://images.example.invalid/1688-blue.jpg"],
    ["SKU-RED", "WH-CATALOG", "https://images.example.invalid/catalog-red.jpg"],
  ]);
  expect(editor.draft.variants.every(variant => variant.attribute === "" && variant.purchaseUnitPrice === "" && Number(variant.unitsPerPack) === 1)).toBe(true);
  expect(editor.prefill.purchases).toHaveLength(4);
  expect(editor.prefill.sources).toHaveLength(2);
  expect(editor.prefill.sources.every(source => source.imageUrl)).toBe(true);
  const nativeBlue = editor.prefill.purchases.find(item => item.source.recordId === "DETAIL-BLUE");
  expect(nativeBlue).toMatchObject({ platformSkus: ["SKU-BLUE"], purchaseCatalog: { purchaseSpecificationAndModel1688: "采购蓝色规格(仅参考)", purchaseProportion1688: "2-1" } });
  const blueSupplier = editor.draft.suppliers.find(supplier => supplier.sourceUrl.endsWith("900000000006.html"));
  // One stable ERP supplier ID owns both branches, even when its purchase
  // records use different 1688 product links. Keep those links as evidence.
  expect(editor.draft.suppliers).toHaveLength(1);
  expect(blueSupplier.stableSupplierId).toBe("SUPPLIER-SYNTHETIC-A");
  expect(blueSupplier.variants.map(variant => variant.platformSku).sort()).toEqual(["SKU-BLUE", "SKU-RED"]);
  expect(blueSupplier.sourceLinks.map(link => link.url)).toContain("https://detail.1688.com/offer/900000000006.html");
  expect(blueSupplier.sourceLinks.length).toBeGreaterThan(1);
  const financialSnapshot = async () => ({ erpRows: await db.erpCostRows.toArray(), erpBatches: await db.erpCostBatches.toArray(), ledgers: await db.ledgers.toArray(), sales: await db.salesRows.toArray(), profits: await db.profitLines.toArray(), approvals: await db.costApprovals.toArray() });
  // Catalog save can happen even while its source monthly ledger is finalized.
  await db.ledgers.update(ledger.id, { status: "finalized", finalizedAt: "2026-09-28T00:00:00.000Z" });
  const financialBefore = await financialSnapshot();
  const { product } = await saveProductCatalogRecord({ draft: editor.draft });
  expect(await db.platformSkus.count()).toBe(2);
  expect(await db.supplierOffers.count()).toBe(0);
  expect(await financialSnapshot()).toEqual(financialBefore);
  const references = buildSelectionReferenceRows(await getSelectionReferenceSnapshot());
  expect(references.find(row => row.platformSku === "SKU-BLUE")).toMatchObject({ productId: product.id, referenceUnitCost: 5, referenceKind: "erp_catalog_reference", latestQuantity: 0 });
  const reopened = await getProductEditorSnapshot({ productId: product.id });
  expect(reopened.prefill.purchases).toHaveLength(4);
  const offersBefore = await db.supplierOffers.toArray();
  await saveProductCatalogRecord({ productId: product.id, draft: reopened.draft });
  expect(await db.supplierOffers.toArray()).toEqual(offersBefore);
  expect(await financialSnapshot()).toEqual(financialBefore);
  // Later ERP drafts still preserve explicit manual product/SKU values.
  reopened.draft.name = "人工商品名";
  reopened.draft.imageUrl = "https://images.example.invalid/manual.jpg";
  reopened.draft.variants.find(variant => variant.platformSku === "SKU-RED").attribute = "人工平台属性";
  await saveProductCatalogRecord({ productId: product.id, draft: reopened.draft });
  const manual = await getProductEditorSnapshot({ productId: product.id });
  expect(manual.draft).toMatchObject({ name: "人工商品名", imageUrl: "https://images.example.invalid/manual.jpg" });
  expect(manual.draft.variants.find(variant => variant.platformSku === "SKU-RED").attribute).toBe("人工平台属性");
  expect(await financialSnapshot()).toEqual(financialBefore);
}, 20000);

it("stops automatic catalog prefill from withdrawn batches while retaining their financial history", async () => {
  const { envelope } = await nativeCatalogDelivery();
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: "isolated-withdrawal-test" });
  expect(receipt.status, receipt.adoptionError).toBe("applied");
  expect((await getProductEditorSnapshot({ platformSku: "SKU-BLUE" })).draft.variants).toHaveLength(2);
  const history = await db.erpCostRows.toArray();
  await voidPublishedErpCostBatch({ inboxId: receipt.id, reason: "隔离测试撤回" });
  db.close(); await db.open();
  const snapshot = await getSelectionReferenceSnapshot();
  expect(snapshot.erpCosts).toHaveLength(1);
  expect(snapshot.erpCosts[0].catalogEligible).toBe(false);
  expect(snapshot.erpCatalogRows).toEqual([]);
  expect(buildSelectionReferenceRows(snapshot).some(row => row.platformSku === "SKU-BLUE")).toBe(false);
  for (const platformSku of ["SKU-RED", "SKU-BLUE"]) {
    const editor = await getProductEditorSnapshot({ platformSku });
    expect(editor.draft).toMatchObject({ name: "", imageUrl: "", platformSkc: "" });
    expect(editor.prefill.sources).toEqual([]);
    expect(editor.prefill.purchases).toEqual([]);
  }
  expect(await db.erpCostRows.toArray()).toEqual(history);
  expect(await db.products.count()).toBe(0);
}, 20000);

it("rejects catalog rows with foreign parent scope and validates the stored request before using a published batch", async () => {
  const { ledger, request, envelope } = await nativeCatalogDelivery();
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: "isolated-scope-test" });
  expect(receipt.status, receipt.adoptionError).toBe("applied");
  const batch = (await db.erpCostBatches.toArray())[0];
  const originalRows = batch.sourceContract.catalogRows;
  const extras = [
    { platformSku: "WRONG-LEDGER", ledgerId: "foreign-ledger" },
    { platformSku: "WRONG-BATCH", batchId: "foreign-batch" },
    { platformSku: "WRONG-WORKSPACE", workspaceId: "foreign-workspace" },
    { platformSku: "OUTSIDE-REQUEST", platformSkc: "SKC-OUTSIDE", catalogQuerySkcs: ["SKC-OUTSIDE"], catalogMappings: [] },
  ].map(override => ({ ...originalRows[1], ...override }));
  await db.erpCostBatches.put({ ...batch, sourceContract: { ...batch.sourceContract, catalogRows: [...originalRows, ...extras] } });
  const snapshot = await getSelectionReferenceSnapshot();
  expect(snapshot.erpCatalogRows.map(row => row.platformSku).sort()).toEqual(["SKU-BLUE", "SKU-RED"]);
  expect(buildSelectionReferenceRows(snapshot).map(row => row.platformSku).sort()).toEqual(["SKU-BLUE", "SKU-RED"]);
  const recordedRequest = await db.erpCostRequests.get(request.id);
  for (const override of [{ workspaceId: "foreign-workspace" }, { ledgerId: "foreign-ledger" }, { platformSkcs: [{ platformSkc: "SKC-OUTSIDE" }] }]) {
    await db.erpCostRequests.put({ ...recordedRequest, ...override });
    const invalid = await getSelectionReferenceSnapshot();
    expect(invalid.erpCatalogRows).toEqual([]);
    expect(invalid.erpCosts[0].catalogEligible).toBe(false);
    expect((await getProductEditorSnapshot({ platformSku: "SKU-BLUE" })).draft.name).toBe("");
  }
  await db.erpCostRequests.put(recordedRequest);
  const costRow = (await db.erpCostRows.toArray())[0];
  await db.erpCostRows.update(costRow.id, { ledgerId: "foreign-ledger" });
  expect((await getSelectionReferenceSnapshot()).erpCosts[0].catalogEligible).toBe(false);
  expect((await db.ledgers.get(ledger.id)).workspaceId).toBe(ledger.workspaceId);
}, 20000);

it("preserves auxiliary warehouse mapping failures without blocking the healthy expected cost", async () => {
  const { envelope } = await nativeCatalogDelivery();
  const evidence = envelope.batch.warehouseEvidence.find(item => item.warehouseSku === "WH-BLUE");
  evidence.sourceWarnings = ["mapping_failure:isolated_auxiliary_warehouse"];
  evidence.evidenceComplete = false;
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: "isolated-mapping-warning-test" });
  expect(receipt.status, receipt.adoptionError).toBe("applied");
  expect(await db.erpCostRows.toArray()).toMatchObject([{ platformSku: "SKU-RED", unitCost: 5 }]);
  const snapshot = await getSelectionReferenceSnapshot();
  expect(snapshot.erpCatalogRows.find(row => row.platformSku === "SKU-BLUE").sourceWarnings).toContain("mapping_failure:isolated_auxiliary_warehouse");
  expect(buildSelectionReferenceRows(snapshot).map(row => row.platformSku)).toEqual(["SKU-RED"]);
  const editor = await getProductEditorSnapshot({ platformSku: "SKU-RED" });
  expect(editor.draft.variants.map(row => row.platformSku)).toEqual(["SKU-RED"]);
  expect(editor.prefill.purchases).toHaveLength(3);
  expect(editor.prefill.purchases.every(row => row.warehouseSku === "WH-CATALOG")).toBe(true);
  expect(await db.products.count()).toBe(0);
}, 20000);

it('persists exact platform scope through the current extension, inbox, adoption and reopening', async () => {
  const expectedSkus = ['RED', 'BLUE'].map(id => ({ platformSku: 'SKU-' + id, platformSkc: 'SKC-CATALOG' }));
  const { envelope } = await nativeCatalogDelivery({ legacyScope: false, expectedSkus });
  expect(envelope.batch.sourceMeta.platformScopePolicy).toBe('ledger_platform_pair');
  expect(envelope.batch.rows.map(row => row.platformSku).sort()).toEqual(['SKU-BLUE', 'SKU-RED']);
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: 'isolated-exact-platform-test' });
  expect(receipt.status, receipt.adoptionError).toBe('applied');
  db.close(); await db.open();
  expect((await db.erpCostBatches.toArray())[0].sourceContract.sourceMeta.platformScopePolicy).toBe('ledger_platform_pair');
  expect((await db.erpCostRows.toArray()).map(row => [row.platformSku, row.unitCost]).sort()).toEqual([['SKU-BLUE', 5], ['SKU-RED', 5]]);
}, 20000);

it('keeps a missing used pair unresolved while adopting other complete exact targets', async () => {
  const expectedSkus = ['RED', 'BLUE', 'MISSING'].map(id => ({ platformSku: 'SKU-' + id, platformSkc: 'SKC-CATALOG' }));
  const { envelope } = await nativeCatalogDelivery({ legacyScope: false, expectedSkus });
  expect(envelope.batch.sourceMeta.mappingFailures).toContainEqual(expect.objectContaining({ platformSku: 'SKU-MISSING', platformSkc: 'SKC-CATALOG' }));
  const receipt = await receiveErpCostInboxEnvelope({ envelope, receivedVia: 'isolated-exact-missing-test' });
  expect(receipt.adoptionError).toBeUndefined();
  expect(receipt.adoption.summary).toMatchObject({ adoptedCount: 2, evidenceIncompleteCount: 1, remainingCount: 1 });
  expect((await db.erpCostRows.toArray()).map(row => row.platformSku).sort()).toEqual(['SKU-BLUE', 'SKU-RED']);
}, 20000);
