import "fake-indexeddb/auto";
import { REPORT_FORMULA_VERSION } from "../domain/profitReports";
import { adoptZeroDispatch } from "../testFixtures/reportWorkflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOrGetMonthlyLedger,
  createWorkspaceBackupPayload,
  db,
  DEFAULT_WORKSPACE_ID,
  deleteMonthlyLedger,
  finalizeMonthlyLedger,
  getLatestLedgerCosts,
  getLedgerSnapshot,
  markErpCostInboxStatus,
  receiveErpCostInboxEnvelope,
  rejectErpCostInboxBatches,
  selectProfitAuditActor,
  saveErpCostRequest,
  saveManualCostOverride,
  revokeManualCostOverride,
  savePublishedErpCostBatch,
  setActiveMemberContext,
  voidPublishedErpCostBatch,
} from "./database";
import { buildErpCostRequest, reconcileErpCostRows } from "../domain/erpCosts";
import { ERP_COST_RESOLUTION_VERSION } from "../domain/erpCostResolution";
import { buildErpCostBatchEnvelope, validateErpCostBatchEnvelope } from "../domain/erpCostBatchEnvelope";
import { buildErpCostInboxEnvelope, parseErpInboxMessage } from "../domain/erpInboxContract";
import { calculateExactProfitLine, PROFIT_FORMULA_VERSION } from "../domain/profitCalculations";
import { resolveFormalCostDecision } from "../domain/costPolicy";
import { savedProfitRows, savedProfitSummary, buildProfitExportRows } from "../lib/profitPrecision";
import { buildSyncEnvelope } from "../domain/syncEnvelope";
import { buildSyncPostgresPlan } from "../domain/syncPostgresPlan";
import { describeEvidenceIssues } from "../lib/costMatching";

const period = "2026-08";

it("keeps purchase totals through source validation, publication, reopening and profit calculation", async () => {
  const { ledger, request } = await context();
  const purchaseRecords = [{ ...record("TOTAL", 2.4, 12), amountBasis: "purchase_total", totalPrice: 36, purchaseUnitPrice: 2.4, serviceUnitPrice: 0.6 }];
  const source = sourceEnvelope({ ledger, request, purchaseRecords });
  const before = structuredClone(source);
  await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation: reconcile({ purchaseRecords }), sourceEnvelope: source });
  db.close(); await db.open();
  const saved = (await getLatestLedgerCosts(ledger.id))[0];
  expect(saved).toMatchObject({ unitCost: 3, totalQuantity: 12, totalPrice: 36 });
  expect(saved.costDecision.selectedRecords[0]).toMatchObject({ unitPrice: 3, totalPrice: 36, purchaseUnitPrice: 2.4, serviceUnitPrice: 0.6, amountBasis: "purchase_total" });
  const decision = resolveFormalCostDecision({ period, platformSku: "SKU-AUDIT", erpCost: saved });
  expect(calculateExactProfitLine({ quantity: 5, revenue: 50, warehouseRate: 0, costDecision: decision })).toMatchObject({ purchaseCost: 15, profit: 35 });
  expect(source).toEqual(before);
});

