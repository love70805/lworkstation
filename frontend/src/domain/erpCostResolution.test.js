import { describe, expect, it } from "vitest";
import {
  calculateWarehouseCostDecision,
  detectPurchaseCostAnomalies,
  mayHavePurchaseAnomalies,
  normalizePurchaseEvidenceRecord,
  selectFormalPurchaseRecords,
} from "./erpCostResolution";

import { purchaseAmounts } from './profitAmounts';
import { resolveFormalCostDecision } from './costPolicy';

function record(id, date, unitPrice, quantity = 1, extra = {}) {
  return {
    recordId: id,
    warehouseSku: "WH-1",
    purchaseDate: date,
    unitPrice,
    quantity,
    eligible: true,
    exclusionReasons: [],
    ...extra,
  };
}

function normalized(records) {
  return records.map((item, index) => normalizePurchaseEvidenceRecord(item, index, "WH-1"));
}

it('retains every possible anomaly after exclusions, period cutoffs and purchase-total pricing', () => {
  const sets = [[5,5,5,5,5,5], [10,11,10,11,10,12], [3,3,3,3,6,6], [4,4,4,4,3,30], [0,5], [1],
    [12,11,12,5,5,5,5,5,5], [0.4,0.41,0.7,3,0.4,0.5], [15,15,15,15,15,29.9999]];
  let ruledOut = 0;
  for (const prices of sets) for (const masked of [true, false]) for (const cutoff of ['2026-08', '2026-09']) {
    const rows = prices.map((price, i) => record(String(i), i % 3 ? '2026-08-10' : '2026-09-12', 99, 2,
      { amountBasis: 'purchase_total', totalPrice: 2 * price, eligible: !(masked && i % 4 === 0) }));
    const decision = calculateWarehouseCostDecision({ warehouseSku: 'WH-1', purchaseRecords: rows, period: cutoff });
    if (!mayHavePurchaseAnomalies(rows)) { ruledOut++; expect(decision.anomalies).toEqual([]); }
    if (decision.anomalies.length) expect(mayHavePurchaseAnomalies(rows)).toBe(true);
  }
  expect(ruledOut).toBeGreaterThan(0);
});

describe("ERP warehouse cost anomaly detection", () => {
  it("uses all effective history for median/MAD and flags a recent sustained shift", () => {
    const history = Array.from({ length: 10 }, (_, index) => (
      record(`OLD-${index}`, `2026-05-${String(index + 1).padStart(2, "0")}`, 1.99)
    ));
    const recent = [
      record("NEW-1", "2026-07-01", 2.99),
      record("NEW-2", "2026-07-02", 2.99),
      record("NEW-3", "2026-07-03", 2.99),
    ];
    const records = normalized([...history, ...recent]);
    const selected = selectFormalPurchaseRecords(records);
    const result = detectPurchaseCostAnomalies(records, selected);

    expect(result.baseline).toMatchObject({ enabled: true, sampleCount: 13, median: 1.99, mad: 0, tolerance: 0.597 });
    expect(result.anomalies).toHaveLength(3);
    expect(result.anomalies.every((item) => item.reasons.includes("recent_price_shift_high"))).toBe(true);
  });

  it("does not flag ordinary recent fluctuation", () => {
    const records = normalized([
      record("R1", "2026-05-01", 1.9),
      record("R2", "2026-05-02", 1.95),
      record("R3", "2026-05-03", 2),
      record("R4", "2026-06-01", 2.05),
      record("R5", "2026-06-02", 2.1),
      record("R6", "2026-07-01", 2.15),
      record("R7", "2026-07-02", 2.2),
      record("R8", "2026-07-03", 2.05),
    ]);
    const result = detectPurchaseCostAnomalies(records, selectFormalPurchaseRecords(records));
    expect(result.anomalies).toEqual([]);
  });

  it("does not enable historical distribution rules below six positive samples", () => {
    const records = normalized([
      record("R1", "2026-06-01", 1.99),
      record("R2", "2026-06-02", 1.99),
      record("R3", "2026-07-01", 9.99),
      record("R4", "2026-07-02", 9.99),
      record("R5", "2026-07-03", 9.99),
    ]);
    const result = detectPurchaseCostAnomalies(records, selectFormalPurchaseRecords(records));
    expect(result.baseline.enabled).toBe(false);
    expect(result.anomalies).toEqual([]);
  });

  it("flags a single extreme price when history is sufficient", () => {
    const records = normalized([
      ...Array.from({ length: 6 }, (_, index) => record(`R${index}`, `2026-06-${index + 1}`, 10)),
      record("EXTREME", "2026-07-03", 25),
      record("NORMAL-1", "2026-07-02", 10.2),
      record("NORMAL-2", "2026-07-01", 9.8),
    ]);
    const result = detectPurchaseCostAnomalies(records, selectFormalPurchaseRecords(records));
    expect(result.anomalies).toEqual([
      expect.objectContaining({ recordId: "EXTREME", reasons: ["extreme_price_deviation"] }),
    ]);
  });
});

