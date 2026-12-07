import { Exact, purchaseAmounts, sumCostAmounts } from "./profitAmounts";
export { Exact, displayMoney } from "./profitAmounts";
import { canonicalPlatformSku } from "./identifiers";
import { createLedgerGroupKey, createLedgerSkuKey } from "./ledgerImport";
import { buildLedgerSkuIdentityIndex, resolveLedgerCostDecision, describeLedgerCostIdentityIssue } from './ledgerCostIdentity';
import { selectManualOverride, manualSnapshot, storeSkuKey } from "./manualCostOverride";
import { costEvaluationPeriod } from './inventoryAccounting';
import { isProcurement } from './procurementIdentity';

export const REPORT_FORMULA_VERSION = "monthly-report@6-applied-unit";
export const REPORT_TEMPLATE_VERSION = "profit-zebra@22-store-procurement";
export const FINAL_FILE_TEMPLATES = [REPORT_TEMPLATE_VERSION, "profit-zebra@21-frozen-headers", "profit-zebra@20-full-amounts", "profit-zebra@19-text-identifiers", "profit-zebra@18-frozen-summary-header", "profit-zebra@17-mode-precision", "profit-zebra@16-store-deductions", "profit-zebra@15-optional-dispatch", "profit-zebra@14-profit-colors"];
// Only newly generated, complete files carry this marker. Existing snapshots
// retain the archived-layout conversion path without migration.
export const REPORT_DOWNLOAD_FORMAT = 'profit-final-file@1';
export const REPORT_TABLES = ["monthlySupplementBatches", "monthlySupplementRows", "profitReports", "profitReportLines"];
export function exact(value, { nonnegative = false } = {}) {
  if (value == null || String(value).trim() === "") throw new Error("金额或数量尚未填写。");
  let number;
  try { number = new Exact(value); } catch { throw new Error("数量或金额格式无效，请核对源数据中的十进制数值。"); }
  if (!number.isFinite() || (nonnegative && number.isNegative())) throw new Error("金额或数量必须为有效的非负十进制数。");
  return number.toFixed();
}
export const exactSum = (rows, key) => key === 'purchaseCostExact' || key === 'profitExact'
  ? sumCostAmounts(rows, key).decimal()
  : rows.reduce((sum, row) => sum.plus(row[key] ?? 0), new Exact(0)).toFixed();
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function sha256(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// An exported report keeps every source reference. The interactive page needs
// the same exact sums, the source count and its first reference only.
export function groupReportSales(salesRows, preview = false, freezeSources = false) {
  const groups = new Map();
  for (const source of salesRows) {
    if (/盘亏/.test(source.movementType ?? "")) continue;
    if (source.isDeduction || Number(source.penalty ?? 0) !== 0 || /扣款|罚款|违约/.test(source.movementType ?? "")) throw new Error("台账含旧罚款记录，请重新导入纯销售台账，并将扣款登记到独立扣款来源，避免重复扣款。");
    const procurement = isProcurement(source);
    const key = !preview && procurement ? JSON.stringify([source.batchId, source.sourceSheet, source.sourceRow, source.id])
      : JSON.stringify([createLedgerGroupKey(source), createLedgerSkuKey(source)]);
    if (!groups.has(key)) groups.set(key, { lineKind: "product", store: source.store, platformSkc: source.platformSkc ?? "", groupSkc: source.platformSkc || source.supplierNumber, platformSku: source.platformSku, canonicalPlatformSku: canonicalPlatformSku(source.platformSku), supplierNumber: source.supplierNumber ?? "", attribute: source.attribute ?? "", quantityExact: "0", revenueExact: "0", sourceRows: [],
      ...(procurement ? { sourceKind: source.sourceKind } : {}),
      ...(procurement && !preview ? { orderId: source.orderId, procurementBusinessId: source.procurementBusinessId,
        procurementSourceId: source.procurementSourceId, settlementDate: source.sourceAddedDate,
        sourceFile: source.sourceFile, sourceFileHash: source.sourceFileHash } : {}) });
    const row = groups.get(key);
    const quantityExact = exact(source.quantityExact ?? source.quantity), amountExact = exact(source.amountExact ?? source.amount);
    row.quantityExact = new Exact(row.quantityExact).plus(quantityExact).toFixed();
    row.revenueExact = new Exact(row.revenueExact).plus(amountExact).toFixed();
    if (!preview || !row.sourceRows.length) row.sourceRows.push({ id: source.id, batchId: source.batchId, sourceSheet: source.sourceSheet, sourceRow: source.sourceRow,
      ...(freezeSources ? { quantityExact, amountExact } : {}) });
    if (preview) row.sourceRowCount = (row.sourceRowCount ?? 0) + 1;
  }
  if (!groups.size) throw new Error("账本没有可生成报告的销售明细。");
  return [...groups.values()];
}

export function buildReportProducts(input, checkPeriod) {
  return priceReportGroups(input, groupReportSales(input.salesRows, false, input.freezeSources), checkPeriod);
}

export function priceReportGroups({ ledger, salesRows, erpCosts, approvals, allowMissing = false, freezeSources = false }, groups, checkPeriod) {
  const identities = buildLedgerSkuIdentityIndex(salesRows);
  const costs = new Map(erpCosts.map(row => [canonicalPlatformSku(row.platformSku), row]));
  const manualGroups = new Map();
  for (const approval of approvals ?? []) {
    if (manualSnapshot(approval)?.kind !== "manual_override") continue;
    const key = storeSkuKey(manualSnapshot(approval).store, approval.platformSku);
    if (!manualGroups.has(key)) manualGroups.set(key, []);
    manualGroups.get(key).push(approval);
  }
  const rate = exact(ledger.warehouseRate ?? "0.7", { nonnegative: true });
  return groups.map(row => {
    const scope = { workspaceId: ledger.workspaceId, ledgerId: ledger.id, store: row.store, platformSku: row.platformSku };
    const cost = costs.get(row.canonicalPlatformSku);
    const manualOverride = selectManualOverride(manualGroups.get(storeSkuKey(row.store, row.platformSku)), scope);
    const decision = resolveLedgerCostDecision({ ...scope, accountingMode: ledger.accountingMode, identity: identities.get(row.canonicalPlatformSku), period: costEvaluationPeriod(ledger), erpCost: cost, manualOverride }, checkPeriod);
    if (!decision.eligibleForExactProfit) {
      if (allowMissing) return { ...row, unitCostExact:null, purchaseCostExact:null, profitExact:null, warehouseCostExact:new Exact(row.quantityExact).times(rate).toFixed(), costSource:decision.source, costSourceRecordId:decision.sourceRecordId, costIdentityIssue:decision.identityIssue ?? null };
      if (decision.identityIssue) throw new Error(`${describeLedgerCostIdentityIssue(decision.identityIssue)}不能生成报告。`);
      throw new Error(`${row.store} / ${row.platformSku} 缺少正式成本，不能生成报告。`);
    }
    const warehouseCostExact = new Exact(row.quantityExact).times(rate).toFixed();
    return { ...row, ...purchaseAmounts(decision, row.quantityExact, row.revenueExact, warehouseCostExact), accountingMode: decision.accountingMode, warehouseCostExact, costSource: decision.source, costSourceRecordId: decision.sourceRecordId, costApprovalId: decision.approvalId, orderNumber: cost?.orderNumber ?? "",
      costPurchaseRecords: decision.source === "erp" ? adoptedCostEvidence(cost).selected : [],
      ...(freezeSources && manualOverride ? { manualCostSource: { id:manualOverride.id, approvedAmount:manualOverride.approvedAmount,
        approvedBy:manualOverride.approvedBy, approvedAt:manualOverride.approvedAt, reason:manualOverride.reason } } : {}),
      ...(freezeSources && decision.source === 'erp' ? { erpCostSource: { id:cost.id, batchId:cost.batchId, sourceInboxId:cost.sourceInboxId,
        sourceCostRowId:cost.sourceCostRowId, warehouseSku:cost.warehouseSku, unitCost:cost.unitCostExact ?? cost.unitCost } } : {}),
      costResolutionVersion: decision.source === "erp" ? adoptedCostEvidence(cost).decision?.resolutionVersion ?? null : null };
  }).sort((a,b) => a.store.localeCompare(b.store,"zh-CN") || a.groupSkc.localeCompare(b.groupSkc) || a.platformSku.localeCompare(b.platformSku));
}

export function reportTotals(products, dispatchQuantityExact, warehouseRateExact, deductions = []) {
  const stores = [...new Set(products.map(row => row.store))];
  if (deductions.some(row => !stores.includes(row.store))) throw new Error("扣款店铺不在未扣款报告基础中。");
  const dispatchAmountExact = dispatchQuantityExact === null ? null : new Exact(dispatchQuantityExact).times(warehouseRateExact).toFixed();
  const productProfit = sumCostAmounts(products, "profitExact");
  const productProfitExact = productProfit.decimal();
  const preDeduction = productProfit.plus(dispatchAmountExact ?? 0);
  const preDeductionExact = preDeduction.decimal();
  const deductionExact = exactSum(deductions, "signedAmountExact");
  return { quantityExact: exactSum(products,"quantityExact"), revenueExact: exactSum(products,"revenueExact"), purchaseCostExact: exactSum(products,"purchaseCostExact"), warehouseCostExact: exactSum(products,"warehouseCostExact"), productProfitExact, dispatchQuantityExact, dispatchAmountExact, preDeductionExact, deductionExact, profitExact: preDeduction.minus(deductionExact).decimal(), stores: stores.map(store => {
    const lines = products.filter(row => row.store === store);
    const deductionExact = exactSum(deductions.filter(row => row.store === store), "signedAmountExact");
    const storeProfit = sumCostAmounts(lines,"profitExact");
    const profitExact = storeProfit.decimal();
    return { store, quantityExact: exactSum(lines,"quantityExact"), revenueExact: exactSum(lines,"revenueExact"), profitExact, deductionExact, financialProfitExact: storeProfit.minus(deductionExact).decimal() };
  }) };
}

export function legacyReportLine(line) {
  const amount = value => value == null ? null : Number(value);
  return { ...line, quantity: Number(line.quantityExact), qty: Number(line.quantityExact), revenue: Number(line.revenueExact), unitCost: amount(line.unitCostExact), purchaseCost: amount(line.purchaseCostExact), warehouseCost: amount(line.warehouseCostExact), profit: amount(line.profitExact), penalty: 0, finalizable: line.unitCostExact != null };
}
import { adoptedCostEvidence } from "./erpPurchaseEvidence";
