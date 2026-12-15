import Decimal from "decimal.js";
import { Exact, purchaseAmounts } from "./profitAmounts";
import { assertDomain } from "./errors";
import { DEFAULT_CURRENCY } from "./erpCosts";

export const PROFIT_FORMULA_VERSION = "monthly-profit@8-exact-unit";
export const DEFAULT_WAREHOUSE_RATE = 0.7;

function finiteDecimal(value, label) {
  let amount;
  try {
    amount = new Exact(value);
  } catch {
    amount = null;
  }
  assertDomain(amount?.isFinite(), "invalid_profit_input", `${label}必须是有效数字`, { label, value });
  return amount;
}

function calculateValues({ revenue, quantity, unitCost, warehouseRate, penalty, erpPrecision = false, decision = null, preserveInputs = Boolean(decision) }) {
  const inputAmount = (value, label) => {
    const amount = finiteDecimal(value, label);
    return preserveInputs ? amount : amount.toDecimalPlaces(2, Decimal.ROUND_DOWN);
  };
  const revenueValue = inputAmount(revenue, "销售金额");
  const quantityValue = finiteDecimal(quantity, "销量");
  const rawCost = finiteDecimal(unitCost, "单件成本");
  const costValue = preserveInputs ? rawCost : rawCost.toDecimalPlaces(erpPrecision ? 4 : 2, Decimal.ROUND_DOWN);
  const warehouseRateValue = inputAmount(warehouseRate, "仓储费率");
  const penaltyValue = inputAmount(penalty, "扣款");

  assertDomain(warehouseRateValue.gte(0), "negative_warehouse_rate", "仓储费率不能为负数");

  const rawPurchaseCost = quantityValue.times(costValue);
  const purchaseCost = erpPrecision ? rawPurchaseCost : rawPurchaseCost.toDecimalPlaces(2, Decimal.ROUND_DOWN);
  const warehouseCost = inputAmount(quantityValue.times(warehouseRateValue), "仓储成本");
  const amounts = decision && purchaseAmounts(decision, quantityValue, revenueValue, warehouseCost, penaltyValue);
  const rawProfit = amounts ? new Exact(amounts.profitExact) : revenueValue.minus(purchaseCost).minus(warehouseCost).minus(penaltyValue);
  const profit = erpPrecision ? rawProfit : rawProfit.toDecimalPlaces(2, Decimal.ROUND_DOWN);
  const profitRate = revenueValue.eq(0) ? null : profit.div(revenueValue).times(100);

  return {
    revenue: revenueValue.toNumber(),
    quantity: quantityValue.toNumber(),
    unitCost: costValue.toNumber(),
    ...(amounts ?? {}),
    purchaseCost: amounts ? Number(amounts.purchaseCostExact) : purchaseCost.toNumber(),
    warehouseCost: warehouseCost.toNumber(),
    penalty: penaltyValue.toNumber(),
    profit: profit.toNumber(),
    profitRate: profitRate == null ? null : inputAmount(profitRate, "利润率").toNumber(),
  };
}

export function calculateExactProfitLine({
  revenue,
  quantity,
  costDecision,
  warehouseRate = DEFAULT_WAREHOUSE_RATE,
  penalty = 0,
}) {
  const warehouseCost = finiteDecimal(quantity, "销量")
    .times(finiteDecimal(warehouseRate, "仓储费率"))
    .toNumber();

  if (costDecision?.status !== "final" || costDecision?.calculationMode !== "exact" || !costDecision.eligibleForExactProfit) {
    return {
      calculationMode: "exact",
      status: "blocked",
      finalizable: false,
      currency: DEFAULT_CURRENCY,
      purchaseCost: null,
      warehouseCost,
      profit: null,
      profitRate: null,
      blockingReason: costDecision?.status ?? "missing_cost_decision",
    };
  }

  const values = calculateValues({ revenue, quantity, unitCost: costDecision.unitCost, warehouseRate, penalty, erpPrecision: true, decision: costDecision });
  return {
    ...values,
    calculationMode: "exact",
    status: "calculated",
    finalizable: true,
    currency: costDecision.currency ?? DEFAULT_CURRENCY,
    costSource: costDecision.source,
    costDecisionId: costDecision.id ?? null,
    formulaVersion: PROFIT_FORMULA_VERSION,
  };
}

export function calculateReferenceProfitLine({
  revenue,
  quantity,
  referenceCost,
  warehouseRate = DEFAULT_WAREHOUSE_RATE,
  penalty = 0,
}) {
  assertDomain(referenceCost, "reference_cost_required", "参考利润需要参考成本");
  const values = calculateValues({
    revenue,
    quantity,
    unitCost: referenceCost.unitCostExact ?? referenceCost.unitCost ?? referenceCost.amount,
    erpPrecision: ["erp", "erp_history", "adopted_erp"].includes(referenceCost.referenceKind ?? referenceCost.kind),
    preserveInputs: referenceCost.referenceKind === "adopted_erp",
    warehouseRate,
    penalty,
  });

  return {
    ...values,
    calculationMode: "reference",
    status: "reference",
    finalizable: false,
    currency: referenceCost.currency ?? DEFAULT_CURRENCY,
    referenceKind: referenceCost.referenceKind ?? referenceCost.kind ?? "unspecified",
    formulaVersion: PROFIT_FORMULA_VERSION,
  };
}
