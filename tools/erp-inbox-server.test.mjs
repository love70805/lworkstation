import assert from "node:assert/strict";
import crypto from 'node:crypto';
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {createInboxDisk} from './erp-inbox-disk.mjs';
import {
  createInvalidDirectV2Fixtures,
  createValidDirectV2Envelope,
} from "./fixtures/erp-direct-v2-contract.mjs";

const port = 18790 + Math.floor(Math.random() * 1000);
const spoolPath = path.join(os.tmpdir(), `shopeers-erp-inbox-test-${process.pid}.json`);
const serverPath = fileURLToPath(new URL("./erp-inbox-server.mjs", import.meta.url));
const base = `http://127.0.0.1:${port}`;
const capability = "erp-inbox-test-capability-0123456789abcdef";
async function persistedRecords() {
  const disk=createInboxDisk(spoolPath),entries=await disk.load();
  return Promise.all(entries.map(async entry=>({...entry.metadata,...(entry.ref?{envelope:await disk.evidence(entry.ref)}:{})})));
}

const selectionCapture = {
  schemaVersion: 1,
  requestId: "selection-request-001",
  source: "1688",
  sourceUrl: "https://detail.1688.com/offer/998877.html",
  capturedAt: Date.now(),
  extractorVersion: "1.2.0",
  product: {
    name: "测试商品",
    sourceProductId: "998877",
    imageUrl: "https://cbu01.alicdn.com/img/test.jpg",
    purchasePrice: 8.8,
    shippingFee: 3,
    purchaseQty: 2,
    skus: [{ spec: "红色", sourceSkuId: "SRC-RED", purchasePrice: 8.8, imageUrl: "https://cbu01.alicdn.com/img/red.jpg", purchaseQty: 2, lineSubtotal: 17.6 }],
  },
  warnings: [],
};