it("adopts a fresh total-based request while preserving legacy evidence, manual cost and exported reports", async () => {
  const { ledger, request } = await context();
  const store = "合成重采店铺";
  await setActiveMemberContext({ workspaceId: ledger.workspaceId, memberId: "recollect-test", role: "finance" });
  await db.salesRows.add({ ledgerId: ledger.id, workspaceId: ledger.workspaceId, store, platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", quantity: 5, amount: 50 });
  const oldSource = sourceEnvelope({ ledger, request, purchaseRecords: [record("OLD", 2.4, 12)] });
  const oldReceipt = await receiveErpCostInboxEnvelope({ envelope: buildErpCostInboxEnvelope({ batch: oldSource, deliveryId: "LEGACY-DELIVERY" }), receivedVia: "test" });
  expect(oldReceipt.status).toBe("applied");
  const oldRows = await db.erpCostRows.toArray();
  expect((await getLatestLedgerCosts(ledger.id))[0].unitCost).toBe(2.4);
  await adoptZeroDispatch(ledger.id);
  await finalizeMonthlyLedger({ ledgerId: ledger.id });
  const reports = await db.profitReports.toArray(), reportLines = await db.profitReportLines.toArray();
  const manual = await saveManualCostOverride({ ledgerId: ledger.id, store, platformSku: "SKU-AUDIT", unitCost: 0, reason: "合成零值更正" });
  const savedManual = await db.costApprovals.get(manual.id);
  const freshRequest = { ...request, id: "FRESH-TOTAL-REQUEST", supersedesRequestId: request.id, requestedAt: "2026-08-13T08:00:00Z" };
  await saveErpCostRequest(freshRequest);
  const freshSource = sourceEnvelope({ ledger, request: freshRequest, purchaseRecords: [{ ...record("NEW", 2.4, 12), amountBasis: "purchase_total", totalPrice: 36, purchaseUnitPrice: 2.4, serviceUnitPrice: 0.6 }] });
  freshSource.generatedAt = "2026-08-13T08:15:00Z";
  const receipt = await receiveErpCostInboxEnvelope({ envelope: buildErpCostInboxEnvelope({ batch: freshSource, deliveryId: "TOTAL-DELIVERY" }), receivedVia: "test" });
  expect(receipt.status, receipt.adoptionError).toBe("applied");
  db.close(); await db.open();
  const cost = (await getLatestLedgerCosts(ledger.id))[0];
  expect(cost.unitCost).toBe(3);
  expect(await db.erpCostRows.get(oldRows[0].id)).toEqual(oldRows[0]);
  expect(await db.costApprovals.get(manual.id)).toEqual(savedManual);
  const scope = { workspaceId: ledger.workspaceId, ledgerId: ledger.id, store, period, platformSku: "SKU-AUDIT", erpCost: cost };
  expect(resolveFormalCostDecision({ ...scope, manualOverride: savedManual })).toMatchObject({ unitCost: 0, source: "manual_override" });
  await revokeManualCostOverride({ ledgerId: ledger.id, approvalId: manual.id });
  expect(resolveFormalCostDecision({ ...scope, manualOverride: await db.costApprovals.get(manual.id) })).toMatchObject({ unitCost: 3, source: "erp" });
  expect(await db.profitReports.toArray()).toEqual(reports);
  expect(await db.profitReportLines.toArray()).toEqual(reportLines);
});

it.each([['SKC-CHANGED'],['SKC-AUDIT','SKC-CONFLICT']])('rejects new publication against changed live ledger parents: %s',async (...parents)=>{
  const {ledger,request}=await context(),purchaseRecords=[record('IDENTITY',5,1)];
  await db.salesRows.bulkAdd(parents.map((platformSkc,index)=>({workspaceId:ledger.workspaceId,ledgerId:ledger.id,store:`店铺${index}`,platformSku:'SKU-AUDIT',platformSkc,quantity:1,amount:10})));
  const before=(await createWorkspaceBackupPayload()).tables;
  await expect(savePublishedErpCostBatch({ledgerId:ledger.id,requestId:request.id,reconciliation:reconcile({purchaseRecords}),sourceEnvelope:sourceEnvelope({ledger,request,purchaseRecords})})).rejects.toThrow(/不一致|多个平台 SKC/);
  expect((await createWorkspaceBackupPayload()).tables).toEqual(before);
});

it('rejects a page SKC substituted to hide mismatch with the verified ERP source',async()=>{
  const {ledger,request}=await context(),purchaseRecords=[record('IDENTITY',5,1)],reconciliation=reconcile({purchaseRecords});
  reconciliation.matches[0].platformSkc='FORGED';
  const before=(await createWorkspaceBackupPayload()).tables;
  await expect(savePublishedErpCostBatch({ledgerId:ledger.id,requestId:request.id,reconciliation,sourceEnvelope:sourceEnvelope({ledger,request,purchaseRecords})})).rejects.toThrow('页面 SKC 与 ERP 原始证据不一致');
  expect((await createWorkspaceBackupPayload()).tables).toEqual(before);
});

it("persists catalog carriers from verified source evidence and rejects page metadata substitution", async () => {
  const { ledger, request } = await context();
  const imageUrl = "https://cbu01.alicdn.com/img/one.jpg";
  const purchaseCatalog = { picturesLinking: imageUrl, pictureLink1688: "https://cbu01.alicdn.com/img/1688.jpg", purchaseSpecificationAndModel1688: "1688白色大号", purchaseProportion1688: "1-1", purchaseOrderDetailId: "DETAIL-A", purchaseOrderId: "PUR-1", purchaseOrderNo: "PO-1", lineNumber: 0, supplierId: "SUP-A", barcodeSkuid: "SKU-AUDIT", barcodeSkcid: "SKC-AUDIT", raw: { token: "discard" } };
  const purchaseRecords = [
    { ...record("CATALOG-A", 4.59, 10), productName: "采购商品", imageUrl, attribute: "红色", purchaseCatalog, supplierName: "甲供应商", supplier1688Url: "https://detail.1688.com/offer/900000000011.html", supplier1688Links: [{ type: "product", url: "https://detail.1688.com/offer/900000000011.html", supplierName: "甲供应商", token: "discard" }] },
    { ...record("CATALOG-B", 4.59, 5), purchaseCatalog: { ...purchaseCatalog, purchaseOrderDetailId: "DETAIL-B", lineNumber: 1, supplierId: "SUP-B" }, supplierName: "乙供应商", supplier1688Links: [{ type: "store", url: "https://shop900000000002.1688.com", supplierName: "乙供应商" }] },
  ];
  const source = sourceEnvelope({ ledger, request, purchaseRecords });
  source.rows[0] = { ...source.rows[0], productName: "采购商品", imageUrl, attribute: "红色", purchaseCatalog, catalogMappings: [
    { platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", warehouseSku: "WH-AUDIT", productName: "采购商品", imageUrl, attribute: "红色", raw: { token: "discard" } },
    { platformSku: "SKU-SIBLING", platformSkc: "SKC-AUDIT", warehouseSku: "WH-AUDIT", productName: "采购商品", attribute: "蓝色" },
  ], supplier1688Links: purchaseRecords[0].supplier1688Links };
  const reconciliation = reconcileErpCostRows({ workspaceId: ledger.workspaceId, period: ledger.period, expectedSkus: request.expectedSkus, costRows: validateErpCostBatchEnvelope(source, { expectedSkus: request.expectedSkus }).rows });
  Object.assign(reconciliation.matches[0], { productName: "页面伪造", imageUrl: "https://example.test/forged.jpg", attribute: "页面伪造", purchaseCatalog: { purchaseOrderDetailId: "FORGED", purchaseSpecificationAndModel1688: "页面伪造" }, catalogMappings: [{ platformSku: "FORGED" }], supplierName: "页面伪造", supplier1688Url: "https://shopforged.1688.com", supplier1688Links: [] });
  await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation, sourceEnvelope: source });
  db.close(); await db.open();
  const reopened = (await getLatestLedgerCosts(ledger.id))[0];
  expect(reopened).toMatchObject({ unitCost: 4.59, productName: "采购商品", imageUrl, attribute: "红色", catalogQuerySkcs: ["SKC-AUDIT"], supplierName: "审计供应商", supplier1688Url: "https://detail.1688.com/offer/900000000011.html" });
  expect(reopened.catalogMappings.map((mapping) => mapping.platformSku)).toEqual(["SKU-AUDIT", "SKU-SIBLING"]);
  expect(reopened.purchaseCatalog).toMatchObject({ picturesLinking: imageUrl, pictureLink1688: purchaseCatalog.pictureLink1688, purchaseSpecificationAndModel1688: "1688白色大号", purchaseProportion1688: "1-1", purchaseOrderDetailId: "DETAIL-A", lineNumber: "0", barcodeSkuid: "SKU-AUDIT", barcodeSkcid: "SKC-AUDIT" });
  expect(reopened.purchaseRecords).toEqual(expect.arrayContaining([
    expect.objectContaining({ recordId: "CATALOG-A", quantity: 10, unitPrice: 4.59, productName: "采购商品", imageUrl, attribute: "红色", purchaseCatalog: reopened.purchaseCatalog, supplier1688Links: [{ type: "product", url: "https://detail.1688.com/offer/900000000011.html", supplierName: "甲供应商" }] }),
    expect.objectContaining({ recordId: "CATALOG-B", supplierName: "乙供应商", purchaseCatalog: expect.objectContaining({ purchaseOrderDetailId: "DETAIL-B", lineNumber: "1", supplierId: "SUP-B" }), supplier1688Links: [{ type: "store", url: "https://shop900000000002.1688.com/", supplierName: "乙供应商" }] }),
  ]));
  expect(JSON.stringify(reopened)).not.toMatch(/页面伪造|FORGED|discard/);
  expect(await db.erpCostRows.count()).toBe(1);
});

it("keeps published ERP evidence attached after reopening cost matching", async () => {
  const { ledger, request } = await context();
  const purchaseRecords = [
    record("LATEST-1", 4.5, 20, "2026-08-15"),
    record("LATEST-2", 4.5, 15, "2026-08-10"),
    record("LATEST-3", 4.8, 15, "2026-08-03"),
    ...Array.from({ length: 8 }, (_, index) => record(`OLDER-${index}`, 6, 1, `2026-07-${String(index + 1).padStart(2, "0")}`)),
  ];
  const source = sourceEnvelope({ ledger, request, purchaseRecords });
  await savePublishedErpCostBatch({
    ledgerId: ledger.id,
    requestId: request.id,
    reconciliation: reconcile({ purchaseRecords }),
    sourceEnvelope: source,
  });
  const stored = (await db.erpCostRows.toArray())[0];
  expect(stored).toMatchObject({ unitCost: 4.59, evidenceRef: "warehouse:WH-AUDIT", evidenceComplete: true });
  const reopenedCosts = await getLatestLedgerCosts(ledger.id);
  const match = reconcileErpCostRows({
    workspaceId: ledger.workspaceId,
    period: ledger.period,
    expectedSkus: request.expectedSkus,
    costRows: reopenedCosts,
  }).matches[0];
  expect(match).toMatchObject({ evidenceRef: "warehouse:WH-AUDIT", evidenceComplete: true });
  expect(describeEvidenceIssues(match)).toEqual([]);
  expect(resolveFormalCostDecision({ platformSku: "SKU-AUDIT", erpCost: reopenedCosts[0] })).toMatchObject({ unitCost: 4.59 });
});

it("projects a Beta.7 published row's missing reference only from matching retained evidence", async () => {
  const { ledger, request } = await context();
  const purchaseRecords = [record("R1", 4.59, 10)];
  const source = sourceEnvelope({ ledger, request, purchaseRecords });
  const published = await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation: reconcile({ purchaseRecords }), sourceEnvelope: source });
  const raw = (await db.erpCostRows.toArray())[0];
  const originalBatch = await db.erpCostBatches.get(published.batchId);
  await db.erpCostRows.update(raw.id, { evidenceRef: undefined, evidenceComplete: undefined });
  const projected = (await getLatestLedgerCosts(ledger.id))[0];
  expect(projected).toMatchObject({ unitCost: 4.59, evidenceRef: "warehouse:WH-AUDIT", evidenceComplete: true });
  expect((await db.erpCostRows.get(raw.id)).evidenceRef).toBeUndefined();
  expect(describeEvidenceIssues(reconcileErpCostRows({ workspaceId: ledger.workspaceId, period: ledger.period, expectedSkus: request.expectedSkus, costRows: [projected] }).matches[0])).toEqual([]);

  await db.erpCostBatches.put({ ...originalBatch, workspaceId: "another-workspace" });
  expect(await getLatestLedgerCosts(ledger.id)).toEqual([]);
  const unsafeBatches = [
    { ...originalBatch, requestId: "another-request" },
    { ...originalBatch, sourceContract: { ...originalBatch.sourceContract, batchId: "another-source-batch" } },
    { ...originalBatch, sourceContract: { ...originalBatch.sourceContract, warehouseEvidence: [...originalBatch.sourceContract.warehouseEvidence, ...originalBatch.sourceContract.warehouseEvidence] } },
    { ...originalBatch, sourceContract: { ...originalBatch.sourceContract, warehouseEvidence: [{ ...originalBatch.sourceContract.warehouseEvidence[0], evidenceComplete: false }] } },
    { ...originalBatch, sourceContract: { ...originalBatch.sourceContract, warehouseEvidence: [{ ...originalBatch.sourceContract.warehouseEvidence[0], purchaseRecords: [] }] } },
  ];
  for (const unsafeBatch of unsafeBatches) {
    await db.erpCostBatches.put(unsafeBatch);
    expect((await getLatestLedgerCosts(ledger.id))[0].evidenceRef).toBeUndefined();
  }
  await db.erpCostBatches.put(originalBatch);
  await db.erpCostRows.update(raw.id, { evidenceComplete: false });
  expect((await getLatestLedgerCosts(ledger.id))[0].evidenceRef).toBeUndefined();
  await db.erpCostRows.update(raw.id, { evidenceComplete: undefined });
  await db.erpCostBatches.put({ ...originalBatch, status: "voided" });
  expect(await getLatestLedgerCosts(ledger.id)).toEqual([]);
});

