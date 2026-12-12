import { aggregateLedgerRows, createLedgerGroupKey, createLedgerSkuKey, summarizeLedgerGroups, summarizeLedgerRows } from "./ledgerImport";
import { validateSalesMapping } from "../lib/salesImport";
import { normalizeSalesSourceCoverage, salesSourceDateEvidence } from "./selectionSalesLabels";
import { isProcurement, salesImportGroup as importGroup } from './procurementIdentity';
const storeSales = (rows, store) => rows.filter(row => !isProcurement(row) && canonicalStore(row.store) === store);

export const canonicalStore = (value) => String(value ?? "").normalize("NFKC").trim().toUpperCase();

// Canonical serialization is used only for bounded chunks. SHA-256 binds every
// chunk, its position and metadata without retaining a second full ledger string.
export function importSignature(value) {
  if (Array.isArray(value)) return `[${value.map(importSignature).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${importSignature(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function effectiveImportOptions(item) {
  const filters = item.filterOptions ?? {};
  return {
    ...(isProcurement(item) ? { sourceKind: item.sourceKind } : {}),
    importMode: item.importMode ?? "append",
    sourceCoverage: item.sourceCoverage ?? null,
    mapping: Object.fromEntries(Object.entries(item.mapping ?? {}).filter(([, value]) => Boolean(value))),
    filterOptions: {
      deriveAmountFromUnitPrice: Boolean(filters.deriveAmountFromUnitPrice),
      ...Object.fromEntries(["movementTypes", "supplierNumbers"].filter((key) => Array.isArray(filters[key])).map((key) => [key, [...new Set(filters[key].map((v) => String(v).normalize("NFKC").trim()))].sort()])),
    },
  };
}

export function sourceSalesRow(row) {
  const { id, workspaceId, ledgerId, batchId, importedAt, ...source } = row;
  return source;
}

function canonicalEntry(_key, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  // Keep the same sorted JSON (including literal "__proto__" fields) without
  // allocating a key/value pair for every cell. JSON omits undefined values.
  const sorted = Object.create(null);
  for (const key of Object.keys(entry).sort()) sorted[key] = entry[key];
  return sorted;
}
async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value, canonicalEntry));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
async function rowsSignature(rows, normalize = false) {
  const chunks = [];
  for (let start = 0; start < rows.length; start += 128) {
    const chunk = rows.slice(start, start + 128);
    chunks.push(await digest(normalize ? chunk.map(row => ({ ...sourceSalesRow(row), store: canonicalStore(row.store) })) : chunk));
  }
  return digest({ algorithm: "sales-import-sha256-chunks-v1", length: rows.length, chunks });
}
const effectiveRowsSignature = rows => rowsSignature(rows, true);
async function inputSignature(items) {
  const metadata = [];
  for (const { rows, ...item } of items) metadata.push({ ...item, rowsDigest: await rowsSignature(rows) });
  return digest(metadata);
}

export function prepareSalesImportItems(items, { period, ownedRows = false } = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error("请至少选择一个台账文件。");
  const stores = new Set();
  const hashes = new Set();
  const ids = new Set();
  return items.map((item) => {
    const fail = (message) => { throw new Error(`${item.fileName || "台账文件"}：${message}`); };
    const storeName = String(item.storeName ?? "").normalize("NFKC").trim();
    const store = canonicalStore(storeName);
    const sourceCoverage = normalizeSalesSourceCoverage(item.sourceCoverage, { period, storeName });
    if (sourceCoverage?.version === 2 && JSON.stringify(sourceCoverage.supplierNumbers) !== JSON.stringify([...(new Set((item.filterOptions?.supplierNumbers ?? []).map(value => String(value).normalize('NFKC').trim())))].sort())) fail("导入货号与来源范围不一致，请重新预览。");
    const importMode = item.importMode ?? "append";
    if (!["append", "replace_store_month"].includes(importMode)) fail("导入方式无效。");
    if (importMode === "replace_store_month" && sourceCoverage?.scope !== "full_month") fail("完整替换本店本月需要声明完整月台账。");
    if (!item.itemId || ids.has(item.itemId)) fail("文件标识缺失或重复，请重新选择文件。");
    if (!store) fail("请确认店铺。");
    if (!isProcurement(item) && stores.has(store)) fail("整批不能有两个文件属于同一店铺。");
    if (!item.fileHash) fail("缺少来源文件哈希，请重新解析。");
    if (hashes.has(item.fileHash)) fail("整批存在相同文件内容，请移除重复文件并核对店铺。");
    const mappingIssues = validateSalesMapping(item.mapping ?? {}, { defaultStore: storeName });
    const columns = Object.values(item.mapping ?? {}).filter(Boolean);
    if (mappingIssues.length || new Set(columns).size !== columns.length) fail("必需映射缺失或来源列重复映射。");
    if (!item.summary || item.summary.errorCount > 0 || item.summary.errors?.length) fail("存在错误行，请修正文件后重试。");
    if (!item.rows?.length) fail("没有有效数据行。");
    const selectedSuppliers = sourceCoverage?.version === 2 ? new Set(sourceCoverage.supplierNumbers) : null;
    const rows = item.rows.map((raw) => {
      if (selectedSuppliers && !selectedSuppliers.has(String(raw.supplierNumber ?? '').normalize('NFKC').trim())) fail("存在未选择货号的数据行，请重新预览。");
      if (canonicalStore(raw.store) !== store) fail(`第 ${raw.sourceRow ?? "?"} 行店铺与确认店铺不一致。`);
      if (!String(raw.platformSku ?? "").trim() || ![raw.quantity, raw.amount].every(Number.isFinite)) fail("存在未经有效校验的数据行。");
      if (period && raw.sourceAddedDate && !raw.sourceAddedDate.startsWith(`${period}-`)) fail(`第 ${raw.sourceRow ?? "?"} 行来源月份与账本 ${period} 不一致，请按月处理。`);
      // Staged rows were freshly cloned by IndexedDB into a disposable worker;
      // they have no caller aliases and do not need a second whole-file copy.
      const row = ownedRows ? raw : structuredClone(sourceSalesRow(raw));
      if (isProcurement(row) !== isProcurement(item)) fail("销售来源类型与文件不符。");
      if (isProcurement(row) && (importMode !== 'append' || !row.orderId || !row.sourceAddedDate?.startsWith(period + '-') ||
          !row.platformSkc || !row.supplierNumber || row.quantity <= 0 || row.amount < 0 ||
          Number(row.amountExact) !== row.amount || Number(row.quantityExact) !== row.quantity)) fail("代采明细的结算月份、货款、数量或商品归属无效。");
      if (ownedRows) for (const key of ['id', 'workspaceId', 'ledgerId', 'batchId', 'importedAt']) delete row[key];
      row.store = storeName;
      row.groupKey = createLedgerGroupKey(row);
      row.skuKey = createLedgerSkuKey(row);
      return row;
    });
    stores.add(store); hashes.add(item.fileHash); ids.add(item.itemId);
    const { rows: originalRows, ...metadata } = item;
    return { ...structuredClone(metadata), storeName, sourceCoverage, importMode, rows };
  });
}

// Caller passes one ledger's current rows. Whole-store deletion is authorized
// only by the explicit mode; a completeness declaration alone keeps group scope.
export function getSalesImportReplacementRows(existingRows, pendingItems) {
  const keys = new Set(pendingItems.flatMap(item => item.rows.map(importGroup)));
  const stores = new Set(pendingItems.filter(item => item.importMode === "replace_store_month" && item.sourceCoverage?.scope === "full_month").map(item => canonicalStore(item.storeName)));
  return existingRows.filter(row => keys.has(importGroup(row)) || !isProcurement(row) && stores.has(canonicalStore(row.store)));
}

// Only these fields participate in grouping and the established financial
// summary. Full source values are hashed before this disposable projection;
// writes still read the immutable full rows from the import stage.
const planRowFields = ['id','batchId','store','groupKey','skuKey','platformSkc','supplierNumber','platformSku','sku','attribute','sourceRow','quantity','amount','isDeduction','deductionAmount','penalty','orderId','order1688','hasDirectUnitCost','directUnitCost','hasDirectPenalty','directPenalty','sourceKind','procurementBusinessId','procurementSourceId'];
function projectPlanRow(row) {
  const projected = {};
  for (const key of planRowFields) if (row[key] !== undefined) projected[key] = row[key];
  return projected;
}

export async function compactSalesImportPlan(input, loadItem) {
  let existingRows = input.existingRows;
  const snapshot = { batches: new Map(), stores: new Map(), incoming: new Map(), dates: new Map() };
  snapshot.target = await digest({ ledger: input.ledger ?? null, rowsDigest: await rowsSignature(existingRows), batches: input.batches });
  const candidateIds = new Set(input.batches.filter(batch => input.items.some(item => item.fileHash === batch.fileHash)).map(batch => batch.id));
  for (const id of candidateIds) snapshot.batches.set(id, await effectiveRowsSignature(existingRows.filter(row => row.batchId === id)));
  for (const item of input.items) if (item.importMode === 'replace_store_month' && input.batches.some(batch => batch.fileHash === item.fileHash)) {
    const store = canonicalStore(item.storeName);
    if (!snapshot.stores.has(store)) snapshot.stores.set(store, await effectiveRowsSignature(storeSales(existingRows, store)));
  }
  input.existingRows = existingRows.map(projectPlanRow);
  existingRows = null;
  const items = [], metadata = [];
  for (const source of input.items) {
    let item = await loadItem(source);
    const { rows, ...rest } = item;
    metadata.push({ ...rest, rowsDigest: await rowsSignature(rows) });
    if (input.batches.some(batch => batch.fileHash === item.fileHash)) snapshot.incoming.set(item.itemId, await effectiveRowsSignature(rows));
    snapshot.dates.set(item.itemId, salesSourceDateEvidence(rows, { period: input.ledger?.period ?? item.sourceCoverage?.period ?? input.period }));
    items.push({ ...rest, rows: rows.map(projectPlanRow) });
    item = null;
  }
  snapshot.input = await digest(metadata);
  return planSalesImportsCore({ ...input, items }, snapshot);
}

export function planSalesImports(input) { return planSalesImportsCore(input); }
async function planSalesImportsCore({ ledger, existingRows, batches, items, ledgerId, period }, snapshot) {
  const rowsByGroup = new Map();
  const rowsByBatch = new Map();
  for (const row of existingRows) {
    const key = importGroup(row);
    if (!rowsByGroup.has(key)) rowsByGroup.set(key, []);
    if (!rowsByBatch.has(row.batchId)) rowsByBatch.set(row.batchId, []);
    rowsByGroup.get(key).push(row);
    rowsByBatch.get(row.batchId).push(row);
  }
  const results = [];
  const incomingProcurement = new Set();
  for (const item of items) {
    const candidates = batches.filter((batch) => batch.fileHash === item.fileHash);
    if (candidates.some((batch) => canonicalStore(batch.store) !== canonicalStore(item.storeName))) {
      throw new Error(`${item.fileName}：相同文件内容曾分配到不同店铺，请核对来源文件。`);
    }
    let duplicate = null;
    if (candidates.length) {
      const rowSignature = snapshot ? snapshot.incoming.get(item.itemId) : await effectiveRowsSignature(item.rows);
      for (const batch of candidates) {
        if (batch.status === "completed"
          && importSignature(effectiveImportOptions(batch)) === importSignature(effectiveImportOptions(item))
          && batch.validRowCount === item.rows.length
          && (snapshot ? snapshot.batches.get(batch.id) : await effectiveRowsSignature(rowsByBatch.get(batch.id) ?? [])) === rowSignature
          && (item.importMode !== "replace_store_month" || (snapshot ? snapshot.stores.get(canonicalStore(item.storeName)) : await effectiveRowsSignature(storeSales(existingRows, canonicalStore(item.storeName)))) === rowSignature)) {
          duplicate = batch; break;
        }
      }
    }
    const incomingGroups = new Map();
    for (const row of item.rows) {
      const key = importGroup(row);
      if (!incomingGroups.has(key)) incomingGroups.set(key, []);
      incomingGroups.get(key).push(row);
    }
    const keys = new Set(incomingGroups.keys());
    if (isProcurement(item) && !duplicate) {
      for (const key of keys) {
        if (incomingProcurement.has(key)) throw new Error(item.fileName + ' 与本次其他文件含相同的代采交易，请核对后分次导入。');
        incomingProcurement.add(key);
      }
    }
    const replaceStore = item.importMode === "replace_store_month";
    // Regular imports replace ledger groups. Procurement replaces transactions,
    // so a single ledger group can span multiple independent preview entries.
    const ledgerGroups = aggregateLedgerRows(item.rows);
    const canReuseGroups = !duplicate && !isProcurement(item) && !incomingGroups.has(null) && !incomingGroups.has(undefined);
    const grouped = canReuseGroups ? new Map(ledgerGroups.map(group => [group.groupKey, group])) : null;
    const incomingSummary = (key, rows) => {
      const group = grouped?.get(key);
      return group ? summarizeLedgerGroups([group]) : summarizeLedgerRows(rows);
    };
    const replacementKeys = replaceStore ? new Set([...keys, ...storeSales(existingRows, canonicalStore(item.storeName)).map(importGroup)]) : keys;
    const overlaps = duplicate ? [] : [...replacementKeys].flatMap((groupKey) => {
      const oldRows = rowsByGroup.get(groupKey) ?? [];
      if (!oldRows.length) return [];
      const newRows = incomingGroups.get(groupKey) ?? [];
      const identity = newRows[0] ?? oldRows[0];
      return [{ groupKey, store: item.storeName, platformSkc: identity.platformSkc, supplierNumber: identity.supplierNumber, removed: !newRows.length,
        before: { ...summarizeLedgerRows(oldRows), rowCount: oldRows.length },
        after: { ...incomingSummary(groupKey, newRows), rowCount: newRows.length } }];
    });
    const additions = duplicate ? [] : [...incomingGroups].filter(([groupKey]) => !(rowsByGroup.get(groupKey)?.length)).map(([groupKey, newRows]) => ({
      groupKey, store: item.storeName, platformSkc: newRows[0].platformSkc, supplierNumber: newRows[0].supplierNumber,
      added: true, before: { ...summarizeLedgerRows([]), rowCount: 0 }, after: { ...incomingSummary(groupKey, newRows), rowCount: newRows.length },
    }));
    results.push({ itemId: item.itemId, fileName: item.fileName, storeName: item.storeName,
      status: duplicate ? "skipped_duplicate" : "ready", batchId: duplicate?.id ?? null,
      validRowCount: item.rows.length, ignoredRowCount: item.summary.ignoredCount ?? 0, errorCount: 0,
      summary: summarizeLedgerGroups(ledgerGroups), dateEvidence: snapshot ? snapshot.dates.get(item.itemId) : salesSourceDateEvidence(item.rows, { period: ledger?.period ?? item.sourceCoverage?.period ?? period }), overlaps, additions, replacementScope: replaceStore ? "store_month" : "groups",
      sourceCoverage: item.sourceCoverage ?? null, importMode: item.importMode ?? "append",
      removedGroupCount: overlaps.filter(group => group.removed).length,
      addedGroupCount: duplicate ? 0 : keys.size - overlaps.filter(group => !group.removed).length, replacedGroupCount: overlaps.filter(group => !group.removed).length });
  }
  const pending = items.filter((item, index) => results[index].status !== "skipped_duplicate");
  const replacementRows = new Set(getSalesImportReplacementRows(existingRows, pending));
  const pendingRows = pending.length === 1 ? pending[0].rows : pending.flatMap(item => item.rows);
  const retainedRows = existingRows.filter(row => !replacementRows.has(row));
  const finalRows = retainedRows.length ? retainedRows.concat(pendingRows) : pendingRows;
  // Reuse only identical row sets. Adding file totals would count shared orders twice.
  const summary = pending.length === 1
    ? { ...results.find(result => result.status === "ready").summary } : summarizeLedgerRows(pendingRows);
  // Preserve every distinct parent identity; collapsing to store/SKU here would
  // hide conflicting SKCs from the repository's formal cost coverage check.
  const costTargets = [...new Map(finalRows.map(row => [JSON.stringify([canonicalStore(row.store), String(row.platformSku ?? row.sku).normalize('NFKC').trim().toUpperCase(), String(row.platformSkc ?? '').normalize('NFKC').trim().toUpperCase()]), { store: row.store, platformSku: row.platformSku ?? row.sku, platformSkc: row.platformSkc ?? '' }])).values()];
  return { ledgerId, items: results, replacementRowIds: [...replacementRows].map(row => row.id),
    inputSignature: snapshot ? snapshot.input : await inputSignature(items),
    targetSignature: snapshot ? snapshot.target : await digest({ ledger: ledger ?? null, rowsDigest: await rowsSignature(existingRows), batches }),
    summary, finalSummary: retainedRows.length ? summarizeLedgerRows(finalRows) : { ...summary }, costTargets,
    requiresOverwrite: results.some((item) => item.overlaps.length > 0) };
}