const selectionDelivery = { captureId: "SEL-LEGACY-1", deliveryId: "SEL-DELIVERY-LEGACY-1" };
await fs.writeFile(spoolPath, JSON.stringify([{ kind: "selection-capture", ...selectionDelivery, workspaceId: "workspace-sales-a", ownerId: "sales-a", visibility: "private", status: "pending", receivedAt: new Date().toISOString(), envelope: selectionCapture }]));
const missingCapabilityChild = spawn(process.execPath, [serverPath], {
  windowsHide: true,
  env: {
    ...process.env,
    SHOPEERS_ERP_INBOX_PORT: String(port + 2000),
    SHOPEERS_ERP_INBOX_FILE: `${spoolPath}.missing-capability`,
    SHOPEERS_ERP_INBOX_CAPABILITY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let missingCapabilityError = "";
missingCapabilityChild.stderr.on("data", (chunk) => { missingCapabilityError += String(chunk); });
const missingCapabilityExit = await new Promise((resolve, reject) => {
  missingCapabilityChild.once("error", reject);
  missingCapabilityChild.once("exit", resolve);
});
assert.equal(missingCapabilityExit, 1);
assert.match(missingCapabilityError, /SHOPEERS_ERP_INBOX_CAPABILITY/);
await fs.rm(`${spoolPath}.missing-capability`, { force: true });
const child = spawn(process.execPath, [serverPath], {
  windowsHide: true,
  env: {
    ...process.env,
    SHOPEERS_ERP_INBOX_PORT: String(port),
    SHOPEERS_ERP_INBOX_FILE: spoolPath,
    SHOPEERS_ERP_INBOX_CAPABILITY: capability,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverStdout = "";
let serverStderr = "";
child.stdout.on("data", (chunk) => { serverStdout += String(chunk); });
child.stderr.on("data", (chunk) => { serverStderr += String(chunk); });

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ERP 收件服务启动超时。")), 5000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("listening")) { clearTimeout(timer); resolve(); }
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`ERP 收件服务提前退出：${code}`)));
  });

  const authorizedFetch = (url, options = {}) => globalThis.fetch(url, {
    ...options,
    headers: { authorization: `Bearer ${capability}`, ...(options.headers || {}) },
  });
  const fetch = authorizedFetch;
  const rawPost = (pathname, body, token = capability) => globalThis.fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const registerDirectContext = async (payload) => {
    const batch = payload?.batch;
    if (!batch || payload?.status === "acknowledged") return;
    const expectedSkus = [...new Map((Array.isArray(batch.rows) ? batch.rows : [])
      .filter((row) => row?.platformSku && row?.platformSkc && row?.ledgerScopeRole !== "auxiliary")
      .map((row) => [String(row.platformSku).normalize("NFKC").trim().toUpperCase(), {
        platformSku: row.platformSku,
        platformSkc: row.platformSkc,
      }])).values()];
    await rawPost("/erp/v1/requests", {
      request: {
        id: batch.requestId,
        workspaceId: batch.workspaceId,
        ledgerId: batch.ledgerId,
        platformSkcs: batch.query?.platformSkcs,
      },
      expectedSkus,
    });
  };
  const post = async (pathname, body) => {
    if (pathname === "/erp/v1/cost-batches" && body?.batch) await registerDirectContext(body);
    return rawPost(pathname, body);
  };

  let response = await globalThis.fetch(`${base}/erp/v1/status`);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("access-control-allow-private-network"), null);

  const challenge = crypto.randomBytes(32).toString('hex');
  response = await globalThis.fetch(`${base}/erp/v1/identity?challenge=${challenge}`);
  assert.equal(response.status, 200);
  const identityProof = await response.json();
  assert.deepEqual(Object.keys(identityProof).sort(), ['challenge', 'proof']);
  assert.equal(identityProof.challenge, challenge);
  assert.equal(identityProof.proof, crypto.createHmac('sha256', capability).update('lworkstation-inbox-identity@1\0').update(challenge).digest('hex'));
  for (const value of ['', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), `${challenge}&extra=1`]) {
    assert.equal((await globalThis.fetch(`${base}/erp/v1/identity?challenge=${value}`)).status, 400);
  }
  assert.equal((await globalThis.fetch(`${base}/erp/v1/identity?challenge=${challenge}`, { method: 'POST' })).status, 400);

  for (const [method, pathname] of [
    ["GET", "/erp/v1/status"],
    ["GET", "/erp/v1/requests"],
    ["GET", "/erp/v1/cost-batches"],
    ["GET", "/erp/v1/extension-status"],
    ["POST", "/erp/v1/requests"],
    ["POST", "/erp/v1/cost-results"],
    ["POST", "/erp/v1/cost-batches"],
    ["POST", "/erp/v1/extension-status"],
    ["GET", "/selection/v1/status"],
    ["GET", "/selection/v1/context"],
    ["GET", "/selection/v1/captures"],
    ["GET", "/selection/v1/extension-status"],
    ["POST", "/selection/v1/context"],
    ["POST", "/selection/v1/captures"],
    ["POST", "/selection/v1/captures/ack"],
    ["POST", "/selection/v1/extension-status"],
  ]) {
    response = await globalThis.fetch(`${base}${pathname}`, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    });
    assert.equal(response.status, 401, `${method} ${pathname}`);
    assert.equal(response.headers.get("access-control-allow-origin"), null, pathname);
    assert.equal(response.headers.get("access-control-allow-private-network"), null, pathname);
  }

  response = await globalThis.fetch(`${base}/selection/v1/captures?workspaceId=workspace-other`, {
    headers: { authorization: "Bearer wrong-capability" },
  });
  assert.equal(response.status, 401);

  response = await globalThis.fetch(`${base}/selection/v1/status`, {
    method: "OPTIONS",
    headers: { "access-control-request-private-network": "true" },
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("access-control-allow-private-network"), null);

  response = await fetch(`${base}/selection/v1/status`, { method: "OPTIONS" });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("access-control-allow-private-network"), null);

  response = await fetch(`${base}/erp/v1/status`);
  assert.equal(response.status, 200);
  let runtimeStatus = await response.json();
  assert.equal(runtimeStatus.application, "shopeers-erp-inbox");
  assert.equal(runtimeStatus.apiVersion, 2);
  response = await fetch(`${base}/erp/v1/cost-batches`);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "INVALID_INBOX_QUERY");

  response = await rawPost("/erp/v1/cost-batches", createValidDirectV2Envelope());
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_REQUEST_NOT_FOUND");
  response = await post("/erp/v1/cost-batches", createValidDirectV2Envelope());
  assert.equal(response.status, 202);
  response = await post("/erp/v1/cost-batches", createValidDirectV2Envelope());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).idempotent, true);
  const changedDirectReplay = createValidDirectV2Envelope();
  changedDirectReplay.batch.rows[0].unitCost += 1;
  changedDirectReplay.batch.rows[0].previewUnitCost += 1;
  response = await post("/erp/v1/cost-batches", changedDirectReplay);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_DIRECT_DELIVERY_CONFLICT");
  for (const [label, mutate] of [
    ["ledger scope role", (payload) => { payload.batch.rows[0].ledgerScopeRole = "auxiliary"; }],
    ["purchase confirmation", (payload) => { payload.batch.warehouseEvidence[0].purchaseRecords[0].confirmed = true; }],
    ["manual row decision", (payload) => { payload.batch.rows[0].manualUnitPrice = 4; }],
  ]) {
    const changedDecisionReplay = createValidDirectV2Envelope();
    mutate(changedDecisionReplay);
    response = await rawPost("/erp/v1/cost-batches", changedDecisionReplay);
    assert.equal(response.status, 409, label);
    assert.equal((await response.json()).error, "ERP_DIRECT_DELIVERY_CONFLICT", label);
  }
  const changedScopeReplay = createValidDirectV2Envelope();
  changedScopeReplay.batch.workspaceId = "workspace-direct-conflict";
  changedScopeReplay.batch.ledgerId = "ledger-direct-conflict";
  changedScopeReplay.batch.requestId = "request-direct-conflict";
  await rawPost("/erp/v1/requests", {
    request: {
      id: changedScopeReplay.batch.requestId,
      workspaceId: changedScopeReplay.batch.workspaceId,
      ledgerId: changedScopeReplay.batch.ledgerId,
      platformSkcs: changedScopeReplay.batch.query.platformSkcs,
    },
    expectedSkus: [{ platformSku: "SKU-SHARED-DIRECT-V2", platformSkc: "SKC-SHARED-A" }],
  });
  response = await rawPost("/erp/v1/cost-batches", changedScopeReplay);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_DIRECT_DELIVERY_CONFLICT");
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-direct-conflict&includeHistory=true`);
  assert.equal((await response.json()).records[0].status, "registered");
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-shared-direct-v2&ledgerId=ledger-shared-direct-v2`);
  const sharedDirectRecords = (await response.json()).records;
  assert.equal(sharedDirectRecords.length, 1);
  const [sharedDirectRecord] = sharedDirectRecords;
  assert.equal(sharedDirectRecord.envelope.batch.summary.querySkcCount, 2);
  assert.deepEqual(sharedDirectRecord.envelope.batch.query.platformSkcs.map((item) => item.platformSkc), ["SKC-SHARED-A", "skc-shared-b", "ＳＫＣ－ＳＨＡＲＥＤ－Ａ"]);

  for (const { id, payload } of createInvalidDirectV2Fixtures()) {
    response = await post("/erp/v1/cost-batches", payload);
    assert.equal(response.status, 400, id);
  }

  response = await post("/erp/v1/extension-status", {
    extensionId: "erp-assistant",
    version: "8.0.1",
    pageUrl: "https://www.zhuolinkeji.cn/view/system/purchaseOrderModule/purchasingManagement.html",
    ready: true,
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/extension-status`);
  assert.equal(response.status, 200);
  let extensionStatus = await response.json();
  assert.equal(extensionStatus.online, true);
  assert.equal(extensionStatus.records[0].version, "8.0.1");

  // A fresh timestamp from a previous service instance is history, not a
  // current installation/page signal after an application update/restart.
  const priorSessionSpool=await persistedRecords();
  priorSessionSpool.push({kind:'extension-status',extensionId:'erp-assistant-installation',version:'8.0.55',ready:false,context:'extension-background',inboxInstanceId:'previous-service-instance',lastSeenAt:new Date().toISOString()});
  await fs.writeFile(spoolPath,JSON.stringify(priorSessionSpool));
  response=await fetch(`${base}/erp/v1/extension-status`);
  extensionStatus=await response.json();
  assert.equal(extensionStatus.records.find(item=>item.extensionId==='erp-assistant-installation').online,false);
  assert.equal(extensionStatus.records.find(item=>item.extensionId==='erp-assistant-installation').version,'8.0.55');
  assert.equal(extensionStatus.records.find(item=>item.extensionId==='erp-assistant').online,true);
  await post('/erp/v1/extension-status',{extensionId:'erp-assistant-installation',version:'8.0.57',ready:false});
  response=await fetch(`${base}/erp/v1/extension-status`);
  extensionStatus=await response.json();
  assert.equal(extensionStatus.online,true);
  assert.equal(extensionStatus.records.find(item=>item.extensionId==='erp-assistant-installation').online,true);

  const legacyBytes = await fs.readFile(spoolPath, "utf8");
  for (const [method, route] of [["POST", "/selection/v1/extension-status"], ["GET", "/selection/v1/extension-status"], ["POST", "/selection/v1/context"], ["GET", "/selection/v1/context"], ["POST", "/selection/v1/captures"]]) {
    response = method === "GET" ? await fetch(base + route) : await post(route, selectionCapture);
    assert.equal(response.status, 410);
    assert.equal((await response.json()).code, "SELECTION_CAPTURE_RETIRED");
  }
  assert.equal(await fs.readFile(spoolPath, "utf8"), legacyBytes, "retired endpoints do not rewrite or delete legacy evidence");
  response = await fetch(base + "/selection/v1/status");
  assert.equal((await response.json()).retired, true);
  response = await fetch(base + "/selection/v1/captures?workspaceId=workspace-sales-b&memberId=sales-a");
  assert.deepEqual((await response.json()).records, [], "legacy deliveries remain isolated by workspace");
  response = await fetch(base + "/selection/v1/captures?workspaceId=workspace-sales-a&memberId=sales-b");
  assert.deepEqual((await response.json()).records, [], "private legacy deliveries remain isolated by member");
  response = await fetch(`${base}/selection/v1/captures?workspaceId=workspace-sales-a&memberId=sales-a`);
  assert.equal(response.status, 200);
  const pendingSelection = await response.json();
  assert.equal(pendingSelection.records.length, 1);
  assert.equal(pendingSelection.records[0].visibility, "private");
  assert.equal(pendingSelection.records[0].ownerId, "sales-a");
  assert.equal(pendingSelection.records[0].envelope.product.skus[0].sourceSkuId, "SRC-RED");
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-sales-a`);
  assert.deepEqual((await response.json()).records, []);
  response = await post("/erp/v1/cost-batches", { deliveryId: selectionDelivery.deliveryId, workspaceId: "workspace-sales-a", status: "acknowledged" });
  assert.equal(response.status, 404);
  response = await fetch(`${base}/selection/v1/captures?workspaceId=workspace-sales-a&memberId=sales-a`);
  assert.equal((await response.json()).records.length, 1);
  response = await post("/selection/v1/captures/ack", { deliveryId: selectionDelivery.deliveryId, workspaceId: "workspace-sales-b" });
  assert.equal(response.status, 404);
  response = await post("/selection/v1/captures/ack", { deliveryId: selectionDelivery.deliveryId, workspaceId: "workspace-sales-a" });
  assert.equal(response.status, 200);

  const request = (id, sku) => ({
    request: { id, workspaceId: "workspace-test", ledgerId: `ledger-${id}`, platformSkcs: [{ platformSkc: `SKC-${id}` }] },
    expectedSkus: [{ platformSku: sku, platformSkc: `SKC-${id}` }],
  });
  const erpBaseline = {
    application: "ERP Assistant",
    version: "8.0.0",
    releaseSha256: "199561b86755b93000f3fc0197e8cd4ed5e699072a76d11d48e00c18f8e4a0ed",
  };
  const directInboxFixture = ({
    outerVersion = 2,
    innerVersion = 2,
    deliveryId,
    batchId,
    workspaceId,
    ledgerId,
    requestId,
    platformSkc = "SKC-DIRECT",
    rows,
    warehouseEvidence,
    sourceMeta,
    sentAt = "2026-08-19T08:00:00.000Z",
  }) => {
    const normalizedRows = rows.map((row, index) => {
      const warehouseSku = String(row.warehouseSku ?? "").trim();
      return {
        ...row,
        evidenceRef: row.evidenceRef ?? `warehouse:${warehouseSku.normalize("NFKC").toUpperCase()}`,
        sourceRow: row.sourceRow ?? index + 1,
      };
    });
    const warehouseSkuCount = new Set(normalizedRows.map((row) => String(row.warehouseSku).normalize("NFKC").toUpperCase())).size;
    return {
      type: "shopeers.erp.cost.batch",
      source: "erp-assistant-v8",
      format: "shopeers-erp-cost-inbox",
      formatVersion: outerVersion,
      deliveryId,
      sentAt,
      transport: "local-http",
      baseline: erpBaseline,
      batch: {
        format: "shopeers-erp-cost-batch",
        formatVersion: innerVersion,
        batchId,
        workspaceId,
        ledgerId,
        requestId,
        generatedAt: sentAt,
        complete: true,
        status: "completed",
        currency: "CNY",
        baseline: erpBaseline,
        algorithmVersion: "erp-v8.0-compatible@1",
        query: { unit: "platform_skc", platformSkcs: [{ platformSkc }] },
        summary: {
          outputRowCount: normalizedRows.length,
          warehouseSkuCount,
          mappingFallbackCount: normalizedRows.filter((row) => Boolean(row.mappingFallback)).length,
          querySkcCount: 1,
        },
        sourceMeta,
        rows: normalizedRows,
        warehouseEvidence: warehouseEvidence ?? normalizedRows.map((row) => ({
          warehouseSku: row.warehouseSku,
          evidenceComplete: true,
          purchaseRecords: [],
        })),
      },
    };
  };

  response = await post("/erp/v1/requests", request("A", "SKU-A"));
  assert.equal(response.status, 202);
  response = await post("/erp/v1/requests", request("A", "SKU-A"));
  assert.deepEqual(await response.json(), { accepted: true, idempotent: true, requestId: "A", status: "registered" });
  const periodRequest = request("PERIOD", "SKU-PERIOD");
  periodRequest.request.ledgerPeriod = "2026-08";
  response = await post("/erp/v1/requests", periodRequest);
  assert.equal(response.status, 202);
  response = await post("/erp/v1/requests", periodRequest);
  assert.equal((await response.json()).idempotent, true);
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-test`);
  assert.equal((await response.json()).records.find((row) => row.requestId === "PERIOD").ledgerPeriod, "2026-08");
  response = await post("/erp/v1/requests", { ...periodRequest, request: { ...periodRequest.request, ledgerPeriod: "2026-09" } });
  assert.equal(response.status, 409, "same ID cannot change its trusted month");
  response = await post("/erp/v1/requests", { ...periodRequest, request: { ...periodRequest.request, ledgerPeriod: null } });
  assert.equal(response.status, 409, "same ID cannot drop its trusted month");
  for (const ledgerPeriod of ["2026-13", "2026-00", "2026-8", "", 202608]) {
    response = await post("/erp/v1/requests", { ...periodRequest, request: { ...periodRequest.request, id: "INVALID-PERIOD", ledgerPeriod } });
    assert.equal(response.status, 400);
  }
  response = await post("/erp/v1/requests", { ...request("A", "SKU-A"), request: { ...request("A", "SKU-A").request, ledgerPeriod: "2026-08" } });
  assert.equal(response.status, 409, "legacy IDs cannot be silently rebound to a month");
  response = await fetch(`${base}/erp/v1/requests?includeHistory=true`);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "INVALID_ERP_REQUEST_QUERY");
  await post("/erp/v1/requests", {
    request: { id: "CROSS-WORKSPACE-A", workspaceId: "workspace-cross-a", ledgerId: "ledger-cross-a", platformSkcs: [{ platformSkc: "SKC-CROSS" }] },
    expectedSkus: [{ platformSku: "SKU-CROSS-A", platformSkc: "SKC-CROSS" }],
  });
  await post("/erp/v1/requests", {
    request: { id: "CROSS-WORKSPACE-B", workspaceId: "workspace-cross-b", ledgerId: "ledger-cross-b", platformSkcs: [{ platformSkc: "ＳＫＣ－ＣＲＯＳＳ" }] },
    expectedSkus: [{ platformSku: "SKU-CROSS-B", platformSkc: "SKC-CROSS" }],
  });
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-cross-a&includeHistory=true`);
  assert.deepEqual((await response.json()).records.map((item) => item.requestId), ["CROSS-WORKSPACE-A"]);
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-cross-missing&includeHistory=true`);
  assert.deepEqual((await response.json()).records, []);
  const requestSnapshotAt = new Date().toISOString();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await post("/erp/v1/requests", request("AFTER-SNAPSHOT", "SKU-AFTER"));
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-test&registeredBefore=${encodeURIComponent(requestSnapshotAt)}`);
  const snapshotRequests = await response.json();
  assert.equal(snapshotRequests.records.some((item) => item.requestId === "A"), true);
  assert.equal(snapshotRequests.records.some((item) => item.requestId === "AFTER-SNAPSHOT"), false);

  response = await post("/erp/v1/cost-results", {
    requestId: "A",
    ledgerId: "ledger-WRONG",
    workspaceId: "workspace-test",
    querySkcs: ["SKC-A"],
    resultDeliveryId: "RESULT-WRONG-LEDGER",
    rows: [{ platformSku: "SKU-A", warehouseSku: "WH-A", unitCost: 4 }],
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_REQUEST_SCOPE_MISMATCH");

  response = await post("/erp/v1/cost-results", {
    requestId: "A",
    ledgerId: "ledger-A",
    workspaceId: "workspace-test",
    querySkcs: ["SKC-OTHER"],
    resultDeliveryId: "RESULT-WRONG-SKC",
    rows: [{ platformSku: "SKU-A", warehouseSku: "WH-A", unitCost: 4 }],
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_REQUEST_SCOPE_MISMATCH");

  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-MISSING-SCOPE",
    rows: [{ platformSku: "SKU-UNKNOWN", warehouseSku: "WH-X", unitCost: 1 }],
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "INVALID_ERP_RESULT_CONTEXT");

  for (const [missingField, body] of [
    ["resultDeliveryId", { requestId: "A", ledgerId: "ledger-A", querySkcs: ["SKC-A"], rows: [{ platformSku: "SKU-A", warehouseSku: "WH-A", unitCost: 4 }] }],
    ["requestId", { resultDeliveryId: "RESULT-MISSING-REQUEST", ledgerId: "ledger-A", querySkcs: ["SKC-A"], rows: [{ platformSku: "SKU-A", warehouseSku: "WH-A", unitCost: 4 }] }],
    ["ledgerId", { resultDeliveryId: "RESULT-MISSING-LEDGER", requestId: "A", querySkcs: ["SKC-A"], rows: [{ platformSku: "SKU-A", warehouseSku: "WH-A", unitCost: 4 }] }],
    ["querySkcs", { resultDeliveryId: "RESULT-MISSING-QUERY", requestId: "A", ledgerId: "ledger-A", meta: { filters: { sku: "SKC-A" } }, rows: [{ platformSku: "SKU-A", warehouseSku: "WH-A", unitCost: 4 }] }],
  ]) {
    response = await post("/erp/v1/cost-results", body);
    assert.equal(response.status, 400, missingField);
  }

  const acceptedResultPayload = {
    requestId: "A",
    ledgerId: "ledger-A",
    workspaceId: "workspace-test",
    querySkcs: ["ＳＫＣ－Ａ"],
    resultDeliveryId: "RESULT-A-STABLE",
    rows: [{
      platformSku: "SKU-A",
      platformSkc: "SKC-A",
      warehouseSku: "WH-A",
      supplierName: "义乌市鑫颉日用品有限公司",
      supplier1688Url: "https://detail.1688.com/offer/900000000011.html",
      imageUrl: "https://images.example/product-a.jpg",
      attribute: "红色/M",
      purchaseCatalog: { picturesLinking: "https://images.example.invalid/warehouse.jpg", pictureLink1688: "https://images.example.invalid/1688.jpg", purchaseSpecificationAndModel1688: "采购规格", purchaseProportion1688: "1-1", purchaseOrderDetailId: "DETAIL-CATALOG", purchaseOrderId: "PO-CATALOG", purchaseOrderNo: "PO-CATALOG", lineNumber: 0, supplierId: "SUPPLIER-CATALOG", barcodeSkuid: "", barcodeSkcid: null },
      catalogMappings: [
        { platformSku: "SKU-A", platformSkc: "SKC-A", warehouseSku: "WH-A", productName: "ERP 商品甲", imageUrl: "https://images.example/product-a.jpg", attribute: "红色/M", storeName: "店铺甲", articleNumber: "GOODS-A", platform: "Shein" },
        { platformSku: "SKU-B", platformSkc: "SKC-A", warehouseSku: "WH-B", productName: "ERP 商品乙", attribute: "蓝色/L" },
        { platformSku: "SKU-A", platformSkc: "SKC-CONFLICT", warehouseSku: "WH-A", attribute: "有冲突" },
      ],
      supplier1688Links: [
        { type: "product", url: "https://detail.1688.com/offer/900000000011.html?trace=erp", supplierName: "义乌市鑫颉日用品有限公司" },
        { type: "store", url: "https://xinjie.1688.com/page/offerlist.htm", supplierName: "义乌市鑫颉日用品有限公司" },
        { type: "product", url: "https://xinjie.1688.com/page/offerlist.htm" },
      ],
      costNature: "formal",
      manualUnitPrice: 2.5,
      anomalyConfirmed: true,
      costWarningCount: 1,
      costWarningReasons: ["unit_price_one"],
      costWarningRecords: [{
        recordId: "R-1",
        unitPrice: 1,
        reasons: ["unit_price_one"],
        confirmed: true,
        manualUnitPrice: 2.5,
        confirmedAt: "2026-08-11T08:00:00.000Z",
      }],
      unitCost: 0,
    }],
    sourceMeta: {
      orderCount: 12,
      costWarningCount: 1,
      extensionVersion: "8.0.12",
      collectionMethod: 'bulk_export', bulkSourceSha256: 'a'.repeat(64), bulkSourceRows: 12,
      bulkExportCount: 1, bulkMappingRequests: 2, bulkBoundaryOrders: 0,
      filters: { token: "must-not-leak" },
      manualDecision: "must-not-leak",
    },
    warehouseEvidence: {
      formatVersion: 1,
      warehouses: [{
        warehouseSku: "WH-A",
        purchaseRecords: [
          { recordId: "R-1", unitPrice: 1, quantity: 2, eligible: true, selectedForPreview: true, confirmed: true, imageUrl: "https://images.example/detail-a.jpg", attribute: "采购属性甲", supplierName: "旧采购供应商", supplier1688Links: [{ type: "store", url: "https://old.1688.com/", supplierName: "旧采购供应商" }], purchaseCatalog: { picturesLinking: "https://images.example.invalid/detail.jpg", purchaseSpecificationAndModel1688: "同行采购规格", purchaseProportion1688: "2-1", lineNumber: 0, purchaseOrderDetailId: "DETAIL-1" } },
          { recordId: "R-2", unitPrice: 1.99, quantity: 5, amountBasis: "purchase_total", totalPrice: 9.95, purchaseUnitPrice: 1.49, serviceUnitPrice: 0.5, eligible: true, selectedForPreview: false },
        ],
      }],
      excludedOrders: [{ purchaseOrderId: "PO-CANCELLED", warehouseSku: "WH-A", exclusionReasons: ["cancelled_or_closed"] }],
      excludedDetails: [{ recordId: "R-CURRENT", warehouseSku: "WH-A", exclusionReasons: ["current_month"] }],
    },
  };
  for (const [index, mutate] of [value => { value.rows[0].platformSku = "SKU-UNUSED"; }, value => { value.rows[0].platformSkc = "SKC-OTHER"; }, value => { value.rows[0].catalogMappings = [{ platformSku: "SKU-UNUSED", platformSkc: "SKC-A", warehouseSku: "WH-A" }]; }].entries()) {
    const exact = structuredClone(acceptedResultPayload);
    exact.resultDeliveryId = "EXACT-OUTSIDE-" + index;
    exact.sourceMeta.platformScopePolicy = "ledger_platform_pair";
    if (index < 2) exact.rows[0].catalogMappings = [];
    mutate(exact);
    response = await post("/erp/v1/cost-results", exact);
    assert.equal(response.status, 400, "exact deliveries cannot widen a registered platform pair");
  }
  for (const [index, mutate] of [value => { delete value.sourceMeta.bulkSourceSha256; }, value => { value.sourceMeta.bulkSourceRows = 1.5; }, value => { value.sourceMeta.bulkSourceRows = '12'; }].entries()) {
    const invalidBulk = structuredClone(acceptedResultPayload);
    invalidBulk.resultDeliveryId = 'INVALID-BULK-' + index;
    mutate(invalidBulk);
    response = await post('/erp/v1/cost-results', invalidBulk);
    assert.equal(response.status, 400, 'invalid bulk provenance must not enter the durable inbox');
  }
  response = await post("/erp/v1/cost-results", acceptedResultPayload);
  assert.equal(response.status, 202);
  const delivered = await response.json();
  assert.equal(delivered.requestId, "A");
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-test&ledgerId=ledger-A`);
  assert.equal(response.status, 200);
  const firstPending = await response.json();
  assert.equal(firstPending.records[0].envelope.batch.rows[0].supplier1688Url, "https://detail.1688.com/offer/900000000011.html");
  const catalogRow = firstPending.records[0].envelope.batch.rows[0];
  assert.equal(catalogRow.imageUrl, "https://images.example/product-a.jpg");
  assert.equal(catalogRow.attribute, "红色/M");
  assert.equal(catalogRow.purchaseCatalog.purchaseProportion1688, "1-1");
  assert.equal(catalogRow.purchaseCatalog.lineNumber, "0");
  assert.equal(catalogRow.purchaseCatalog.barcodeSkuid, null);
  assert.equal(catalogRow.purchaseCatalog.barcodeSkcid, null);
  assert.equal(Object.keys(catalogRow.purchaseCatalog).length, 14);
  assert.equal(catalogRow.catalogMappings.length, 3);
  assert.equal(catalogRow.catalogMappings[1].attribute, "蓝色/L");
  assert.equal(catalogRow.catalogMappings[0].storeName, "店铺甲");
  assert.equal(catalogRow.supplier1688Links.length, 2, "typed store/product links cannot replace each other");
  assert.equal(catalogRow.supplier1688Links[0].url, "https://detail.1688.com/offer/900000000011.html");
  assert.equal(firstPending.records[0].envelope.formatVersion, 2);
  assert.equal(firstPending.records[0].envelope.batch.formatVersion, 2);
  assert.equal(firstPending.records[0].envelope.batch.rows[0].previewUnitCost, 0);
  assert.equal(firstPending.records[0].envelope.batch.rows[0].costRole, "preview");
  assert.equal(firstPending.records[0].envelope.batch.rows[0].manualUnitPrice, undefined);
  assert.equal(firstPending.records[0].envelope.batch.rows[0].anomalyConfirmed, undefined);
  assert.equal(firstPending.records[0].envelope.batch.sourceMeta.extensionVersion, "8.0.12");
  for (const field of ['collectionMethod', 'bulkSourceSha256', 'bulkSourceRows', 'bulkExportCount', 'bulkMappingRequests', 'bulkBoundaryOrders']) {
    assert.equal(firstPending.records[0].envelope.batch.sourceMeta[field], acceptedResultPayload.sourceMeta[field], field + ' survives HTTP and durable evidence');
  }
  assert.equal(firstPending.records[0].envelope.batch.sourceMeta.filters, undefined);
  assert.equal(firstPending.records[0].envelope.batch.sourceMeta.manualDecision, undefined);
  assert.equal(firstPending.records[0].envelope.batch.warehouseEvidence[0].purchaseRecords.length, 2);
  assert.equal(firstPending.records[0].envelope.batch.warehouseEvidence[0].purchaseRecords[0].confirmed, undefined);
  const catalogRecord = firstPending.records[0].envelope.batch.warehouseEvidence[0].purchaseRecords[0];
  const purchaseTotalRecord = firstPending.records[0].envelope.batch.warehouseEvidence[0].purchaseRecords[1];
  assert.equal(purchaseTotalRecord.amountBasis, 'purchase_total');
  assert.equal(purchaseTotalRecord.totalPrice, 9.95);
  assert.equal(purchaseTotalRecord.purchaseUnitPrice, 1.49);
  assert.equal(purchaseTotalRecord.serviceUnitPrice, 0.5);
  assert.equal(catalogRecord.imageUrl, "https://images.example/detail-a.jpg");
  assert.equal(catalogRecord.attribute, "采购属性甲");
  assert.equal(catalogRecord.supplier1688Links[0].supplierName, "旧采购供应商");
  assert.equal(catalogRecord.purchaseCatalog.purchaseSpecificationAndModel1688, "同行采购规格");
  assert.equal(catalogRecord.purchaseCatalog.purchaseProportion1688, "2-1");
  assert.equal(catalogRecord.purchaseCatalog.purchaseOrderDetailId, "DETAIL-1");
  assert.deepEqual(firstPending.records[0].envelope.batch.warehouseEvidence[0].purchaseRecords[0].warningReasons, []);
  assert.equal(firstPending.records[0].envelope.batch.warehouseEvidence[0].excludedRecords[0].exclusionReasons[0], "cancelled_or_closed");
  response = await post("/erp/v1/cost-results", acceptedResultPayload);
  assert.equal(response.status, 200);
  const duplicateResult = await response.json();
  assert.equal(duplicateResult.idempotent, true);
  assert.equal(duplicateResult.deliveryId, delivered.deliveryId);
  assert.equal(duplicateResult.batchId, delivered.batchId);
  response = await post("/erp/v1/cost-results", {
    ...acceptedResultPayload,
    rows: acceptedResultPayload.rows.map((row) => ({ ...row, ledgerScopeRole: "auxiliary" })),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).idempotent, true);
  response = await post("/erp/v1/cost-results", {
    ...acceptedResultPayload,
    sourceMeta: { ...acceptedResultPayload.sourceMeta, cacheRestored: true },
  });
  assert.equal(response.status, 200);
  const restoredCacheDuplicate = await response.json();
  assert.equal(restoredCacheDuplicate.idempotent, true);
  assert.equal(restoredCacheDuplicate.deliveryId, delivered.deliveryId);
  assert.equal(restoredCacheDuplicate.batchId, delivered.batchId);
  response = await post("/erp/v1/cost-results", {
    ...acceptedResultPayload,
    ledgerId: "ledger-WRONG",
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_RESULT_DELIVERY_CONFLICT");
  response = await fetch(`${base}/erp/v1/status`);
  runtimeStatus = await response.json();
  assert.equal(runtimeStatus.latestBatch.sourceFormatVersion, 2);
  assert.equal(runtimeStatus.latestBatch.evidenceStatus, "legacy_partial");
  assert.equal(runtimeStatus.latestBatch.status, "pending");

  await post("/erp/v1/requests", request("B", "SKU-B"));
  await post("/erp/v1/requests", request("C", "SKU-B"));
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-B-MISSING-SCOPE",
    rows: [{ platformSku: "SKU-B", warehouseSku: "WH-B", unitCost: 3 }],
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "INVALID_ERP_RESULT_CONTEXT");

  response = await post("/erp/v1/cost-results", {
    requestId: "C",
    ledgerId: "ledger-C",
    workspaceId: "workspace-test",
    querySkcs: ["SKC-C"],
    resultDeliveryId: "RESULT-C",
    rows: [{ platformSku: "SKU-B", warehouseSku: "WH-B", unitCost: 3 }],
  });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).requestId, "C");

  await post("/erp/v1/requests", {
    request: { id: "AMB-1", workspaceId: "workspace-amb", ledgerId: "ledger-amb-1", platformSkcs: [{ platformSkc: "SKC-AMB" }] },
    expectedSkus: [{ platformSku: "SKU-AMB-1", platformSkc: "SKC-AMB" }],
  });
  await post("/erp/v1/requests", {
    request: { id: "AMB-2", workspaceId: "workspace-amb", ledgerId: "ledger-amb-2", platformSkcs: [{ platformSkc: "ＳＫＣ－ＡＭＢ" }] },
    expectedSkus: [{ platformSku: "SKU-AMB-2", platformSkc: "SKC-AMB" }],
  });
  const ambiguitySnapshotAt = new Date(Date.now() + 1000).toISOString();
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-amb&registeredBefore=${encodeURIComponent(ambiguitySnapshotAt)}`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).records.map((item) => item.requestId).sort(), ["AMB-1", "AMB-2"]);

  await post("/erp/v1/requests", {
    request: { id: "EVIDENCE-UNKNOWN", workspaceId: "workspace-evidence", ledgerId: "ledger-evidence-unknown", platformSkcs: [{ platformSkc: "SKC-EVIDENCE" }] },
    expectedSkus: [{ platformSku: "SKU-EVIDENCE", platformSkc: "SKC-EVIDENCE" }],
  });
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-EVIDENCE-UNKNOWN",
    requestId: "EVIDENCE-UNKNOWN",
    ledgerId: "ledger-evidence-unknown",
    workspaceId: "workspace-evidence",
    querySkcs: ["SKC-EVIDENCE"],
    rows: [{ platformSku: "SKU-NOT-IN-REQUEST", platformSkc: "SKC-EVIDENCE", warehouseSku: "WH-EVIDENCE", unitCost: 2.5, sourceWarnings: ["raw-row-warning"] }],
    sourceMeta: { mappingFailures: [{ warehouseSku: "WH-EVIDENCE", message: "mapping unavailable" }], scopeDirectoryComplete: false, scopeRetrySkcCount: 1,
      skuLookupCount: 8, recoveredMappingCount: 8, additionalWarehouseHistoryCount: 2, requestCount: 72, requestRetryCount: 1, requestErrorCount: 1, rateLimitCount: 1, peakRequestConcurrency: 12, requestDurationMs: 4500,
      scopeDirectoryFailures: [{ platformSkc: 'SKC-EVIDENCE', message: 'x'.repeat(700), cookie: 'discard', nested: { secret: 'discard' } }] },
    warehouseEvidence: {
      formatVersion: 1,
      warehouses: [{ warehouseSku: "WH-EVIDENCE", evidenceComplete: false, purchaseRecords: [{ recordId: "E-R1", quantity: 2, unitPrice: 2.5 }] }],
      mappingFailures: [{ warehouseSku: "WH-EVIDENCE", message: "mapping unavailable" }],
    },
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-evidence&ledgerId=ledger-evidence-unknown`);
  const unknownEvidenceBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(unknownEvidenceBatch.rows[0].platformSku, "SKU-NOT-IN-REQUEST");
  assert.equal(unknownEvidenceBatch.rows[0].ledgerScopeRole, "auxiliary");
  assert.equal(unknownEvidenceBatch.rows[0].sourceWarnings.some((warning) => warning.includes("unknown_platform_sku")), false);
  assert.ok(unknownEvidenceBatch.sourceMeta.sourceWarnings.includes("mapping_failure:missing_expected_platform_sku:SKU-EVIDENCE"));
  assert.equal(unknownEvidenceBatch.sourceMeta.mappingFailures[0].warehouseSku, "WH-EVIDENCE");
  assert.equal(unknownEvidenceBatch.sourceMeta.scopeDirectoryComplete, false);
  assert.equal(unknownEvidenceBatch.sourceMeta.scopeRetrySkcCount, 1);
  for (const [field, value] of Object.entries({ skuLookupCount: 8, recoveredMappingCount: 8, additionalWarehouseHistoryCount: 2, requestCount: 72, requestRetryCount: 1, requestErrorCount: 1, rateLimitCount: 1, peakRequestConcurrency: 12, requestDurationMs: 4500 })) assert.equal(unknownEvidenceBatch.sourceMeta[field], value, field + ' survives the real HTTP receipt round trip');
  assert.deepEqual(unknownEvidenceBatch.sourceMeta.scopeDirectoryFailures, [{ platformSkc: 'SKC-EVIDENCE', message: 'x'.repeat(500) }]);
  assert.equal(unknownEvidenceBatch.sourceMeta.evidenceComplete, false);
  assert.ok(unknownEvidenceBatch.warehouseEvidence[0].sourceWarnings.some((warning) => warning.startsWith("mapping_failure:")));

  await post("/erp/v1/requests", {
    request: { id: "EVIDENCE-ONLY", workspaceId: "workspace-evidence", ledgerId: "ledger-evidence-only", platformSkcs: [{ platformSkc: "SKC-EVIDENCE-ONLY" }] },
    expectedSkus: [{ platformSku: "SKU-EVIDENCE-ONLY", platformSkc: "SKC-EVIDENCE-ONLY" }],
  });
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-EVIDENCE-ONLY",
    requestId: "EVIDENCE-ONLY",
    ledgerId: "ledger-evidence-only",
    workspaceId: "workspace-evidence",
    querySkcs: ["SKC-EVIDENCE-ONLY"],
    rows: [],
    sourceMeta: { sourceWarnings: ["excluded-only"] },
    warehouseEvidence: {
      formatVersion: 1,
      warehouses: [],
      excludedOrders: [{ purchaseOrderId: "PO-ONLY", warehouseSku: "WH-ONLY", supplierName: "供应商 A", exclusionReasons: ["cancelled_or_closed"] }],
    },
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-evidence&ledgerId=ledger-evidence-only`);
  const evidenceOnlyBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(evidenceOnlyBatch.rows[0].platformSku, "");
  assert.equal(evidenceOnlyBatch.rows[0].warehouseSku, "WH-ONLY");
  assert.equal(evidenceOnlyBatch.rows[0].previewUnitCost, null);
  assert.equal(evidenceOnlyBatch.warehouseEvidence[0].excludedRecords[0].purchaseOrderId, "PO-ONLY");
  assert.equal(evidenceOnlyBatch.warehouseEvidence[0].excludedRecords[0].supplierName, "供应商 A");
  assert.deepEqual(evidenceOnlyBatch.sourceMeta.sourceWarnings, [
    "excluded-only",
    "mapping_failure:missing_expected_platform_sku:SKU-EVIDENCE-ONLY",
  ]);

  await post("/erp/v1/requests", {
    request: { id: "GLOBAL-EXCLUSION", workspaceId: "workspace-evidence", ledgerId: "ledger-global-exclusion", platformSkcs: [{ platformSkc: "SKC-GLOBAL-EXCLUSION" }] },
    expectedSkus: [{ platformSku: "SKU-GLOBAL-EXCLUSION", platformSkc: "SKC-GLOBAL-EXCLUSION" }],
  });
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-GLOBAL-EXCLUSION",
    requestId: "GLOBAL-EXCLUSION",
    ledgerId: "ledger-global-exclusion",
    workspaceId: "workspace-evidence",
    querySkcs: ["SKC-GLOBAL-EXCLUSION"],
    rows: [{ platformSku: "SKU-GLOBAL-EXCLUSION", platformSkc: "SKC-GLOBAL-EXCLUSION", warehouseSku: "WH-GLOBAL-EXCLUSION", unitCost: 2.5 }],
    sourceMeta: {
      exclusionStats: [{ recordId: "GLOBAL-EXCLUDED", warehouseSku: null, exclusionReasons: "cancelled_or_closed" }],
    },
    warehouseEvidence: {
      formatVersion: 1,
      warehouses: [{ warehouseSku: "WH-GLOBAL-EXCLUSION", evidenceComplete: true, purchaseRecords: [{ recordId: "GLOBAL-R1", quantity: 2, unitPrice: 2.5 }] }],
      excludedDetails: [{ recordId: "GLOBAL-EXCLUDED", exclusionReasons: ["cancelled_or_closed"] }],
    },
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-evidence&ledgerId=ledger-global-exclusion`);
  const globalExclusionBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(globalExclusionBatch.evidenceStatus, "complete");
  assert.equal(globalExclusionBatch.warehouseEvidence[0].evidenceComplete, true);
  assert.deepEqual(globalExclusionBatch.warehouseEvidence[0].excludedRecords, []);
  assert.deepEqual(globalExclusionBatch.warehouseEvidence[0].sourceWarnings, []);
  assert.deepEqual(globalExclusionBatch.sourceMeta.exclusionStats, [
    { recordId: "GLOBAL-EXCLUDED", warehouseSku: null, exclusionReasons: "cancelled_or_closed" },
  ]);

  await post("/erp/v1/requests", {
    request: { id: "WARNING-EVIDENCE", workspaceId: "workspace-evidence", ledgerId: "ledger-warning-evidence", platformSkcs: [{ platformSkc: "SKC-WARNING" }] },
    expectedSkus: [{ platformSku: "SKU-WARNING", platformSkc: "SKC-WARNING" }],
  });
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-WARNING-EVIDENCE",
    requestId: "WARNING-EVIDENCE",
    ledgerId: "ledger-warning-evidence",
    workspaceId: "workspace-evidence",
    querySkcs: ["SKC-WARNING"],
    rows: [{ platformSku: "SKU-WARNING", platformSkc: "SKC-WARNING", warehouseSku: "WH-WARNING", unitCost: 2.5, sourceWarnings: ["row-warning"] }],
    sourceMeta: { queryCapturedAt: "2026-08-19T07:59:00.000Z", registeredBefore: "2026-08-19T07:59:00.000Z" },
    warehouseEvidence: {
      formatVersion: 1,
      warehouses: [{ warehouseSku: "WH-WARNING", evidenceComplete: true, sourceWarnings: ["entry-warning"], purchaseRecords: [] }],
    },
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-evidence&ledgerId=ledger-warning-evidence`);
  const warningEvidenceBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(warningEvidenceBatch.evidenceStatus, "legacy_partial");
  assert.equal(warningEvidenceBatch.warehouseEvidence[0].evidenceComplete, false);
  assert.ok(warningEvidenceBatch.warehouseEvidence[0].sourceWarnings.includes("entry-warning"));
  assert.equal(warningEvidenceBatch.warehouseEvidence[0].sourceWarnings.includes("row-warning"), false);
  assert.ok(warningEvidenceBatch.rows[0].sourceWarnings.includes("row-warning"));
  assert.equal(warningEvidenceBatch.sourceMeta.queryCapturedAt, "2026-08-19T07:59:00.000Z");
  assert.equal(warningEvidenceBatch.sourceMeta.registeredBefore, "2026-08-19T07:59:00.000Z");

  await post("/erp/v1/requests", {
    request: { id: "META-WARNING-ONLY", workspaceId: "workspace-evidence", ledgerId: "ledger-meta-warning-only", platformSkcs: [{ platformSkc: "SKC-META-WARNING" }] },
    expectedSkus: [{ platformSku: "SKU-META-WARNING", platformSkc: "SKC-META-WARNING" }],
  });
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-META-WARNING-ONLY",
    requestId: "META-WARNING-ONLY",
    ledgerId: "ledger-meta-warning-only",
    workspaceId: "workspace-evidence",
    querySkcs: ["SKC-META-WARNING"],
    rows: [{ platformSku: "SKU-META-WARNING", platformSkc: "SKC-META-WARNING", warehouseSku: "WH-META-WARNING", unitCost: 2.5 }],
    sourceMeta: { sourceWarnings: ["top-level-collection-warning"] },
    warehouseEvidence: {
      formatVersion: 1,
      warehouses: [{ warehouseSku: "WH-META-WARNING", evidenceComplete: true, purchaseRecords: [{ recordId: "META-R1", quantity: 2, unitPrice: 2.5 }] }],
    },
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-evidence&ledgerId=ledger-meta-warning-only`);
  const metaWarningOnlyBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(metaWarningOnlyBatch.warehouseEvidence[0].evidenceComplete, true);
  assert.equal(metaWarningOnlyBatch.sourceMeta.evidenceComplete, false);
  assert.equal(metaWarningOnlyBatch.evidenceStatus, "legacy_partial");

  await post("/erp/v1/requests", {
    request: { id: "INVALID-META-WARNINGS", workspaceId: "workspace-evidence", ledgerId: "ledger-invalid-meta-warnings", platformSkcs: [{ platformSkc: "SKC-INVALID-META" }] },
    expectedSkus: [{ platformSku: "SKU-INVALID-META", platformSkc: "SKC-INVALID-META" }],
  });
  for (const [fixtureId, sourceWarnings] of [
    ["STRING", "top-level-warning"],
    ["OBJECT", { code: "top-level-warning" }],
    ["NUMBER-ITEM", ["valid-warning", 7]],
  ]) {
    response = await post("/erp/v1/cost-results", {
      resultDeliveryId: `RESULT-INVALID-META-${fixtureId}`,
      requestId: "INVALID-META-WARNINGS",
      ledgerId: "ledger-invalid-meta-warnings",
      workspaceId: "workspace-evidence",
      querySkcs: ["SKC-INVALID-META"],
      rows: [{ platformSku: "SKU-INVALID-META", platformSkc: "SKC-INVALID-META", warehouseSku: "WH-INVALID-META", unitCost: 2.5 }],
      sourceMeta: { sourceWarnings },
      warehouseEvidence: {
        formatVersion: 1,
        warehouses: [{ warehouseSku: "WH-INVALID-META", evidenceComplete: true, purchaseRecords: [{ recordId: "INVALID-META-R1", quantity: 2, unitPrice: 2.5 }] }],
      },
    });
    assert.equal(response.status, 400, fixtureId);
    assert.equal((await response.json()).error, "INVALID_ERP_EVIDENCE", fixtureId);
  }

  await post("/erp/v1/requests", {
    request: { id: "INVALID-NESTED-WARNINGS", workspaceId: "workspace-evidence", ledgerId: "ledger-invalid-nested-warnings", platformSkcs: [{ platformSkc: "SKC-INVALID-NESTED" }] },
    expectedSkus: [{ platformSku: "SKU-INVALID-NESTED", platformSkc: "SKC-INVALID-NESTED" }],
  });
  for (const [fixtureId, target, sourceWarnings] of [
    ["ROW-STRING", "row", "row-warning"],
    ["ROW-OBJECT", "row", { code: "row-warning" }],
    ["ROW-NUMBER-ITEM", "row", ["valid-warning", 7]],
    ["EVIDENCE-STRING", "evidence", "entry-warning"],
    ["EVIDENCE-OBJECT", "evidence", { code: "entry-warning" }],
    ["EVIDENCE-NUMBER-ITEM", "evidence", ["valid-warning", 7]],
  ]) {
    response = await post("/erp/v1/cost-results", {
      resultDeliveryId: `RESULT-INVALID-NESTED-${fixtureId}`,
      requestId: "INVALID-NESTED-WARNINGS",
      ledgerId: "ledger-invalid-nested-warnings",
      workspaceId: "workspace-evidence",
      querySkcs: ["SKC-INVALID-NESTED"],
      rows: [{
        platformSku: "SKU-INVALID-NESTED",
        platformSkc: "SKC-INVALID-NESTED",
        warehouseSku: "WH-INVALID-NESTED",
        unitCost: 2.5,
        ...(target === "row" ? { sourceWarnings } : {}),
      }],
      warehouseEvidence: {
        formatVersion: 1,
        warehouses: [{
          warehouseSku: "WH-INVALID-NESTED",
          evidenceComplete: true,
          purchaseRecords: [{ recordId: "INVALID-NESTED-R1", quantity: 2, unitPrice: 2.5 }],
          ...(target === "evidence" ? { sourceWarnings } : {}),
        }],
      },
    });
    assert.equal(response.status, 400, fixtureId);
    assert.equal((await response.json()).error, "INVALID_ERP_EVIDENCE", fixtureId);
  }

  await post("/erp/v1/requests", {
    request: { id: "SERVER-AMB", workspaceId: "workspace-server-amb", ledgerId: "ledger-server-amb", platformSkcs: [{ platformSkc: "SKC-SERVER-AMB" }] },
    expectedSkus: [{ platformSku: "SKU-SERVER-AMB", platformSkc: "SKC-SERVER-AMB" }],
  });
  const ambiguousSpool = await persistedRecords();
  const registeredAmbiguousRequest = ambiguousSpool.find((item) => item.kind === "request" && item.requestId === "SERVER-AMB");
  ambiguousSpool.push({ ...registeredAmbiguousRequest, duplicateFixture: true, registeredAt: new Date(Date.now() - 1).toISOString() });
  await fs.writeFile(spoolPath, JSON.stringify(ambiguousSpool, null, 2), "utf8");
  response = await post("/erp/v1/cost-results", {
    resultDeliveryId: "RESULT-SERVER-AMB",
    requestId: "SERVER-AMB",
    ledgerId: "ledger-server-amb",
    workspaceId: "workspace-server-amb",
    querySkcs: ["SKC-SERVER-AMB"],
    rows: [{ platformSku: "SKU-SERVER-AMB", warehouseSku: "WH-SERVER-AMB", unitCost: 4 }],
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_REQUEST_AMBIGUOUS");
  await fs.writeFile(spoolPath, JSON.stringify(ambiguousSpool.filter((item) => !item.duplicateFixture), null, 2), "utf8");

  const idempotentRequestPayload = {
    request: {
      id: "REQUEST-IDEMPOTENCY",
      workspaceId: "workspace-request-idempotency",
      ledgerId: "ledger-request-idempotency",
      platformSkcs: [{ platformSkc: "ＳＫＣ-IDEMPOTENT" }, { platformSkc: "skc-idempotent" }],
    },
    expectedSkus: [{ platformSku: "sku-idempotent", platformSkc: "SKC-IDEMPOTENT" }],
  };
  response = await post("/erp/v1/requests", idempotentRequestPayload);
  assert.equal(response.status, 202);
  response = await post("/erp/v1/requests", {
    ...idempotentRequestPayload,
    request: {
      ...idempotentRequestPayload.request,
      platformSkcs: [{ platformSkc: "skc-idempotent" }],
    },
    expectedSkus: [{ platformSku: "SKU-IDEMPOTENT", platformSkc: "ｓｋｃ－ｉｄｅｍｐｏｔｅｎｔ" }],
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).idempotent, true);
  response = await post("/erp/v1/requests", {
    ...idempotentRequestPayload,
    expectedSkus: [{ platformSku: "SKU-DIFFERENT", platformSkc: "SKC-IDEMPOTENT" }],
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "ERP_REQUEST_CONFLICT");

  await post("/erp/v1/requests", {
    request: {
      id: "SAME-OLD",
      workspaceId: "workspace-same-scope",
      ledgerId: "ledger-same-scope",
      platformSkcs: [{ platformSkc: "SKC-SAME" }],
    },
    expectedSkus: [{ platformSku: "SKU-SAME", platformSkc: "SKC-SAME" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await post("/erp/v1/requests", {
    request: {
      id: "SAME-NEW",
      workspaceId: "workspace-same-scope",
      ledgerId: "ledger-same-scope",
      platformSkcs: [{ platformSkc: "SKC-SAME" }],
    },
    expectedSkus: [{ platformSku: "SKU-SAME", platformSkc: "SKC-SAME" }],
  });
  response = await post("/erp/v1/cost-results", {
    requestId: "SAME-NEW",
    ledgerId: "ledger-same-scope",
    workspaceId: "workspace-same-scope",
    querySkcs: ["SKC-SAME"],
    resultDeliveryId: "RESULT-SAME-NEW",
    rows: [{ platformSku: "SKU-SAME", warehouseSku: "WH-SAME", unitCost: 4 }],
  });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).requestId, "SAME-NEW");

  response = await post("/erp/v1/cost-batches", { deliveryId: delivered.deliveryId, workspaceId: "workspace-other", status: "acknowledged" });
  assert.equal(response.status, 404);
  response = await post("/erp/v1/cost-batches", { deliveryId: delivered.deliveryId, workspaceId: "workspace-test", status: "acknowledged" });
  assert.equal(response.status, 200);
  response = await post("/erp/v1/cost-batches", { deliveryId: delivered.deliveryId, workspaceId: "workspace-test", status: "acknowledged" });
  assert.equal(response.status, 200);

  response = await post("/erp/v1/cost-batches", directInboxFixture({
    outerVersion: 1,
    innerVersion: 1,
    deliveryId: "ERP-DELIVERY-LEGACY",
    batchId: "ERP-BATCH-LEGACY",
    workspaceId: "workspace-test",
    ledgerId: "ledger-LEGACY",
    requestId: "LEGACY",
    platformSkc: "SKC-LEGACY",
    sentAt: "2026-08-11T08:00:00.000Z",
    rows: [{ platformSku: "SKU-LEGACY", platformSkc: "SKC-LEGACY", warehouseSku: "WH-LEGACY", unitCost: 2 }],
    warehouseEvidence: [],
  }));
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/status`);
  runtimeStatus = await response.json();
  assert.equal(runtimeStatus.latestBatch.sourceFormatVersion, 1);
  assert.equal(runtimeStatus.latestBatch.evidenceStatus, "legacy_partial");

  response = await post("/erp/v1/cost-batches", directInboxFixture({
    deliveryId: "ERP-DELIVERY-DIRECT-WARNING",
    batchId: "ERP-BATCH-DIRECT-WARNING",
    workspaceId: "workspace-direct-warning",
    ledgerId: "ledger-direct-warning",
    requestId: "request-direct-warning",
    platformSkc: "SKC-DIRECT-WARNING",
    rows: [{ platformSku: "SKU-DIRECT-WARNING", platformSkc: "SKC-DIRECT-WARNING", warehouseSku: "WH-DIRECT-WARNING", unitCost: 2, sourceWarnings: ["direct-row-warning"] }],
    warehouseEvidence: [{ warehouseSku: "WH-DIRECT-WARNING", evidenceComplete: true, sourceWarnings: ["direct-entry-warning"], purchaseRecords: [] }],
  }));
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-direct-warning&ledgerId=ledger-direct-warning`);
  const directWarningBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(directWarningBatch.evidenceStatus, "legacy_partial");
  assert.equal(directWarningBatch.warehouseEvidence[0].evidenceComplete, false);
  assert.equal(directWarningBatch.warehouseEvidence[0].sourceWarnings.includes("direct-row-warning"), false);
  assert.ok(directWarningBatch.rows[0].sourceWarnings.includes("direct-row-warning"));
  assert.ok(directWarningBatch.warehouseEvidence[0].sourceWarnings.includes("direct-entry-warning"));

  response = await post("/erp/v1/cost-batches", directInboxFixture({
    deliveryId: "ERP-DELIVERY-DIRECT-META-WARNING",
    batchId: "ERP-BATCH-DIRECT-META-WARNING",
    workspaceId: "workspace-direct-meta-warning",
    ledgerId: "ledger-direct-meta-warning",
    requestId: "request-direct-meta-warning",
    platformSkc: "SKC-DIRECT-META-WARNING",
    sentAt: "2026-08-19T08:01:00.000Z",
    sourceMeta: { sourceWarnings: ["top-level-collection-warning"] },
    rows: [{ platformSku: "SKU-DIRECT-META-WARNING", platformSkc: "SKC-DIRECT-META-WARNING", warehouseSku: "WH-DIRECT-META-WARNING", unitCost: 2 }],
    warehouseEvidence: [{ warehouseSku: "WH-DIRECT-META-WARNING", evidenceComplete: true, purchaseRecords: [] }],
  }));
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-direct-meta-warning&ledgerId=ledger-direct-meta-warning`);
  const directMetaWarningBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(directMetaWarningBatch.evidenceStatus, "legacy_partial");
  assert.equal(directMetaWarningBatch.sourceMeta.evidenceComplete, false);
  assert.deepEqual(directMetaWarningBatch.sourceMeta.sourceWarnings, ["top-level-collection-warning"]);

  const workbookLimit = { kind: "sheetRows", actual: 100002, limit: 100001 };
  response = await post("/erp/v1/cost-batches", directInboxFixture({
    deliveryId: "WORKBOOK-LIMIT-DELIVERY", batchId: "WORKBOOK-LIMIT-BATCH", workspaceId: "workbook-limit-test",
    ledgerId: "workbook-limit-ledger", requestId: "workbook-limit-request", platformSkc: "SKC-LIMIT",
    sourceMeta: { collectionMethod: "legacy", bulkFallbackReason: "workbook_too_large", workbookLimit: { ...workbookLimit, extra: "discard" } },
    rows: [{ platformSku: "SKU-LIMIT", platformSkc: "SKC-LIMIT", warehouseSku: "WH-LIMIT", unitCost: 5 }],
  }));
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workbook-limit-test&ledgerId=workbook-limit-ledger`);
  const fallbackMeta = (await response.json()).records[0].envelope.batch.sourceMeta;
  assert.equal(fallbackMeta.bulkFallbackReason, "workbook_too_large");
  assert.deepEqual(fallbackMeta.workbookLimit, workbookLimit);

  for (const failureField of ["detailFailures", "mappingFailures"]) {
    const suffix = failureField === "detailFailures" ? "DETAIL" : "MAPPING";
    response = await post("/erp/v1/cost-batches", directInboxFixture({
      deliveryId: `ERP-DELIVERY-DIRECT-${suffix}-FAILURE`,
      batchId: `ERP-BATCH-DIRECT-${suffix}-FAILURE`,
      workspaceId: "workspace-direct-source-failure",
      ledgerId: `ledger-direct-${suffix.toLowerCase()}-failure`,
      requestId: `request-direct-${suffix.toLowerCase()}-failure`,
      platformSkc: `SKC-DIRECT-${suffix}-FAILURE`,
      sourceMeta: { [failureField]: [{ message: `${suffix.toLowerCase()} failed` }] },
      rows: [{ platformSku: `SKU-DIRECT-${suffix}-FAILURE`, platformSkc: `SKC-DIRECT-${suffix}-FAILURE`, warehouseSku: `WH-DIRECT-${suffix}-FAILURE`, unitCost: 2 }],
      warehouseEvidence: [{ warehouseSku: `WH-DIRECT-${suffix}-FAILURE`, evidenceComplete: true, purchaseRecords: [{ recordId: `${suffix}-R1`, quantity: 1, unitPrice: 2 }] }],
    }));
    assert.equal(response.status, 202, failureField);
    response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-direct-source-failure&ledgerId=${encodeURIComponent(`ledger-direct-${suffix.toLowerCase()}-failure`)}`);
    const batchWithSourceFailure = (await response.json()).records[0].envelope.batch;
    assert.equal(batchWithSourceFailure.evidenceStatus, "legacy_partial", failureField);
    assert.equal(batchWithSourceFailure.sourceMeta.evidenceComplete, false, failureField);
    assert.equal(batchWithSourceFailure.sourceMeta[failureField].length, 1, failureField);
  }

  for (const [fixtureId, sourceWarnings] of [
    ["STRING", "top-level-warning"],
    ["OBJECT", { code: "top-level-warning" }],
    ["NUMBER-ITEM", ["valid-warning", 7]],
  ]) {
    response = await post("/erp/v1/cost-batches", directInboxFixture({
      deliveryId: `ERP-DELIVERY-INVALID-META-${fixtureId}`,
      batchId: `ERP-BATCH-INVALID-META-${fixtureId}`,
      workspaceId: "workspace-invalid-meta-warning",
      ledgerId: `ledger-invalid-meta-warning-${fixtureId}`,
      requestId: `request-invalid-meta-warning-${fixtureId}`,
      platformSkc: `SKC-INVALID-META-${fixtureId}`,
      sentAt: "2026-08-19T08:02:00.000Z",
      sourceMeta: { sourceWarnings },
      rows: [{ platformSku: `SKU-INVALID-META-${fixtureId}`, platformSkc: `SKC-INVALID-META-${fixtureId}`, warehouseSku: `WH-INVALID-META-${fixtureId}`, unitCost: 2 }],
    }));
    assert.equal(response.status, 400, fixtureId);
    assert.equal((await response.json()).error, "INVALID_ERP_EVIDENCE", fixtureId);
  }

  for (const [fixtureId, target, sourceWarnings] of [
    ["ROW-STRING", "row", "row-warning"],
    ["ROW-OBJECT", "row", { code: "row-warning" }],
    ["ROW-NUMBER-ITEM", "row", ["valid-warning", 7]],
    ["EVIDENCE-STRING", "evidence", "entry-warning"],
    ["EVIDENCE-OBJECT", "evidence", { code: "entry-warning" }],
    ["EVIDENCE-NUMBER-ITEM", "evidence", ["valid-warning", 7]],
  ]) {
    response = await post("/erp/v1/cost-batches", directInboxFixture({
      deliveryId: `ERP-DELIVERY-INVALID-NESTED-${fixtureId}`,
      batchId: `ERP-BATCH-INVALID-NESTED-${fixtureId}`,
      workspaceId: "workspace-invalid-nested-warning",
      ledgerId: `ledger-invalid-nested-warning-${fixtureId}`,
      requestId: `request-invalid-nested-warning-${fixtureId}`,
      platformSkc: `SKC-INVALID-NESTED-${fixtureId}`,
      sentAt: "2026-08-19T08:03:00.000Z",
      rows: [{
        platformSku: `SKU-INVALID-NESTED-${fixtureId}`,
        platformSkc: `SKC-INVALID-NESTED-${fixtureId}`,
        warehouseSku: `WH-INVALID-NESTED-${fixtureId}`,
        unitCost: 2,
        ...(target === "row" ? { sourceWarnings } : {}),
      }],
      warehouseEvidence: [{
        warehouseSku: `WH-INVALID-NESTED-${fixtureId}`,
        evidenceComplete: true,
        purchaseRecords: [],
        ...(target === "evidence" ? { sourceWarnings } : {}),
      }],
    }));
    assert.equal(response.status, 400, fixtureId);
    assert.equal((await response.json()).error, "INVALID_ERP_EVIDENCE", fixtureId);
  }

  for (const [fixtureId, outerVersion, innerVersion] of [
    ["OUTER-V1-INNER-V2", 1, 2],
    ["OUTER-V2-INNER-V1", 2, 1],
  ]) {
    response = await post("/erp/v1/cost-batches", directInboxFixture({
      outerVersion,
      innerVersion,
      deliveryId: `ERP-DELIVERY-${fixtureId}`,
      batchId: `ERP-BATCH-${fixtureId}`,
      workspaceId: "workspace-version-mismatch",
      ledgerId: `ledger-${fixtureId}`,
      requestId: `request-${fixtureId}`,
      platformSkc: `SKC-${fixtureId}`,
      sentAt: "2026-08-19T08:04:00.000Z",
      rows: [{ platformSku: `SKU-${fixtureId}`, platformSkc: `SKC-${fixtureId}`, warehouseSku: `WH-${fixtureId}`, unitCost: 2 }],
      warehouseEvidence: innerVersion === 1 ? [] : undefined,
    }));
    assert.equal(response.status, 202, fixtureId);
    response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-version-mismatch&ledgerId=${encodeURIComponent(`ledger-${fixtureId}`)}`);
    const [versionedRecord] = (await response.json()).records;
    assert.equal(versionedRecord.envelope.sourceFormatVersion, 1, fixtureId);
    assert.equal(versionedRecord.envelope.batch.sourceFormatVersion, 1, fixtureId);
    assert.equal(versionedRecord.envelope.batch.evidenceStatus, "legacy_partial", fixtureId);
  }

  const outerLegacyMalformedInner = directInboxFixture({
    outerVersion: 1,
    innerVersion: 2,
    deliveryId: "ERP-DELIVERY-OUTER-LEGACY-MALFORMED-INNER",
    batchId: "ERP-BATCH-OUTER-LEGACY-MALFORMED-INNER",
    workspaceId: "workspace-version-mismatch",
    ledgerId: "ledger-outer-legacy-malformed-inner",
    requestId: "request-outer-legacy-malformed-inner",
    platformSkc: "SKC-OUTER-LEGACY-MALFORMED-INNER",
    rows: [{ platformSku: "SKU-OUTER-LEGACY-MALFORMED-INNER", platformSkc: "SKC-OUTER-LEGACY-MALFORMED-INNER", warehouseSku: "WH-OUTER-LEGACY-MALFORMED-INNER", unitCost: 2, sourceWarnings: "malformed-warning" }],
  });
  response = await post("/erp/v1/cost-batches", outerLegacyMalformedInner);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "INVALID_ERP_EVIDENCE");

  const evidenceOnlyDirect = directInboxFixture({
    deliveryId: "ERP-DELIVERY-DIRECT-EVIDENCE-ONLY",
    batchId: "ERP-BATCH-DIRECT-EVIDENCE-ONLY",
    workspaceId: "workspace-direct-evidence-only",
    ledgerId: "ledger-direct-evidence-only",
    requestId: "request-direct-evidence-only",
    platformSkc: "SKC-DIRECT-EVIDENCE-ONLY",
    rows: [{ platformSku: "SKU-DIRECT-EVIDENCE", platformSkc: "SKC-DIRECT-EVIDENCE-ONLY", warehouseSku: "WH-DIRECT-EVIDENCE", unitCost: 2 }],
    warehouseEvidence: [
      { warehouseSku: "WH-DIRECT-EVIDENCE", evidenceComplete: true, purchaseRecords: [] },
      { warehouseSku: "WH-DIRECT-EVIDENCE-ONLY", evidenceComplete: false, purchaseRecords: [], excludedRecords: [{ recordId: "DIRECT-EXCLUDED", warehouseSku: "WH-DIRECT-EVIDENCE-ONLY", exclusionReasons: ["cancelled_or_closed"] }] },
    ],
  });
  response = await post("/erp/v1/cost-batches", evidenceOnlyDirect);
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-direct-evidence-only&ledgerId=ledger-direct-evidence-only`);
  const [evidenceOnlyDirectRecord] = (await response.json()).records;
  assert.equal(evidenceOnlyDirectRecord.envelope.batch.rows.length, 2);
  assert.equal(evidenceOnlyDirectRecord.envelope.batch.rows.find((row) => row.warehouseSku === "WH-DIRECT-EVIDENCE-ONLY").previewUnitCost, null);
  assert.equal(evidenceOnlyDirectRecord.envelope.batch.warehouseEvidence.find((entry) => entry.warehouseSku === "WH-DIRECT-EVIDENCE-ONLY").excludedRecords[0].recordId, "DIRECT-EXCLUDED");

  for (const [fixtureId, mutate] of [
    ["WRONG-FORMAT", (payload) => ({ ...payload, format: "wrong-format" })],
    ["WRONG-BASELINE", (payload) => ({ ...payload, baseline: { ...payload.baseline, version: "7.9.9" } })],
    ["BROKEN-EVIDENCE-REF", (payload) => ({ ...payload, batch: { ...payload.batch, rows: payload.batch.rows.map((row) => ({ ...row, evidenceRef: "warehouse:OTHER" })) } })],
    ["BROKEN-EVIDENCE-ENTRY-REF", (payload) => ({ ...payload, batch: { ...payload.batch, warehouseEvidence: payload.batch.warehouseEvidence.map((entry) => ({ ...entry, evidenceRef: "warehouse:OTHER" })) } })],
    ["DUPLICATE-EVIDENCE", (payload) => ({ ...payload, batch: { ...payload.batch, warehouseEvidence: [...payload.batch.warehouseEvidence, { ...payload.batch.warehouseEvidence[0] }] } })],
  ]) {
    const valid = directInboxFixture({
      deliveryId: `ERP-DELIVERY-INVALID-CONTRACT-${fixtureId}`,
      batchId: `ERP-BATCH-INVALID-CONTRACT-${fixtureId}`,
      workspaceId: "workspace-invalid-direct-contract",
      ledgerId: `ledger-invalid-direct-contract-${fixtureId}`,
      requestId: `request-invalid-direct-contract-${fixtureId}`,
      rows: [{ platformSku: `SKU-INVALID-CONTRACT-${fixtureId}`, platformSkc: "SKC-DIRECT", warehouseSku: `WH-INVALID-CONTRACT-${fixtureId}`, unitCost: 2 }],
    });
    response = await post("/erp/v1/cost-batches", mutate(valid));
    assert.equal(response.status, 400, fixtureId);
    assert.equal((await response.json()).error, "INVALID_INBOX_MESSAGE", fixtureId);
  }

  await post("/erp/v1/requests", {
    request: {
      id: "MULTI",
      workspaceId: "workspace-test",
      ledgerId: "ledger-MULTI",
      platformSkcs: [{ platformSkc: "SKC-MULTI" }],
    },
    expectedSkus: [
      { platformSku: "SKU-MULTI-RED", platformSkc: "SKC-MULTI" },
      { platformSku: "SKU-MULTI-BLUE", platformSkc: "SKC-MULTI" },
    ],
  });
  response = await post("/erp/v1/cost-results", {
    requestId: "MULTI",
    ledgerId: "ledger-MULTI",
    workspaceId: "workspace-test",
    querySkcs: ["SKC-MULTI"],
    resultDeliveryId: "RESULT-MULTI",
    rows: [
      { platformSku: "SKU-MULTI-RED", warehouseSku: "WH-MULTI", unitCost: 3.5 },
      { platformSku: "SKU-MULTI-BLUE", warehouseSku: "WH-MULTI", unitCost: 3.5 },
    ],
  });
  assert.equal(response.status, 202);
  const multiDelivered = await response.json();
  assert.equal(multiDelivered.requestId, "MULTI");
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-test&ledgerId=ledger-MULTI`);
  assert.equal(response.status, 200);
  const multiPending = await response.json();
  const multiBatch = multiPending.records.find((item) => item.batchId === multiDelivered.batchId);
  assert.equal(multiBatch.envelope.batch.query.platformSkcs[0].platformSkc, "SKC-MULTI");
  assert.deepEqual(multiBatch.envelope.batch.rows.map((row) => row.platformSku).sort(), ["SKU-MULTI-BLUE", "SKU-MULTI-RED"]);
  await post("/erp/v1/cost-batches", { deliveryId: multiDelivered.deliveryId, workspaceId: "workspace-test", status: "acknowledged" });

  const sharedQuerySkcs = [
    "st900000000000000000009",
    "st900000000000000000008",
    "SKC-SHARED-3",
    "SKC-SHARED-4",
    "SKC-SHARED-5",
    "SKC-SHARED-6",
    "SKC-SHARED-7",
  ];
  const sharedExpectedSkus = [
    { platformSku: "I9demo00000002", platformSkc: sharedQuerySkcs[0] },
    ...Array.from({ length: 18 }, (_, index) => ({
      platformSku: `SKU-SHARED-EXPECTED-${String(index + 2).padStart(2, "0")}`,
      platformSkc: sharedQuerySkcs[(index + 2) % sharedQuerySkcs.length],
    })),
  ];
  response = await post("/erp/v1/requests", {
    request: {
      id: "SHARED-WAREHOUSE-REAL",
      workspaceId: "workspace-shared-warehouse-real",
      ledgerId: "ledger-shared-warehouse-real",
      platformSkcs: sharedQuerySkcs.map((platformSkc) => ({ platformSkc })),
    },
    expectedSkus: sharedExpectedSkus,
  });
  assert.equal(response.status, 202);
  const sharedWarehouseSku = "SH9000000000000000004-Y";
  const sharedRows = sharedExpectedSkus.map((item, index) => ({
    platformSku: item.platformSku,
    platformSkc: item.platformSkc,
    warehouseSku: index === 0 ? sharedWarehouseSku : `WH-SHARED-EXPECTED-${index + 1}`,
    unitCost: index === 0 ? 1.99 : 4,
  }));
  sharedRows.push({
    platformSku: "I9demo00000001",
    platformSkc: sharedQuerySkcs[1],
    warehouseSku: sharedWarehouseSku,
    unitCost: 1.99,
    ledgerScopeRole: "expected",
  });
  const sharedEvidence = [
    {
      warehouseSku: sharedWarehouseSku,
      evidenceComplete: true,
      purchaseRecords: Array.from({ length: 12 }, (_, index) => ({
        recordId: `SHARED-REAL-${index + 1}`,
        quantity: 1,
        unitPrice: 1.99,
        purchaseDate: `2026-07-${String(index + 1).padStart(2, "0")}`,
      })),
      excludedRecords: [],
    },
    ...sharedRows.slice(1, 19).map((row, index) => ({
      warehouseSku: row.warehouseSku,
      evidenceComplete: true,
      purchaseRecords: [{ recordId: `EXPECTED-${index + 2}`, quantity: 1, unitPrice: 4, purchaseDate: "2026-07-01" }],
      excludedRecords: [],
    })),
  ];
  response = await post("/erp/v1/cost-results", {
    requestId: "SHARED-WAREHOUSE-REAL",
    ledgerId: "ledger-shared-warehouse-real",
    workspaceId: "workspace-shared-warehouse-real",
    querySkcs: sharedQuerySkcs,
    resultDeliveryId: "RESULT-SHARED-WAREHOUSE-REAL",
    rows: sharedRows,
    sourceMeta: { extensionVersion: "8.0.14" },
    warehouseEvidence: { formatVersion: 1, warehouses: sharedEvidence },
  });
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-shared-warehouse-real&ledgerId=ledger-shared-warehouse-real`);
  const sharedScopeBatch = (await response.json()).records[0].envelope.batch;
  const expectedScopeRows = sharedScopeBatch.rows.filter((row) => row.ledgerScopeRole === "expected");
  const auxiliaryScopeRows = sharedScopeBatch.rows.filter((row) => row.ledgerScopeRole === "auxiliary");
  assert.equal(expectedScopeRows.length, 19);
  assert.equal(auxiliaryScopeRows.length, 1);
  assert.equal(auxiliaryScopeRows[0].platformSku, "I9demo00000001");
  assert.equal(auxiliaryScopeRows[0].sourceWarnings.some((warning) => warning.includes("unknown_platform_sku")), false);
  assert.equal(expectedScopeRows.find((row) => row.platformSku === "I9demo00000002").sourceWarnings.length, 0);
  assert.equal(sharedScopeBatch.warehouseEvidence.find((entry) => entry.warehouseSku === sharedWarehouseSku).sourceWarnings.length, 0);
  assert.equal(sharedScopeBatch.warehouseEvidence.find((entry) => entry.warehouseSku === sharedWarehouseSku).purchaseRecords.length, 12);
  assert.equal(sharedScopeBatch.evidenceStatus, "complete");
  assert.equal(sharedScopeBatch.sourceMeta.evidenceComplete, true);

  const subsetRequest = { id: "SUBSET", workspaceId: "workspace-subset", ledgerId: "ledger-subset", platformSkcs: ["SKC-A", "SKC-B"] };
  const lineageRequest = { id: "LINEAGE-R1", workspaceId: "workspace-lineage", ledgerId: "ledger-lineage", platformSkcs: ["SKC-A", "SKC-B", "SKC-C"], replaceLedgerScope: true };
  await post("/erp/v1/requests", { request: lineageRequest });
  await post("/erp/v1/requests", { request: { ...lineageRequest, id: "LINEAGE-OTHER-LEDGER", ledgerId: "other-ledger", platformSkcs: ["UNRELATED"] } });
  await post("/erp/v1/requests", { request: { ...lineageRequest, id: "LINEAGE-OTHER-WORKSPACE", workspaceId: "other-workspace" } });
  // R2 was saved locally while offline; the server never received it.
  const lineageR3 = { ...lineageRequest, id: "LINEAGE-R3", supersedesRequestId: "LINEAGE-R2-OFFLINE", platformSkcs: ["SKC-A"] };
  response = await post("/erp/v1/requests", { request: lineageR3 });
  assert.equal(response.status, 202);
  let lineageHistory = await (await fetch(`${base}/erp/v1/requests?workspaceId=workspace-lineage&includeHistory=true`)).json();
  assert.equal(lineageHistory.records.find((item) => item.requestId === "LINEAGE-R1").status, "superseded");
  assert.deepEqual(lineageHistory.records.filter((item) => item.status === "registered" && item.ledgerId === "ledger-lineage").map((item) => item.requestId), ["LINEAGE-R3"]);
  assert.equal(lineageHistory.records.filter((item) => item.status === "registered" && item.platformSkcs.includes("SKC-A")).length, 1);
  assert.equal(lineageHistory.records.find((item) => item.requestId === "LINEAGE-OTHER-LEDGER").status, "registered");
  // Cancellation must also work when the latest local ID never reached the server.
  response = await post("/erp/v1/requests", { request: { ...lineageR3, id: "LINEAGE-R4-OFFLINE", cancel: true } });
  assert.equal(response.status, 200);
  lineageHistory = await (await fetch(`${base}/erp/v1/requests?workspaceId=workspace-lineage&includeHistory=true`)).json();
  assert.equal(lineageHistory.records.filter((item) => item.status === "registered" && item.ledgerId === "ledger-lineage").length, 0);
  assert.equal(lineageHistory.records.find((item) => item.requestId === "LINEAGE-OTHER-LEDGER").status, "registered");
  const otherWorkspaceHistory = await (await fetch(`${base}/erp/v1/requests?workspaceId=other-workspace&includeHistory=true`)).json();
  assert.equal(otherWorkspaceHistory.records.find((item) => item.requestId === "LINEAGE-OTHER-WORKSPACE").status, "registered");
  response = await post("/erp/v1/requests", { request: subsetRequest, expectedSkus: [{ platformSku: "SKU-A", platformSkc: "SKC-A" }, { platformSku: "SKU-B", platformSkc: "SKC-B" }] });
  assert.equal(response.status, 202);
  const subsetDelivery = { ...acceptedResultPayload, requestId: "SUBSET", workspaceId: "workspace-subset", ledgerId: "ledger-subset", resultDeliveryId: "RESULT-SUBSET-1" };
  response = await post("/erp/v1/cost-results", subsetDelivery);
  assert.equal(response.status, 202, "registered two-SKC scope accepts one-SKC evidence");
  assert.equal((await response.json()).envelope.batch.query.platformSkcs.length, 1);
  response = await post("/erp/v1/cost-results", { ...subsetDelivery, resultDeliveryId: "RESULT-SUBSET-2" });
  assert.equal(response.status, 202, "same query with a new delivery remains usable without re-registration");
  response = await post("/erp/v1/cost-results", subsetDelivery);
  assert.equal((await response.json()).idempotent, true);
  response = await post("/erp/v1/cost-results", { ...subsetDelivery, resultDeliveryId: "RESULT-SUBSET-OUTSIDE", querySkcs: ["OUTSIDE"] });
  assert.equal(response.status, 409);
  response = await post("/erp/v1/requests", { request: { ...subsetRequest, workspaceId: "WRONG", cancel: true } });
  assert.equal(response.status, 409);
  response = await post("/erp/v1/requests", { request: { ...subsetRequest, cancel: true } });
  assert.equal((await response.json()).status, "superseded");
  const directCatalog = createValidDirectV2Envelope({ deliveryId: "DIRECT-CATALOG-DELIVERY", batchId: "DIRECT-CATALOG-BATCH" });
  directCatalog.batch.requestId = "DIRECT-CATALOG-REQUEST";
  directCatalog.batch.workspaceId = "workspace-direct-catalog";
  directCatalog.batch.ledgerId = "ledger-direct-catalog";
  Object.assign(directCatalog.batch.rows[0], {
    imageUrl: "https://user:pass@images.example/unsafe.jpg",
    attribute: { invalid: "must not stringify" },
    catalogMappings: catalogRow.catalogMappings,
    supplier1688Links: catalogRow.supplier1688Links,
    purchaseCatalog: { picturesLinking: "https://images.example.invalid/unsafe.jpg?token=secret", pictureLink1688: "https://user:pass@images.example.invalid/unsafe.jpg", lineNumber: 0, purchaseProportion1688: "1-1", unknown: "do-not-keep" },
  });
  Object.assign(directCatalog.batch.warehouseEvidence[0].purchaseRecords[0], {
    imageUrl: "https://images.example/detail.jpg?token=private",
    attribute: "采购详情属性",
    supplier1688Links: catalogRecord.supplier1688Links,
    purchaseCatalog: catalogRecord.purchaseCatalog,
  });
  response = await post("/erp/v1/cost-batches", directCatalog);
  assert.equal(response.status, 202);
  response = await fetch(`${base}/erp/v1/cost-batches?workspaceId=workspace-direct-catalog&ledgerId=ledger-direct-catalog`);
  const directCatalogBatch = (await response.json()).records[0].envelope.batch;
  assert.equal(directCatalogBatch.rows[0].imageUrl, "");
  assert.equal(directCatalogBatch.rows[0].attribute, "");
  assert.equal(directCatalogBatch.rows[0].purchaseCatalog.picturesLinking, null);
  assert.equal(directCatalogBatch.rows[0].purchaseCatalog.pictureLink1688, null);
  assert.equal(directCatalogBatch.rows[0].purchaseCatalog.lineNumber, "0");
  assert.equal(directCatalogBatch.rows[0].purchaseCatalog.purchaseProportion1688, "1-1");
  assert.equal(directCatalogBatch.rows[0].purchaseCatalog.unknown, undefined);
  assert.deepEqual(directCatalogBatch.rows[0].catalogMappings, catalogRow.catalogMappings);
  assert.deepEqual(directCatalogBatch.rows[0].supplier1688Links, catalogRow.supplier1688Links);
  assert.equal(directCatalogBatch.warehouseEvidence[0].purchaseRecords[0].imageUrl, "");
  assert.equal(directCatalogBatch.warehouseEvidence[0].purchaseRecords[0].attribute, "采购详情属性");
  assert.deepEqual(directCatalogBatch.warehouseEvidence[0].purchaseRecords[0].purchaseCatalog, catalogRecord.purchaseCatalog);

  const independentRequest = { kind: 'catalog', id: 'ONLY-CATALOG-REQ', workspaceId: 'workspace-independent', ledgerPeriod: '2026-08', platformSkcs: ['SKC-ONLY'], confirmedSkus: [{ platformSku: 'SKU-SOLD', platformSkc: 'SKC-ONLY' }], sourceProductIds: ['PRODUCT-CONFIRMED'], missingGroups: ['directory', 'mappings', 'purchaseEvidence'], idempotencyKey: 'ONLY-REFRESH-1', requestedAt: new Date().toISOString() };
  response = await rawPost('/erp/v1/requests', { request: independentRequest });
  assert.equal(response.status, 202, 'confirmed catalog request needs no ledger or sales');
  response = await rawPost('/erp/v1/requests', { request: independentRequest });
  assert.equal((await response.json()).idempotent, true);
  response = await rawPost('/erp/v1/requests', { request: { ...independentRequest, ledgerPeriod: '2026-09' } });
  assert.equal(response.status, 409);
  const identity = { platformSku: 'SKU-UNSOLD', platformSkc: 'SKC-ONLY', warehouseSku: 'WH-ONLY', attribute: '平台属性', unitConversion: { warehouseUnits: 2, platformUnits: 1, source: 'erp_platform_mapping', sourceRef: 'MAP-ONLY' } };
  const catalogDelivery = { resultDeliveryId: 'CATALOG-RESULT-ONLY', requestId: independentRequest.id, workspaceId: independentRequest.workspaceId, querySkcs: independentRequest.platformSkcs, rows: [{ ...identity, catalogMappings: [identity], productName: '无销量商品', unitCost: 999 }], catalogCoverage: { directory: { state: 'complete' }, mappings: { state: 'complete' }, images: { state: 'unavailable', reasons: ['missing'] }, suppliers: { state: 'partial' }, purchaseEvidence: { state: 'complete' } }, warehouseEvidence: { warehouses: [{ warehouseSku: 'WH-ONLY', evidenceComplete: true, purchaseRecords: [{ recordId: 'PURCHASE-ONLY', quantity: 2, unitPrice: 0.00001, purchaseDate: '2026-08-20', purchaseCatalog: { purchaseSpecificationAndModel1688: '采购规格' } }] }] } };
  {
    const request = {...independentRequest,id:'PRESTORAGE-REQ',workspaceId:'workspace-prestorage',idempotencyKey:'prestorage:PRESTORAGE-REQ',
      confirmedSkus:[{platformSku:identity.platformSku,platformSkc:identity.platformSkc}]};
    const post = async (path, body, status=200) => {
      const result = await rawPost('/erp/v1/'+path,{workspaceId:request.workspaceId,...body});
      const data = await result.json();
      assert.equal(result.status,status,JSON.stringify(data));
      return data;
    };
    await post('requests',{request},202);
    const {task} = await post('collection-tasks',{requestId:request.id,catalogOnly:true,executionProtocol:2,executionTarget:'desktop',catalogMode:'on_demand'},201);
    const base = 'collection-tasks/'+task.taskId+'/';
    const ready = await post(base+'control',{action:'request_resume',mode:'catalog'});
    const runnerId = 'DIRECT-RUNNER';
    const {task:running} = await post(base+'control',{action:'claim',executionRole:'desktop',resumeRequestId:ready.task.resumeRequestId,runnerId});
    const {batchId,attemptId} = running.batches[0];
    const batch = base+'batches/'+encodeURIComponent(batchId);
    await post(batch,{state:'catalog_running',runnerId,attemptId});
    const delivery = {...catalogDelivery,resultDeliveryId:'DIRECT-DELIVERY',workspaceId:request.workspaceId,requestId:request.id,
      collectionTask:{taskId:task.taskId,batchId,attemptId,runnerId},platformScopePolicy:'ledger_platform_pair'};
    await post('catalog-results',{...delivery,collectionTask:{...delivery.collectionTask,runnerId:'STALE'}},409);
    await post('catalog-results',{...delivery,rows:[{...identity,platformSku:'MISMATCH'}]},400);
    const receipt = await post('catalog-results',delivery,202);
    assert.equal(receipt.envelope.catalog.rows[0].platformSku,identity.platformSku);
    assert.equal(receipt.envelope.catalog.rows[0].unitCost,undefined);
    assert.equal((await post('catalog-results',delivery)).deliveryId,receipt.deliveryId);
    const result = await post(batch,{state:'catalog_completed',runnerId,attemptId});
    assert.equal(result.batch.catalogDeliveryId,receipt.deliveryId);
    assert.deepEqual(result.batch.catalogUnmatchedSkcs,[]);
    const {task:done} = await post(base+'control',{action:'release',runnerId});
    assert.equal(done.status,'completed');
    assert.equal(done.summary.delivered,0);
    assert.equal(done.summary.catalogCompleted,1);
  }
  response = await rawPost('/erp/v1/catalog-results', catalogDelivery);
  assert.equal(response.status, 202, await response.clone().text());
  const catalogReceived = await response.json();
  assert.equal(catalogReceived.envelope.type, 'shopeers.erp.catalog.batch');
  assert.equal(catalogReceived.envelope.catalog.ledgerPeriod, '2026-08');
  assert.equal(catalogReceived.envelope.catalog.rows[0].unitCost, undefined, 'catalog carries no monthly costs');
  assert.deepEqual(catalogReceived.envelope.catalog.rows[0].unitConversion, identity.unitConversion);
  assert.equal(catalogReceived.envelope.catalog.warehouseEvidence[0].purchaseRecords[0].unitPrice, 0.00001);
  response = await rawPost('/erp/v1/catalog-results', catalogDelivery);
  assert.equal((await response.json()).idempotent, true);
  for (const changed of [{ ...catalogDelivery, workspaceId: 'foreign' }, { ...catalogDelivery, rows: [{ ...catalogDelivery.rows[0], productName: 'changed' }] }]) {
    response = await rawPost('/erp/v1/catalog-results', changed); assert.equal(response.status, 409);
  }
  response = await rawPost('/erp/v1/catalog-results', { ...catalogDelivery, resultDeliveryId: 'CATALOG-WIDENED', querySkcs: ['FOREIGN'] }); assert.equal(response.status, 400);
  response = await rawPost('/erp/v1/cost-results', { ...catalogDelivery, resultDeliveryId: 'CATALOG-AS-COST', ledgerId: 'FAKE' }); assert.equal(response.status, 409, 'catalog request is never a formal cost request');
  response = await fetch(base + '/erp/v1/cost-batches?workspaceId=workspace-independent'); assert.equal((await response.json()).records.length, 0);
  response = await fetch(base + '/erp/v1/catalog-batches?workspaceId=workspace-independent'); assert.equal((await response.json()).records.length, 1);
  response = await rawPost('/erp/v1/catalog-batches', { status: 'acknowledged', deliveryId: catalogReceived.deliveryId, workspaceId: 'foreign' }); assert.equal(response.status, 404);
  response = await rawPost('/erp/v1/catalog-batches', { status: 'acknowledged', deliveryId: catalogReceived.deliveryId, workspaceId: independentRequest.workspaceId }); assert.equal(response.status, 200);
  response = await fetch(base + '/erp/v1/catalog-batches?workspaceId=workspace-independent'); assert.equal((await response.json()).records.length, 0);

  response = await rawPost('/erp/v1/catalog-results', { ...catalogDelivery, resultDeliveryId: 'CATALOG-FOREIGN-EVIDENCE', warehouseEvidence: { warehouses: [...catalogDelivery.warehouseEvidence.warehouses, { warehouseSku: 'FOREIGN', purchaseRecords: [] }] } }); assert.equal(response.status, 400);
  response = await rawPost('/erp/v1/catalog-results', { ...catalogDelivery, resultDeliveryId: 'CATALOG-FOREIGN-RECORD', warehouseEvidence: { warehouses: [{ ...catalogDelivery.warehouseEvidence.warehouses[0], purchaseRecords: [{ ...catalogDelivery.warehouseEvidence.warehouses[0].purchaseRecords[0], warehouseSku: 'FOREIGN' }] }] } }); assert.equal(response.status, 400);
  response = await rawPost('/erp/v1/requests', { request: { id: independentRequest.id, workspaceId: independentRequest.workspaceId, ledgerId: null, cancel: true } }); assert.equal(response.status, 409, 'cost cancel never cancels catalog requests');
  response = await rawPost('/erp/v1/requests', { request: { id: 'COST-REPLACE-CATALOG', workspaceId: independentRequest.workspaceId, ledgerId: null, platformSkcs: independentRequest.platformSkcs, supersedesRequestId: independentRequest.id }, expectedSkus: independentRequest.confirmedSkus }); assert.equal(response.status, 409, 'cost never supersedes a catalog request');
  const replacementCatalog = { ...independentRequest, id: 'ONLY-CATALOG-REPLACEMENT', idempotencyKey: 'ONLY-REFRESH-2', supersedesRequestId: independentRequest.id };
  response = await rawPost('/erp/v1/requests', { request: { ...replacementCatalog, supersedesRequestId: 'DIRECT-CATALOG-REQUEST' } }); assert.equal(response.status, 409, 'catalog never supersedes a formal cost request');
  response = await rawPost('/erp/v1/requests', { request: replacementCatalog }); assert.equal(response.status, 202);
  response = await rawPost('/erp/v1/catalog-results', { ...catalogDelivery, resultDeliveryId: 'CATALOG-STALE-REQUEST' }); assert.equal(response.status, 409);
  response = await rawPost('/erp/v1/requests', { request: { kind: 'catalog', id: replacementCatalog.id, workspaceId: 'foreign', cancel: true } }); assert.equal(response.status, 409);
  response = await rawPost('/erp/v1/requests', { request: { kind: 'catalog', id: replacementCatalog.id, workspaceId: replacementCatalog.workspaceId, cancel: true } }); assert.equal(response.status, 200);
  response = await fetch(base + '/erp/v1/requests?workspaceId=workspace-independent'); assert.equal((await response.json()).records.length, 0);

  await post("/erp/v1/requests", request("EXPIRED", "SKU-EXPIRED"));
  const spool = await persistedRecords();
  const expired = spool.find((item) => item.kind === "request" && item.requestId === "EXPIRED");
  expired.registeredAt = "2020-01-01T00:00:00.000Z";
  await fs.writeFile(spoolPath, JSON.stringify(spool, null, 2), "utf8");
  response = await fetch(`${base}/erp/v1/requests?workspaceId=workspace-test&includeHistory=true`);
  assert.equal(response.status, 200);
  const history = await response.json();
  assert.equal(history.records.find((item) => item.requestId === "EXPIRED").status, "expired");

  const persistedSpool = await fs.readFile(spoolPath, "utf8");
  assert.equal(persistedSpool.includes(capability), false, "capability must never enter the spool");
  assert.equal(serverStdout.includes(capability), false, "capability must never enter stdout");
  assert.equal(serverStderr.includes(capability), false, "capability must never enter stderr");

  console.log("ERP inbox server tests passed");
} finally {
  child.kill("SIGINT");
  await fs.rm(spoolPath, { force: true });
}

await import("./erp-inbox-spool.test.mjs");