it("persists the real ledger month and rejects request attempts to override it", async () => {
  const { ledger, request } = await context();
  expect(await db.erpCostRequests.get(request.id)).toMatchObject({ ledgerId: ledger.id, ledgerPeriod: "2026-08" });
  await expect(saveErpCostRequest({ ...request, id: "FORGED-PERIOD", ledgerPeriod: "2026-09" })).rejects.toThrow("月份与月度账本不匹配");
  await saveErpCostRequest({ ...request, ledgerPeriod: "2026-08" });
  expect(await db.erpCostRequests.count()).toBe(1);
});

it("publishes true low cost without correction, finalizes exact values and reloads immutable snapshots", async () => {
  const { ledger, request } = await context();
  await db.ledgers.update(ledger.id, { warehouseRate: 0 });
  await db.salesRows.add({ ledgerId: ledger.id, workspaceId: ledger.workspaceId, platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", store: "合成测试", quantity: 1.234567, amount: 1, penalty: 0 });
  const purchaseRecords = [record("A", 0.01, 100, "2026-07-03"), record("B", 0.009, 5, "2026-07-02"), record("C", 0.009, 30, "2026-07-01")];
  const source = sourceEnvelope({ ledger, request, purchaseRecords });
  const saved = await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation: reconcile({ purchaseRecords }), sourceEnvelope: source });
  const cost = (await getLatestLedgerCosts(ledger.id))[0];
  expect(cost).toMatchObject({ unitCost: 0.0097, resolutionStatus: "resolved", resolutions: [] });
  expect(cost.costDecision.resolutionVersion).toContain("reversible-anomaly-ignore");
  expect(cost.purchaseRecords.map((row) => row.unitPrice)).toEqual([0.01, 0.009, 0.009]);
  const decision = resolveFormalCostDecision({ platformSku: "SKU-AUDIT", erpCost: cost });
  const exact = calculateExactProfitLine({ quantity: 1.234567, revenue: 1, warehouseRate: 0, costDecision: decision });
  expect(exact.purchaseCost).toBe(0.012025597074074074);
  const summary = { quantity: 1.234567, revenue: 1, purchaseCost: 0.012025597074074074, warehouseCost: 0, penalty: 0, profit: 0.987974402925926 };
  const args = { ledgerId: ledger.id, formulaVersion: PROFIT_FORMULA_VERSION, profitSummary: summary,
    profitLines: [{ ...exact, platformSku: "SKU-AUDIT", store: "合成测试", costSourceRecordId: decision.sourceRecordId, costApprovalId: null }] };
  await adoptZeroDispatch(ledger.id);
  await finalizeMonthlyLedger(args);
  const snapshot = await getLedgerSnapshot(ledger.id);
  expect(snapshot.profitLines[0]).toMatchObject({ purchaseCost: 0.012025597074074074, profit: 0.987974402925926, formulaVersion: REPORT_FORMULA_VERSION });
  expect(snapshot.ledger.profitSummary).toMatchObject(summary);
  const exported = buildProfitExportRows(savedProfitRows(snapshot.profitLines), snapshot.ledger, savedProfitSummary(summary));
  expect(exported[0]["总件数*成本"]).toBe(0.012025597074074074);
  await finalizeMonthlyLedger(args);
  expect((await db.profitReports.where('ledgerId').equals(ledger.id).toArray())).toHaveLength(2);
  expect((await getLedgerSnapshot(ledger.id)).profitLines).toMatchObject([{ purchaseCost: 0.012025597074074074, profit: 0.987974402925926 }]);
  const backup = JSON.parse(JSON.stringify(await createWorkspaceBackupPayload()));
  expect(backup.tables.profitLines[0]).toMatchObject({ purchaseCost: 0.012025597074074074, profit: 0.987974402925926 });
  expect(backup.tables.erpCostRows[0].unitCost).toBe(0.0097);
  const audit = (await db.auditEvents.toArray()).find((event) => event.action === "report_saved");
  expect(audit).toMatchObject({ localOnly: true, objectType: "local_profit_report" });
  expect(await db.erpCostBatches.get(saved.batchId)).toMatchObject({ status: "published", sourceContract: { algorithmVersion: source.algorithmVersion, resolutionVersion: ERP_COST_RESOLUTION_VERSION } });
});

it("independently rejects subprecision prices even when the page claims matched", async () => {
  const { ledger, request } = await context();
  const purchaseRecords = [record("TINY", 0.00009, 1)];
  const source = sourceEnvelope({ ledger, request, purchaseRecords });
  const reconciliation = reconcile({ purchaseRecords });
  await expect(savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation, sourceEnvelope: source })).rejects.toThrow("0.0001");
  reconciliation.matches[0] = { ...reconciliation.matches[0], status: "matched", unitCost: 0.0001 };
  await expect(savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation, sourceEnvelope: source })).rejects.toThrow("0.0001");
  expect(await db.erpCostRows.count()).toBe(0);
});

function record(recordId, unitPrice, quantity = 1, purchaseDate = "2026-07-01") {
  return {
    recordId,
    warehouseSku: "WH-AUDIT",
    purchaseDate,
    quantity,
    unitPrice,
    eligible: true,
    exclusionReasons: [],
  };
}

