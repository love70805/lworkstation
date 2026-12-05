import { Exact as Decimal } from "../domain/profitAmounts";

export function decimal(value, fallback = 0) {
  try {
    return new Decimal(value ?? fallback);
  } catch {
    return new Decimal(fallback);
  }
}

// unitCost is the applied price from the cost policy.
export function calculateProfit({ revenue, quantity, unitCost, warehouseRate, penalty = 0 }) {
  const revenueAmount = decimal(revenue);
  const warehouseRateAmount = decimal(warehouseRate);
  const penaltyAmount = decimal(penalty);

  if (unitCost === null || unitCost === undefined || unitCost === "") {
    return {
      purchaseCost: null,
      warehouseCost: decimal(quantity).times(warehouseRateAmount).toNumber(),
      profit: null,
    };
  }

  const unitCostAmount = decimal(unitCost);
  const purchaseCost = decimal(quantity).times(unitCostAmount);
  const warehouseCost = decimal(quantity).times(warehouseRateAmount);
  const profit = revenueAmount.minus(purchaseCost).minus(warehouseCost).minus(penaltyAmount);

  return {
    purchaseCost: purchaseCost.toNumber(),
    warehouseCost: warehouseCost.toNumber(),
    profit: profit.toNumber(),
  };
}

export function sumMoney(values) {
  return values.reduce((total, value) => total.plus(value ?? 0), new Decimal(0)).toNumber();
}