describe("ERP Lworkstation-owned resolutions", () => {
  it("uses recorded purchase totals including services before dividing the latest three quantities", () => {
    const result = calculateWarehouseCostDecision({ warehouseSku: "WH-1", period: "2034-06", purchaseRecords: [
      record("A", "2034-06-12", 2.4, 12, { amountBasis: "purchase_total", totalPrice: 36 }),
      record("B", "2034-06-11", 4, 6, { amountBasis: "purchase_total", totalPrice: 30 }),
      record("C", "2034-05-10", 3, 9, { amountBasis: "purchase_total", totalPrice: 36 }),
      record("OLD", "2034-04-01", 2, 1, { amountBasis: "purchase_total", totalPrice: 2 }),
      record("FUTURE", "2034-07-01", 8, 10, { amountBasis: "purchase_total", totalPrice: 90 }),
      record("CANCELLED", "2034-06-20", 8, 10, { amountBasis: "purchase_total", totalPrice: 90, statusFields: { status: "11" } }),
    ] });
    expect(result).toMatchObject({ totalQuantity: 27, totalPrice: 102, formalUnitCost: 3.7777, selectedRecordIds: ["A", "B", "C"] });
    expect(result.selectedRecords[0]).toMatchObject({ unitPrice: 3, totalPrice: 36, amountBasis: "purchase_total" });
  });

  it.each([
    [['1.2222','1.2223','1.3333'], '3.7778', '1.2222'],
    [Array(3).fill('1.299999999999999999999999'), '3.899999999999999999999997', '1.299999999999999999999999'],
    [['1.239','1.239','1.252'], '3.73', '1.239'],
  ])('uses full source totals %j without rounding the average or the lowest purchase', (amounts, total, lowest) => {
    const result = calculateWarehouseCostDecision({ warehouseSku: 'WH-1', purchaseRecords: amounts.map((value, i) =>
      record(String(i), '2034-06-12', 9, 1, { amountBasis:'purchase_total', totalPrice:value })) });
    expect(String(result.totalPrice)).toBe(total);
    expect(result.purchaseRecords.map(row => String(row.totalPrice))).toEqual(amounts);
    const erpCost = { ...result, costDecision: result };
    const regular = resolveFormalCostDecision({ platformSku:'SKU', erpCost });
    expect(purchaseAmounts(regular, 3, 10, 0).purchaseCostExact).toBe(total);
    const minimum = { ...erpCost, accountingMode:'historical_lowest', unitCost:Number(lowest),
      selectedRecordIds:[result.purchaseRecords.find(row => String(row.totalPrice) === lowest).recordId] };
    expect(resolveFormalCostDecision({ platformSku:'SKU', erpCost:minimum }).unitCostExact).toBe(lowest);
  });

  it("sums original amounts without rounding repeating per-item prices first", () => {
    const result = calculateWarehouseCostDecision({ warehouseSku: "WH-1", purchaseRecords: [
      record("A", "2034-06-12", 0.2, 3, { amountBasis: "purchase_total", totalPrice: 1 }),
      record("B", "2034-06-11", 0.2, 7, { amountBasis: "purchase_total", totalPrice: 2 }),
    ] });
    expect(result).toMatchObject({ totalQuantity: 10, totalPrice: 3, formalUnitCost: 0.3 });
  });

  it.each([["ignore_anomaly", 1, 4], ["confirm_true_price", 1, 4], ["correct_price", 2, 8]])("preserves total evidence while applying %s explicitly", (action, resolvedUnitPrice, totalPrice) => {
    const purchaseRecords = [record("ONE", "2034-06-12", 0.5, 4, { amountBasis: "purchase_total", totalPrice: 4 })];
    const before = structuredClone(purchaseRecords);
    const result = calculateWarehouseCostDecision({ warehouseSku: "WH-1", purchaseRecords, resolutions: [{
      recordId: "ONE", warehouseSku: "WH-1", action, originalUnitPrice: 1, resolvedUnitPrice,
      resolvedBy: "synthetic-user", resolvedAt: "2034-06-13T00:00:00Z",
    }] });
    expect(result).toMatchObject({ formalUnitCost: resolvedUnitPrice, totalPrice });
    expect(result.selectedRecords[0].totalPrice).toBe(4);
    expect(purchaseRecords).toEqual(before);
  });

  it("does not fabricate a missing or invalid recorded purchase total from the base unit price", () => {
    for (const totalPrice of [null, "", -1, "bad"]) {
      const result = calculateWarehouseCostDecision({ warehouseSku: "WH-1", purchaseRecords: [
        record("A", "2034-06-12", 4, 3, { amountBasis: "purchase_total", totalPrice }),
      ] });
      expect(result.formalUnitCost).toBeNull();
      expect(result.selectedRecords).toHaveLength(0);
    }
  });

  it("allows a real one-yuan price to be confirmed without changing it", () => {
    const purchaseRecords = [
      record("ONE", "2026-07-03", 1, 2),
      record("R2", "2026-07-02", 1.1, 1),
      record("R3", "2026-07-01", 1.2, 1),
    ];
    const result = calculateWarehouseCostDecision({
      warehouseSku: "WH-1",
      purchaseRecords,
      evidenceComplete: true,
      resolutions: [{
        warehouseSku: "WH-1",
        recordId: "ONE",
        action: "confirm_true_price",
        originalUnitPrice: 1,
        resolvedUnitPrice: 1,
        resolvedBy: "local-user",
        resolvedAt: "2026-08-12T08:00:00.000Z",
      }],
    });
    expect(result).toMatchObject({ resolutionStatus: "resolved", unresolvedAnomalyCount: 0, unitCost: 1.075 });
  });

  it("does not allow a zero price to be confirmed as true", () => {
    const result = calculateWarehouseCostDecision({
      warehouseSku: "WH-1",
      purchaseRecords: [record("ZERO", "2026-07-03", 0)],
      evidenceComplete: true,
      resolutions: [{
        warehouseSku: "WH-1",
        recordId: "ZERO",
        action: "confirm_true_price",
        originalUnitPrice: 0,
        resolvedUnitPrice: 0,
        resolvedBy: "local-user",
        resolvedAt: "2026-08-12T08:00:00.000Z",
      }],
    });
    expect(result).toMatchObject({ resolutionStatus: "pending", unresolvedAnomalyCount: 1, formalUnitCost: null });
  });

  it("recomputes the weighted latest-three cost from corrected prices", () => {
    const result = calculateWarehouseCostDecision({
      warehouseSku: "WH-1",
      purchaseRecords: [
        record("ZERO", "2026-07-03", 0, 2),
        record("R2", "2026-07-02", 2, 1),
        record("R3", "2026-07-01", 3, 1),
      ],
      evidenceComplete: true,
      resolutions: [{
        warehouseSku: "WH-1",
        recordId: "ZERO",
        action: "correct_price",
        originalUnitPrice: 0,
        resolvedUnitPrice: 4,
        reason: "ERP 录入错误",
        resolvedBy: "local-user",
        resolvedAt: "2026-08-12T08:00:00.000Z",
      }],
    });
    expect(result).toMatchObject({
      resolutionStatus: "resolved",
      selectedRecordIds: ["ZERO", "R2", "R3"],
      totalQuantity: 4,
      totalPrice: 13,
      unitCost: 3.25,
      formalUnitCost: 3.25,
    });
  });

  it("keeps incomplete evidence preview-only even with no detected anomaly", () => {
    const result = calculateWarehouseCostDecision({
      warehouseSku: "WH-1",
      purchaseRecords: [record("R1", "2026-07-01", 2)],
      evidenceComplete: false,
    });
    expect(result).toMatchObject({ resolutionStatus: "pending", anomalyCount: 0, formalUnitCost: null, unitCost: 2 });
  });

  it("preserves four decimals in formal weighted unit cost", () => {
    const result = calculateWarehouseCostDecision({
      warehouseSku: "WH-1",
      evidenceComplete: true,
      purchaseRecords: [
        record("R1", "2026-07-02", 1.239, 1),
        record("R2", "2026-07-01", 1.239, 2),
      ],
    });

    expect(result).toMatchObject({ totalPrice: 3.717, unitCost: 1.239, formalUnitCost: 1.239 });
  });

  it("independently excludes cancelled, current-month and invalid records", () => {
    const result = calculateWarehouseCostDecision({
      warehouseSku: "WH-1",
      currentYearMonth: 202608,
      evidenceComplete: true,
      purchaseRecords: [
        record("VALID", "2026-07-01", 2, 2),
        record("CANCELLED", "2026-07-03", 50, 1, { statusFields: { paymentStatus: "已取消" } }),
        record("CURRENT", "2026-08-01", 60, 1),
        record("INVALID", "2026-07-02", 70, 0),
      ],
    });
    expect(result).toMatchObject({
      resolutionStatus: "resolved",
      selectedRecordIds: ["VALID"],
      totalQuantity: 2,
      totalPrice: 4,
      unitCost: 2,
    });
    expect(result.purchaseRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: "CANCELLED", eligible: false, exclusionReasons: ["cancelled_or_closed"] }),
      expect.objectContaining({ recordId: "CURRENT", eligible: false, exclusionReasons: ["current_month"] }),
      expect.objectContaining({ recordId: "INVALID", eligible: false, exclusionReasons: ["invalid_purchase_detail"] }),
    ]));
  });
});