async function context({
  platformSkcs = ["SKC-AUDIT"],
  expectedSkus = [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT" }],
} = {}) {
  const ledger = await createOrGetMonthlyLedger({ period, createdBy: "repository-test" });
  const request = buildErpCostRequest({
    id: `ERP-REQ-${crypto.randomUUID()}`,
    workspaceId: DEFAULT_WORKSPACE_ID,
    ledgerId: ledger.id,
    platformSkcs,
    expectedSkus,
    requestedBy: "repository-test",
    requestedAt: "2026-08-12T08:00:00.000Z",
  });
  await saveErpCostRequest(request);
  return { ledger, request };
}

function reconcile({ purchaseRecords, resolutions = [], previewUnitCost = null }) {
  return reconcileErpCostRows({
    period,
    workspaceId: DEFAULT_WORKSPACE_ID,
    expectedSkus: [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", warehouseSku: "WH-AUDIT" }],
    costRows: [{
      platformSku: "SKU-AUDIT",
      platformSkc: "SKC-AUDIT",
      warehouseSku: "WH-AUDIT",
      previewUnitCost,
      purchaseRecords,
      evidenceComplete: true,
      supplierName: "审计供应商",
      supplier1688Url: "https://detail.1688.com/offer/900000000011.html",
      confirmed: true,
      formalCost: 99,
      manualUnitPrice: 99,
    }],
    resolutions,
  });
}

function sourceEnvelope({
  ledger,
  request,
  purchaseRecords,
  previewUnitCost = null,
  platformSkcs = ["SKC-AUDIT"],
  expectedSkus = null,
  mappings = [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT" }],
} = {}) {
  return buildErpCostBatchEnvelope({
    batchId: `ERP-BATCH-${crypto.randomUUID()}`,
    workspaceId: DEFAULT_WORKSPACE_ID,
    ledgerId: ledger.id,
    requestId: request.id,
    platformSkcs,
    expectedSkus,
    generatedAt: "2026-08-12T08:15:00.000Z",
    results: [{
      warehouseSku: "WH-AUDIT",
      mappings,
      previewUnitCost,
      supplierName: "审计供应商",
      supplier1688Url: "https://detail.1688.com/offer/900000000011.html",
    }],
    warehouseEvidence: [{
      warehouseSku: "WH-AUDIT",
      evidenceComplete: true,
      purchaseRecords,
    }],
  });
}

async function publishAppliedInbox({ ledger, request, unitPrice, deliveryId, generatedAt }) {
  if (await db.salesRows.where("ledgerId").equals(ledger.id).count() === 0) {
    await db.salesRows.add({ ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, batchId: `IMPORT-${deliveryId}`, groupKey: `G-${deliveryId}`, platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", quantity: 1, amount: 10 });
  }
  const purchaseRecords = [record(`${deliveryId}-R1`, unitPrice)];
  const batch = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: unitPrice });
  if (generatedAt) batch.generatedAt = generatedAt;
  const received = await receiveErpCostInboxEnvelope({
    envelope: buildErpCostInboxEnvelope({ batch, deliveryId }),
    receivedVia: "test",
  });
  expect(received.adoptionError).toBeUndefined();
  expect(received.status).toBe("applied");
  expect(received.adoption.summary.adoptedCount).toBe(1);
  const stored = await db.erpCostInbox.get(received.id);
  return { inboxId: received.id, batchId: stored.appliedBatchId };
}

beforeEach(async () => {
  await db.delete();
  await db.open();
});

it("withdraws adopted ERP costs and reopens a frozen report in one confirmation while retaining the report", async () => {
  const { ledger, request } = await context();
  const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "FROZEN-WITHDRAW" });
  await db.salesRows.where("ledgerId").equals(ledger.id).modify({ store: "测试店铺" });
  await adoptZeroDispatch(ledger.id);
  await finalizeMonthlyLedger({ ledgerId: ledger.id });
  const frozen = await getLedgerSnapshot(ledger.id);
  const report = await db.profitReports.get(frozen.ledger.latestInventoryReportId);
  const reportLines = await db.profitReportLines.where("reportId").equals(report.id).toArray();

  const result = await voidPublishedErpCostBatch({ inboxId: applied.inboxId, reason: "重新采集采购成本" });

  expect(result.reopened).toBe(false);
  const reopened = await getLedgerSnapshot(ledger.id);
  expect(reopened.ledger.status).toBe("cost_pending");
  expect(reopened.ledger.currentBaseReportId).toBeUndefined();
  expect(reopened.profitLines).toEqual(frozen.profitLines);
  expect(reopened.costs).toEqual([]);
  expect(await db.profitReports.get(report.id)).toEqual(report);
  expect(await db.profitReportLines.where("reportId").equals(report.id).toArray()).toEqual(reportLines);

  expect(await db.erpCostInbox.get(applied.inboxId)).toMatchObject({ status: "voided" });
});

it("rolls back reopening and withdrawal together when the inbox write fails", async () => {
  const { ledger, request } = await context();
  const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "FROZEN-ROLLBACK" });
  await db.salesRows.where("ledgerId").equals(ledger.id).modify({ store: "测试店铺" });
  await adoptZeroDispatch(ledger.id);
  await finalizeMonthlyLedger({ ledgerId: ledger.id });
  const before = (await createWorkspaceBackupPayload()).tables;
  const fail = vi.spyOn(db.erpCostInbox, "put").mockRejectedValueOnce(new Error("disk failure"));
  try {
    await expect(voidPublishedErpCostBatch({ inboxId: applied.inboxId, reason: "重新采集" })).rejects.toThrow("disk failure");
  } finally {
    fail.mockRestore();
  }
  expect((await createWorkspaceBackupPayload()).tables).toEqual(before);
});

it.each([
  { workspaceId: DEFAULT_WORKSPACE_ID, role: "viewer" },
  { workspaceId: "OTHER", role: "admin" },
])("rejects ERP withdrawal outside financial scope: $role / $workspaceId", async ({ workspaceId, role }) => {
  const { ledger, request } = await context();
  const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "WITHDRAW-SCOPE" });
  await setActiveMemberContext({ workspaceId, role, memberId: "other" });
  await expect(voidPublishedErpCostBatch({ inboxId: applied.inboxId, reason: "test" })).rejects.toThrow("权限");
  expect(await db.erpCostInbox.get(applied.inboxId)).toMatchObject({ status: "applied" });
});

afterEach(async () => {
  db.close();
  await db.delete();
});

describe("ERP cost repository independent recalculation", () => {
  it("keeps a stored Beta.2 finalized report immutable when its live adoption now needs review", async () => {
    const { ledger, request } = await context();
    const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "BETA2-FROZEN" });
    await db.salesRows.where("ledgerId").equals(ledger.id).modify({ store: "测试店铺" });
    await adoptZeroDispatch(ledger.id);
    await finalizeMonthlyLedger({ ledgerId: ledger.id });
    // Model the full evidence saved by Beta.2 while retaining its old selected
    // records, amount, report and audit trail. No production migration runs.
    await db.erpCostRows.where("batchId").equals(applied.batchId).modify(row => {
      const omitted = { ...record("CURRENT", 8, 2, "2026-08-31"), eligible: false, exclusionReasons: ["on_or_after_ledger_period"] };
      row.purchaseRecords.push(omitted);
      row.costDecision.resolutionVersion = "shopeers-cost-resolution@4-unit-4dp-beta-prior-month-latest-three";
      row.costDecision.purchaseRecords = row.purchaseRecords;
      row.evidence.purchaseRecords = row.purchaseRecords;
      row.evidence.costDecision = row.costDecision;
    });
    const before = (await createWorkspaceBackupPayload()).tables;
    const storedCost = (await getLatestLedgerCosts(ledger.id))[0];
    expect(resolveFormalCostDecision({ platformSku: "SKU-AUDIT", period, erpCost: storedCost }).status).toBe("missing");
    const live = reconcileErpCostRows({ workspaceId: ledger.workspaceId, period, expectedSkus: ["SKU-AUDIT"], costRows: [storedCost] });
    expect(live.matches[0]).toMatchObject({ periodReviewRequired: true, adoptedUnitCost: 4, formalUnitCost: null });
    const snapshot = await getLedgerSnapshot(ledger.id);
    expect(snapshot.ledger.status).toBe("cost_pending");
    expect(snapshot.profitLines[0].purchaseCost).toBe(4);
    const purchaseRecords = [record("CURRENT", 8, 2, "2026-08-31")];
    expect((await createWorkspaceBackupPayload()).tables).toEqual(before);
    await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation: reconcile({ purchaseRecords }),sourceEnvelope: sourceEnvelope({ ledger, request, purchaseRecords }) });
    expect((await getLatestLedgerCosts(ledger.id))[0].unitCost).toBe(8);
    expect((await getLedgerSnapshot(ledger.id)).profitLines[0].purchaseCost).toBe(4);
  });

  it("persists authoritative b,a,b order evidence and rejects forged page order labels", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = ["b", "a", "b", "b", "a", "a"].map((kind, index) => ({
      ...record(`R${index}`, 4 + index, index + 1, `2026-07-${30 - index}`),
      order1688: kind === "a" ? `A${index}` : null,
      purchaseOrderNo: `P${index}`,
    }));
    const reconciliation = reconcile({ purchaseRecords });
    reconciliation.matches[0].orderNumber = "FORGED";
    reconciliation.matches[0].orderType = "1688";
    await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation,
      sourceEnvelope: sourceEnvelope({ ledger, request, purchaseRecords }) });
    const saved = (await getLatestLedgerCosts(ledger.id))[0];
    expect(saved).toMatchObject({ unitCost: 5.3333, selectedRecordIds: ["R0", "R1", "R2"], orderType: "mixed", orderNumber: "P0 / A1 / P2" });
    expect(saved.costDecision.selectedRecords.map(row => row.order1688 ? "a" : "b")).toEqual(["b", "a", "b"]);
    expect(saved.purchaseRecords).toHaveLength(6);
  });

  it("rejects hidden old collection-month exclusions even when the page says matched", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("PREVIOUS", 4)];
    const source = sourceEnvelope({ ledger, request, purchaseRecords });
    source.warehouseEvidence[0].excludedRecords = [{ ...record("OMITTED", 10, 1, "2026-08-02"), eligible: false, exclusionReasons: ["current_month"] }];
    const reconciliation = reconcile({ purchaseRecords });
    await expect(savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation, sourceEnvelope: source })).rejects.toThrow("旧版当月排除");
    expect(await db.erpCostRows.count()).toBe(0);
  });

  it("uses the database ledger cutoff regardless of collection time or payload period", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [
      record("FUTURE", 999, 1, "2026-09-01"),
      record("CURRENT", 6, 2, "2026-08-31"),
      record("PREVIOUS", 3, 1, "2026-07-31"),
    ];
    const source = sourceEnvelope({ ledger, request, purchaseRecords });
    source.generatedAt = "2026-10-01T00:00:00.000Z";
    source.costPeriod = "2026-10";
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 999 });
    expect(reconciliation.matches[0].unitCost).toBe(5);
    await savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation, sourceEnvelope: source });
    const saved = (await getLatestLedgerCosts(ledger.id))[0];
    expect(saved).toMatchObject({ costPeriod: period, unitCost: 5, selectedRecordIds: ["CURRENT", "PREVIOUS"] });
    expect(saved.purchaseRecords).toHaveLength(3);
  });

  it.each(["2026-09-01", "2026-10-01"])("rejects a forged future preview without writing formal costs: %s", async purchaseDate => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("FUTURE", 999, 1, purchaseDate)];
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 999 });
    reconciliation.matches[0] = { ...reconciliation.matches[0], status: "matched", unitCost: 999, formalUnitCost: 999 };
    const source = sourceEnvelope({ ledger, request, purchaseRecords });
    await expect(savePublishedErpCostBatch({ ledgerId: ledger.id, requestId: request.id, reconciliation, sourceEnvelope: source })).rejects.toThrow("2026-08");
    expect(await db.erpCostRows.count()).toBe(0);
    expect(await db.erpCostBatches.count()).toBe(0);
  });

  it("uses the active member as the audit actor while retaining ERP Assistant as transport source", async () => {
    expect(selectProfitAuditActor({ requestedActor: "erp-assistant-v8" })).toBe("local-user");
    expect(selectProfitAuditActor({ activeMemberId: "finance-cloud-1", requestedActor: "erp-assistant-v8", cloudConfigured: true })).toBe("finance-cloud-1");
    expect(() => selectProfitAuditActor({ requestedActor: "local-user", cloudConfigured: true })).toThrow("已登录的工作区成员");

    const { ledger, request } = await context();
    await setActiveMemberContext({ memberId: "finance-cloud-1", role: "finance", workspaceId: DEFAULT_WORKSPACE_ID });
    const purchaseRecords = [record("ACTOR-R1", 4)];
    const batch = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 });
    const received = await receiveErpCostInboxEnvelope({
      envelope: buildErpCostInboxEnvelope({ batch, deliveryId: `ERP-ACTOR-${crypto.randomUUID()}` }),
      receivedVia: "local-http",
    });
    await rejectErpCostInboxBatches({ ids: [received.id], rejectedBy: "local-user" });

    const audits = await db.auditEvents.where("objectId").equals(received.id).toArray();
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "received", actorId: "finance-cloud-1", after: expect.objectContaining({ receivedVia: "local-http" }) }),
      expect.objectContaining({ action: "rejected", actorId: "finance-cloud-1" }),
    ]));
    expect(await db.erpCostInbox.get(received.id)).toMatchObject({ receivedVia: "local-http", rejectedBy: "finance-cloud-1" });
  });

  it("revalidates active workspace before acknowledging an idempotent ERP delivery", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("IDEMPOTENT-ACTOR-R1", 4)];
    const batch = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 });
    const envelope = buildErpCostInboxEnvelope({ batch, deliveryId: `ERP-IDEMPOTENT-${crypto.randomUUID()}` });
    const first = await receiveErpCostInboxEnvelope({ envelope, receivedVia: "local-http" });
    const settingsRead = vi.spyOn(db.settings, "get").mockRejectedValue(new Error("member context unavailable"));

    try {
      await expect(receiveErpCostInboxEnvelope({ envelope, receivedVia: "local-http" })).rejects.toThrow("member context unavailable");
    } finally { settingsRead.mockRestore(); }
    await expect(receiveErpCostInboxEnvelope({ envelope, receivedVia: "local-http" })).resolves.toMatchObject({ id: first.id, idempotent: true });
  });

  it("publishes only expected rows while retaining shared-warehouse auxiliary evidence in the source contract", async () => {
    const expectedSkus = [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT" }];
    const { ledger, request } = await context({ platformSkcs: ["SKC-AUDIT", "SKC-AUX"], expectedSkus });
    const purchaseRecords = Array.from({ length: 12 }, (_, index) => record(`SHARED-${index + 1}`, 4, 1, `2026-07-${String(index + 1).padStart(2, "0")}`));
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 4 });
    const envelope = sourceEnvelope({
      ledger,
      request,
      purchaseRecords,
      previewUnitCost: 4,
      platformSkcs: ["SKC-AUDIT", "SKC-AUX"],
      expectedSkus,
      mappings: [
        { platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", ledgerScopeRole: "expected" },
        { platformSku: "SKU-AUX", platformSkc: "SKC-AUX", ledgerScopeRole: "auxiliary" },
      ],
    });
    const published = await savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: envelope,
    });
    const storedRows = await db.erpCostRows.where("batchId").equals(published.batchId).toArray();
    expect(storedRows).toHaveLength(1);
    expect(storedRows[0].platformSku).toBe("SKU-AUDIT");
    const savedBatch = await db.erpCostBatches.get(published.batchId);
    expect(savedBatch.sourceContract.warehouseEvidence[0].purchaseRecords).toHaveLength(12);
  });

  it("rejects an auxiliary row if the page tries to publish it as a formal match", async () => {
    const expectedSkus = [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT" }];
    const { ledger, request } = await context({ platformSkcs: ["SKC-AUDIT", "SKC-AUX"], expectedSkus });
    const purchaseRecords = [record("R1", 4)];
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 4 });
    reconciliation.matches[0].ledgerScopeRole = "auxiliary";
    const envelope = sourceEnvelope({
      ledger,
      request,
      purchaseRecords,
      previewUnitCost: 4,
      platformSkcs: ["SKC-AUDIT", "SKC-AUX"],
      expectedSkus,
      mappings: [
        { platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", ledgerScopeRole: "expected" },
        { platformSku: "SKU-AUX", platformSkc: "SKC-AUX", ledgerScopeRole: "auxiliary" },
      ],
    });
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: envelope,
    })).rejects.toThrow("不是当前账本 expected 范围");
  });

  it("keeps a verified expected-plus-auxiliary inbox complete when receiving it with its recorded request", async () => {
    const expectedSkus = [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT" }];
    const { ledger, request } = await context({ platformSkcs: ["SKC-AUDIT", "SKC-AUX"], expectedSkus });
    const purchaseRecords = Array.from({ length: 12 }, (_, index) => record(`INBOX-SHARED-${index + 1}`, 4));
    const batch = sourceEnvelope({
      ledger,
      request,
      purchaseRecords,
      previewUnitCost: 4,
      platformSkcs: ["SKC-AUDIT", "SKC-AUX"],
      expectedSkus,
      mappings: [
        { platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", ledgerScopeRole: "expected" },
        { platformSku: "SKU-AUX", platformSkc: "SKC-AUX", ledgerScopeRole: "auxiliary" },
      ],
    });
    const deliveryId = `ERP-DELIVERY-${crypto.randomUUID()}`;
    await receiveErpCostInboxEnvelope({
      envelope: {
        type: "shopeers.erp.cost.batch",
        source: "erp-assistant-v8",
        format: "shopeers-erp-cost-inbox",
        formatVersion: 2,
        deliveryId,
        sentAt: "2026-08-12T08:16:00.000Z",
        transport: "local-http",
        baseline: batch.baseline,
        batch,
      },
      receivedVia: "test",
    });
    const stored = await db.erpCostInbox.where("deliveryId").equals(deliveryId).first();
    expect(stored.envelope.batch.evidenceStatus).toBe("complete");
    expect(stored.envelope.batch.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ platformSku: "SKU-AUDIT", ledgerScopeRole: "expected" }),
      expect.objectContaining({ platformSku: "SKU-AUX", ledgerScopeRole: "auxiliary" }),
    ]));
  });

  it("loads 19 of 19 expected rows from inbox while retaining a shared-warehouse auxiliary variant as audit-only", async () => {
    const querySkcs = [
      "st900000000000000000009",
      "st900000000000000000008",
      "SKC-SHARED-3",
      "SKC-SHARED-4",
      "SKC-SHARED-5",
      "SKC-SHARED-6",
      "SKC-SHARED-7",
    ];
    const expectedSkus = [
      { platformSku: "I9demo00000002", platformSkc: querySkcs[0] },
      ...Array.from({ length: 18 }, (_, index) => ({
        platformSku: `SKU-SHARED-EXPECTED-${String(index + 2).padStart(2, "0")}`,
        platformSkc: querySkcs[(index + 2) % querySkcs.length],
      })),
    ];
    const { ledger, request } = await context({ platformSkcs: querySkcs, expectedSkus });
    await db.salesRows.bulkAdd(expectedSkus.map(row => ({ ...row, ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, store: '合成店铺', quantity: 1, amount: 10 })));
    const sharedWarehouseSku = "SH9000000000000000004-Y";
    const results = expectedSkus.map((item, index) => ({
      warehouseSku: index === 0 ? sharedWarehouseSku : `WH-SHARED-EXPECTED-${index + 1}`,
      mappings: index === 0 ? [
        { ...item, ledgerScopeRole: "expected" },
        { platformSku: "I9demo00000001", platformSkc: querySkcs[1], ledgerScopeRole: "auxiliary" },
      ] : [{ ...item, ledgerScopeRole: "expected" }],
      previewUnitCost: 4,
    }));
    const warehouseEvidence = results.map((result, index) => ({
      warehouseSku: result.warehouseSku,
      evidenceComplete: true,
      purchaseRecords: Array.from({ length: index === 0 ? 12 : 1 }, (_, recordIndex) => ({
        recordId: `SHARED-${index + 1}-${recordIndex + 1}`,
        warehouseSku: result.warehouseSku,
        purchaseDate: `2026-07-${String(recordIndex + 1).padStart(2, "0")}`,
        quantity: 1,
        unitPrice: 4,
        eligible: true,
      })),
      excludedRecords: [],
    }));
    const batch = buildErpCostBatchEnvelope({
      batchId: `ERP-BATCH-${crypto.randomUUID()}`,
      workspaceId: DEFAULT_WORKSPACE_ID,
      ledgerId: ledger.id,
      requestId: request.id,
      platformSkcs: querySkcs,
      expectedSkus,
      generatedAt: "2026-08-20T08:15:00.000Z",
      results,
      warehouseEvidence,
    });
    const deliveryId = `ERP-DELIVERY-${crypto.randomUUID()}`;
    await receiveErpCostInboxEnvelope({
      envelope: {
        type: "shopeers.erp.cost.batch",
        source: "erp-assistant-v8",
        format: "shopeers-erp-cost-inbox",
        formatVersion: 2,
        deliveryId,
        sentAt: "2026-08-20T08:16:00.000Z",
        transport: "local-http",
        baseline: batch.baseline,
        batch,
      },
      receivedVia: "test",
    });
    const storedInbox = await db.erpCostInbox.where("deliveryId").equals(deliveryId).first();
    expect(storedInbox).toMatchObject({ status: "applied", adoption: { summary: { adoptedCount: 19 } } });
    const parsed = parseErpInboxMessage(storedInbox.envelope, {
      expectedWorkspaceId: DEFAULT_WORKSPACE_ID,
      expectedLedgerId: ledger.id,
      expectedRequestId: request.id,
      expectedPlatformSkcs: request.platformSkcs,
      expectedSkus: request.expectedSkus,
    });
    const reconciliation = reconcileErpCostRows({
      workspaceId: DEFAULT_WORKSPACE_ID,
      expectedSkus,
      costRows: parsed.rows,
      batchId: batch.batchId,
    });
    expect(reconciliation.summary).toMatchObject({ matchedCount: 19, missingCount: 0, auxiliaryCount: 1 });
    expect(reconciliation.auxiliaryCostRows).toEqual([
      expect.objectContaining({ platformSku: "I9demo00000001", ledgerScopeRole: "auxiliary", warehouseSku: sharedWarehouseSku }),
    ]);
    const published = await savePublishedErpCostBatch({
      ledgerId: ledger.id,
      inboxId: storedInbox.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: parsed.batch,
    });
    const storedFormalRows = await db.erpCostRows.where("batchId").equals(published.batchId).toArray();
    expect(storedFormalRows).toHaveLength(19);
    expect(storedFormalRows.some((row) => row.platformSku === "I9demo00000001")).toBe(false);
  });

  it("rejects formal publication when an old recorded request cannot verify declared auxiliary scope", async () => {
    const expectedSkus = [{ platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT" }];
    const { ledger, request } = await context({ platformSkcs: ["SKC-AUDIT", "SKC-AUX"], expectedSkus });
    const purchaseRecords = [record("OLD-REQUEST", 4)];
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 4 });
    const envelope = sourceEnvelope({
      ledger,
      request,
      purchaseRecords,
      previewUnitCost: 4,
      platformSkcs: ["SKC-AUDIT", "SKC-AUX"],
      expectedSkus,
      mappings: [
        { platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", ledgerScopeRole: "expected" },
        { platformSku: "SKU-AUX", platformSkc: "SKC-AUX", ledgerScopeRole: "auxiliary" },
      ],
    });
    await db.erpCostRequests.update(request.id, { expectedSkus: [] });
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: envelope,
    })).rejects.toThrow("缺少精确 expected SKU 范围");
  });

  it("rejects unresolved evidence even when extension decision fields claim confirmation", async () => {
    const { ledger, request } = await context();
    const reconciliation = reconcile({ purchaseRecords: [record("ONE", 1)] });
    expect(reconciliation.matches[0].status).toBe("anomaly_pending");
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: sourceEnvelope({ ledger, request, purchaseRecords: [record("ONE", 1)], previewUnitCost: 99 }),
    })).rejects.toThrow("未在 Lworkstation 完成处置");
  });

  it("publishes a verified one-yuan true price with immutable evidence and resolution audit", async () => {
    const { ledger, request } = await context();
    const resolutions = [{
      warehouseSku: "WH-AUDIT",
      recordId: "ONE",
      action: "confirm_true_price",
      originalUnitPrice: 1,
      resolvedUnitPrice: 1,
      reason: "已与供应商账单核对，真实采购价为 1 元",
      resolvedBy: "finance-1",
      resolvedAt: "2026-08-12T08:30:00.000Z",
    }];
    const reconciliation = reconcile({ purchaseRecords: [record("ONE", 1, 2)], resolutions, previewUnitCost: 99 });
    const published = await savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: sourceEnvelope({ ledger, request, purchaseRecords: [record("ONE", 1, 2)], previewUnitCost: 99 }),
      publishedBy: "finance-1",
    });
    const [stored] = await db.erpCostRows.where("batchId").equals(published.batchId).toArray();
    expect(stored).toMatchObject({
      unitCost: 1,
      resolutionStatus: "resolved",
      unresolvedAnomalyCount: 0,
      supplierName: "审计供应商",
      supplier1688Url: "https://detail.1688.com/offer/900000000011.html",
      purchaseRecords: [{ recordId: "ONE", unitPrice: 1 }],
      resolutions: [{ recordId: "ONE", action: "confirm_true_price", resolvedUnitPrice: 1 }],
    });
  });

  it("rejects zero-price true confirmation and accepts a positive correction", async () => {
    const { ledger, request } = await context();
    const invalid = reconcile({
      purchaseRecords: [record("ZERO", 0)],
      resolutions: [{
        warehouseSku: "WH-AUDIT",
        recordId: "ZERO",
        action: "confirm_true_price",
        originalUnitPrice: 0,
        resolvedUnitPrice: 0,
        resolvedBy: "finance-1",
        resolvedAt: "2026-08-12T08:30:00.000Z",
      }],
    });
    expect(invalid.matches[0].status).toBe("anomaly_pending");

    const corrected = reconcile({
      purchaseRecords: [record("ZERO", 0, 2), record("R2", 2, 1, "2026-06-02"), record("R1", 3, 1, "2026-06-01")],
      resolutions: [{
        warehouseSku: "WH-AUDIT",
        recordId: "ZERO",
        action: "correct_price",
        originalUnitPrice: 0,
        resolvedUnitPrice: 4,
        reason: "ERP 录入错误",
        resolvedBy: "finance-1",
        resolvedAt: "2026-08-12T08:30:00.000Z",
      }],
    });
    const correctedRecords = [record("ZERO", 0, 2), record("R2", 2, 1, "2026-06-02"), record("R1", 3, 1, "2026-06-01")];
    const published = await savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation: corrected,
      sourceEnvelope: sourceEnvelope({ ledger, request, purchaseRecords: correctedRecords }),
    });
    const [stored] = await db.erpCostRows.where("batchId").equals(published.batchId).toArray();
    expect(stored.unitCost).toBe(3.25);
  });

  it("rejects a page cost that differs from repository recalculation", async () => {
    const { ledger, request } = await context();
    const reconciliation = reconcile({ purchaseRecords: [record("R1", 4)] });
    reconciliation.matches[0].unitCost = 8;
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: sourceEnvelope({ ledger, request, purchaseRecords: [record("R1", 4)] }),
    })).rejects.toThrow("页面成本与仓储层独立复算结果不一致");
  });

  it("keeps TSV and legacy summary rows preview-only", async () => {
    const { ledger, request } = await context();
    const reconciliation = reconcile({ purchaseRecords: [record("R1", 4)] });
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: null,
    })).rejects.toThrow("TSV、旧批次和页面汇总只能预览");
  });

  it("rejects malformed source warnings before formal publication", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("R1", 4)];
    const reconciliation = reconcile({ purchaseRecords });
    const envelope = sourceEnvelope({ ledger, request, purchaseRecords });
    envelope.sourceMeta = { ...envelope.sourceMeta, sourceWarnings: "malformed-warning" };
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: envelope,
    })).rejects.toThrow("来源警告");
  });

  it.each(["row", "evidence"])("rejects malformed %s source warnings before formal publication", async (target) => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("R1", 4)];
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 4 });
    const envelope = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 });
    if (target === "row") envelope.rows[0] = { ...envelope.rows[0], sourceWarnings: "malformed-warning" };
    else envelope.warehouseEvidence[0] = { ...envelope.warehouseEvidence[0], sourceWarnings: { code: "malformed-warning" } };
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: envelope,
    })).rejects.toThrow("来源警告");
  });

  it("rejects an outer-v1 inbox batch even when the inner v2 evidence is complete", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("R1", 4)];
    const reconciliation = reconcile({ purchaseRecords, previewUnitCost: 4 });
    const inbox = buildErpCostInboxEnvelope({
      batch: sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 }),
      deliveryId: "DELIVERY-LEGACY-REPOSITORY",
    });
    const parsed = parseErpInboxMessage({ ...inbox, formatVersion: 1 });
    expect(parsed.batch.evidenceStatus).toBe("legacy_partial");
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: parsed.batch,
    })).rejects.toThrow("旧批次");
  });

  it("keeps a valid source warning array preview-only", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("R1", 4)];
    const reconciliation = reconcile({ purchaseRecords });
    const envelope = sourceEnvelope({ ledger, request, purchaseRecords });
    envelope.sourceMeta = { ...envelope.sourceMeta, sourceWarnings: ["top-level-collection-warning"] };
    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation,
      sourceEnvelope: envelope,
    })).rejects.toThrow("完整采购证据");
  });

  it("accepts formal rows only when their parent batch is explicitly published", async () => {
    const { ledger } = await context();
    await db.erpCostBatches.bulkAdd([
      { id: "B-PUBLISHED", workspaceId: DEFAULT_WORKSPACE_ID, ledgerId: ledger.id, status: "published" },
      { id: "B-UNKNOWN", workspaceId: DEFAULT_WORKSPACE_ID, ledgerId: ledger.id, status: "migrating" },
    ]);
    await db.erpCostRows.bulkAdd([
      { batchId: "B-PUBLISHED", ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, platformSku: "SKU-VALID", canonicalPlatformSku: "SKU-VALID", unitCost: 4, publishedAt: "2026-08-20T00:00:00.000Z" },
      { batchId: "B-PUBLISHED", ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, platformSku: "SKU-UNKNOWN", canonicalPlatformSku: "SKU-UNKNOWN", unitCost: 3, publishedAt: "2026-08-20T00:00:00.000Z" },
      { batchId: "B-UNKNOWN", ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, platformSku: "SKU-UNKNOWN", canonicalPlatformSku: "SKU-UNKNOWN", unitCost: 9, publishedAt: "2026-08-21T00:00:00.000Z" },
      { batchId: "B-MISSING", ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, platformSku: "SKU-MISSING", canonicalPlatformSku: "SKU-MISSING", unitCost: 8, publishedAt: "2026-08-22T00:00:00.000Z" },
    ]);

    expect((await getLatestLedgerCosts(ledger.id)).map((row) => row.platformSku)).toEqual(["SKU-VALID"]);
  });

  it("creates an applied audit inbox for a manual complete-v2 publication so it can be voided", async () => {
    const { ledger, request } = await context();
    await db.salesRows.add({ ledgerId: ledger.id, workspaceId: DEFAULT_WORKSPACE_ID, batchId: "IMPORT-MANUAL", groupKey: "G-MANUAL", platformSku: "SKU-AUDIT", platformSkc: "SKC-AUDIT", quantity: 1, amount: 10 });
    const purchaseRecords = [record("MANUAL-R1", 4)];
    const source = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 });
    const published = await savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation: reconcile({ purchaseRecords, previewUnitCost: 4 }),
      sourceEnvelope: source,
      sourceName: "manual-v2.json",
    });

    expect(published.inboxId).toBeTruthy();
    expect(await db.erpCostInbox.get(published.inboxId)).toMatchObject({
      batchId: source.batchId,
      status: "applied",
      appliedBatchId: published.batchId,
      receivedVia: "manual-v2-import",
      envelope: expect.any(Object),
    });
    const publishedAudit = (await db.auditEvents.where("objectId").equals(published.batchId).toArray())
      .find((event) => event.action === "published");
    expect(publishedAudit.after.snapshot.inbox).toMatchObject({
      id: published.inboxId,
      status: "applied",
      appliedBatchId: published.batchId,
      envelope: expect.any(Object),
    });
    await voidPublishedErpCostBatch({ inboxId: published.inboxId, reason: "手工导入批次复核作废" });
    expect(await db.erpCostBatches.get(published.batchId)).toMatchObject({ status: "voided" });
  });

  it("rolls back formal publication when the linked inbox cannot transition to applied", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("ATOMIC-R1", 4)];
    const batch = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 });
    // A persisted pre-automatic-adoption receipt exercises the legacy publisher.
    const envelope = buildErpCostInboxEnvelope({ batch, deliveryId: "DELIVERY-ATOMIC-ROLLBACK" });
    const received = { id: 'INBOX-DELIVERY-ATOMIC-ROLLBACK', workspaceId: DEFAULT_WORKSPACE_ID, ledgerId: ledger.id, requestId: request.id, batchId: batch.batchId, deliveryId: envelope.deliveryId, envelope, status: 'loaded', receivedAt: envelope.sentAt };
    await db.erpCostInbox.add(received);
    const batchCountBefore = await db.erpCostBatches.count();
    const rowCountBefore = await db.erpCostRows.count();
    const auditCountBefore = await db.auditEvents.count();
    const failInboxUpdate = () => {
      throw new Error("simulated inbox write failure");
    };
    db.erpCostInbox.hook("updating", failInboxUpdate);

    try {
      await expect(savePublishedErpCostBatch({
        ledgerId: ledger.id,
        inboxId: received.id,
        requestId: request.id,
        reconciliation: reconcile({ purchaseRecords, previewUnitCost: 4 }),
        sourceEnvelope: batch,
      })).rejects.toThrow("simulated inbox write failure");
    } finally {
      db.erpCostInbox.hook("updating").unsubscribe(failInboxUpdate);
    }

    expect(await db.erpCostBatches.count()).toBe(batchCountBefore);
    expect(await db.erpCostRows.count()).toBe(rowCountBefore);
    expect(await db.auditEvents.count()).toBe(auditCountBefore);
    expect(await db.erpCostInbox.get(received.id)).toMatchObject({ status: "loaded" });
    expect(await db.ledgers.get(ledger.id)).not.toHaveProperty("costSummary");
  });

  it("rejects a stale envelope after its loaded inbox was deleted", async () => {
    const { ledger, request } = await context();
    const purchaseRecords = [record("REJECTED-R1", 4)];
    const batch = sourceEnvelope({ ledger, request, purchaseRecords, previewUnitCost: 4 });
    const received = await receiveErpCostInboxEnvelope({
      envelope: buildErpCostInboxEnvelope({ batch, deliveryId: "DELIVERY-REJECTED-DRAFT" }),
      receivedVia: "test",
    });
    await markErpCostInboxStatus(received.id, "loaded");
    await rejectErpCostInboxBatches({ ids: [received.id] });

    await expect(savePublishedErpCostBatch({
      ledgerId: ledger.id,
      requestId: request.id,
      reconciliation: reconcile({ purchaseRecords, previewUnitCost: 4 }),
      sourceEnvelope: batch,
    })).rejects.toThrow("收件批次");
    expect(await db.erpCostBatches.count()).toBe(0);
    expect(await db.erpCostRows.count()).toBe(0);
  });

  it("voids an applied batch without deleting its formal rows or source evidence", async () => {
    const { ledger, request } = await context();
    const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "DELIVERY-VOID" });

    const result = await voidPublishedErpCostBatch({
      inboxId: applied.inboxId,
      reason: "采购价录入错误，等待重新采集",
      voidedBy: "finance-1",
    });

    expect(result).toMatchObject({ batchId: applied.batchId, reopened: false, missingCount: 1 });
    expect(await db.erpCostBatches.get(applied.batchId)).toMatchObject({ status: "voided", voidReason: "采购价录入错误，等待重新采集" });
    expect(await db.erpCostInbox.get(applied.inboxId)).toMatchObject({ status: "voided", voidedBatchId: applied.batchId });
    expect(await db.erpCostRows.where("batchId").equals(applied.batchId).count()).toBe(1);
    expect((await db.erpCostBatches.get(applied.batchId)).sourceContract.warehouseEvidence).toHaveLength(1);
    expect(await getLatestLedgerCosts(ledger.id)).toEqual([]);
    expect(await db.ledgers.get(ledger.id)).toMatchObject({ status: "cost_pending", costSummary: { missingCount: 1 } });
  });

  it("reopens a finalized ledger with a reason and preserves the previous profit snapshot in audit", async () => {
    const { ledger, request } = await context();
    const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "DELIVERY-FINAL" });
    // An existing pre-v15 snapshot keeps the legacy ERP void/reopen behavior.
    await db.ledgers.update(ledger.id, { status: "finalized", profitSummary: { revenue: 10, purchaseCost: 4, profit: 6 }, finalizedAt: "2026-08-31", formulaVersion: "profit@1" });
    await db.profitLines.add({ workspaceId: ledger.workspaceId, ledgerId: ledger.id, platformSku: "SKU-AUDIT", profit: 6 });

    await expect(voidPublishedErpCostBatch({ inboxId: applied.inboxId, reason: "", voidedBy: "finance-2" })).rejects.toThrow("必须填写原因");
    await voidPublishedErpCostBatch({ inboxId: applied.inboxId, reason: "月末复核发现采购单关联错误", voidedBy: "finance-2" });

    expect(await db.profitLines.where("ledgerId").equals(ledger.id).count()).toBe(0);
    const reopened = await db.ledgers.get(ledger.id);
    expect(reopened).toMatchObject({ status: "cost_pending" });
    expect(reopened).not.toHaveProperty("profitSummary");
    expect(reopened).not.toHaveProperty("finalizedAt");
    const audit = (await db.auditEvents.where("objectId").equals(ledger.id).toArray()).find((event) => event.action === "reopened_for_cost_recalculation");
    expect(audit.before).toMatchObject({ status: "finalized", reason: "月末复核发现采购单关联错误", snapshot: { profitLines: [expect.objectContaining({ platformSku: "SKU-AUDIT", profit: 6 })] } });
    const voidAudit = (await db.auditEvents.where("objectId").equals(applied.batchId).toArray()).find((event) => event.action === "voided");
    expect(voidAudit.after).toMatchObject({
      transitionId: audit.after.transitionId,
      voidedBatchId: applied.batchId,
      reason: audit.after.reason,
    });
    expect(voidAudit.actorId).toBe(audit.actorId);
    expect(voidAudit.createdAt).toBe(audit.createdAt);
  });

  it("rejects ordinary voiding for a locked ledger", async () => {
    const { ledger, request } = await context();
    const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "DELIVERY-LOCKED" });
    await db.ledgers.update(ledger.id, { status: "locked", lockedAt: "2026-08-27T00:00:00.000Z", lockedBy: "finance-1" });
    await expect(voidPublishedErpCostBatch({ inboxId: applied.inboxId, reason: "测试", voidedBy: "finance-2" })).resolves.toBeDefined();
    expect(await db.erpCostBatches.get(applied.batchId)).toMatchObject({ status: "voided" });
  });

  it("does not fall back to an older formal cost after voiding the latest batch and allows a new batch to replace the tombstone", async () => {
    const { ledger, request } = await context();
    const older = await publishAppliedInbox({ ledger, request, unitPrice: 3, deliveryId: "DELIVERY-OLD", generatedAt: "2026-08-20T00:00:00.000Z" });
    await db.erpCostRows.where("batchId").equals(older.batchId).modify({ publishedAt: "2026-08-20T00:00:00.000Z" });
    const latest = await publishAppliedInbox({ ledger, request, unitPrice: 5, deliveryId: "DELIVERY-LATEST", generatedAt: "2026-08-21T00:00:00.000Z" });
    await db.erpCostRows.where("batchId").equals(latest.batchId).modify({ publishedAt: "2026-08-21T00:00:00.000Z" });
    expect((await getLatestLedgerCosts(ledger.id))[0].unitCost).toBe(5);

    await voidPublishedErpCostBatch({ inboxId: latest.inboxId, reason: "最新批次错误", voidedBy: "finance-1" });
    expect(await getLatestLedgerCosts(ledger.id)).toEqual([]);

    const replacement = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "DELIVERY-REPLACEMENT", generatedAt: "2026-08-22T00:00:00.000Z" });
    await db.erpCostRows.where("batchId").equals(replacement.batchId).modify({ publishedAt: "2026-08-22T00:00:00.000Z" });
    expect((await getLatestLedgerCosts(ledger.id))[0].unitCost).toBe(4);
  });

  it("allows a human to physically delete a non-finalized ledger after ERP lifecycle records exist", async () => {
    const { ledger, request } = await context();
    const applied = await publishAppliedInbox({ ledger, request, unitPrice: 4, deliveryId: "DELIVERY-NODELETE" });
    await deleteMonthlyLedger(ledger.id);

    expect(await db.ledgers.get(ledger.id)).toBeUndefined();
    expect(await db.erpCostBatches.get(applied.batchId)).toBeUndefined();
    expect(await db.erpCostInbox.get(applied.inboxId)).toBeUndefined();
    expect(await db.erpCostRows.where("batchId").equals(applied.batchId).count()).toBe(0);
  });
});
