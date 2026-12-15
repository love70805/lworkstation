import { canonicalPlatformSkc, canonicalPlatformSku } from "../domain/identifiers";
import { aggregateLedgerRows, flattenLedgerGroups } from "../domain/ledgerImport";
import { storeIdentity, storeSkuKey } from "../domain/manualCostOverride";
import { summarizeProfitRows } from "./profitPrecision";

export function groupImportedSales(rows, knownCosts = []) {
  const costs = new Map(knownCosts
    .filter((row) => row.unitCost != null)
    .map((row) => [canonicalPlatformSku(row.platformSku ?? row.sku), row]));
  const grouped = flattenLedgerGroups(aggregateLedgerRows(rows));

  return grouped.map((row) => {
    const cost = costs.get(row.canonicalPlatformSku);
    return {
      ...row,
      name: cost?.name ?? row.platformSku,
      image: cost?.image ?? null,
      unitCost: cost?.unitCost ?? null,
      costSource: cost?.costSource ?? cost?.source ?? null,
      status: cost?.unitCost != null ? "Matched" : "Missing",
    };
  });
}

export function countProfitIdentities(rows = []) {
  const skcs = new Set();
  const storeSkus = new Set();
  for (const { platformSkc, store, platformSku } of rows) {
    if (String(platformSkc ?? "").normalize("NFKC").trim()) skcs.add(canonicalPlatformSkc(platformSkc));
    if (storeIdentity(store) && String(platformSku ?? "").normalize("NFKC").trim()) {
      storeSkus.add(storeSkuKey(store, platformSku));
    }
  }
  return { skcCount: skcs.size, storeSkuCount: storeSkus.size };
}

// Keep first-seen order for pagination. Sorting variants and adding exact
// amounts can wait until the page containing this group is visible.
export function indexProfitRowsBySkc(rows = []) {
  const groups = new Map();

  rows.forEach((row) => {
    const key = row.groupKey ?? [row.store, row.groupSkc, row.supplierNumber].join("\u001f");
    if (!groups.has(key)) {
      groups.set(key, {
        id: key,
        groupKey: key,
        store: row.store,
        platformSkc: row.platformSkc,
        groupSkc: row.groupSkc,
        supplierNumber: row.supplierNumber,
        variants: [],
      });
    }
    groups.get(key).variants.push(row);
  });

  return [...groups.values()];
}

export function groupProfitRowsBySkc(rows = [], cache) {
  return summarizeProfitGroups(indexProfitRowsBySkc(rows), cache);
}

// An optional view-owned cache only reuses groups of the same immutable row
// objects. Replacing a snapshot or changing group membership recomputes it.
export function summarizeProfitGroups(groups, cache) {
  return groups.map((group) => {
    const cached = cache?.get(group.variants[0]);
    if (cached && cached.key === group.groupKey && cached.rows.length === group.variants.length
      && cached.rows.every((row, index) => row === group.variants[index])) return cached.result;
    const variants = group.variants.toSorted((left, right) => (
      String(left.attribute ?? "").localeCompare(String(right.attribute ?? ""), "zh-CN")
      || String(left.platformSku ?? "").localeCompare(String(right.platformSku ?? ""), "zh-CN")
    ));
    const allFinalizable = variants.every((row) => row.finalizable);

    const summary = summarizeProfitRows(variants);
    const result = {
      ...group,
      variants,
      skuCount: countProfitIdentities(variants).storeSkuCount,
      qty: summary.totalUnits,
      revenue: summary.revenue,
      purchaseCost: allFinalizable ? summary.purchaseCosts : null,
      warehouseCost: summary.warehouseFees,
      penalty: summary.penalties,
      profit: allFinalizable ? summary.matchedProfit : null,
      finalizable: allFinalizable,
      missingCount: variants.filter((row) => !row.finalizable).length,
      quantityExact: summary.exactTotals.quantity,
      revenueExact: summary.exactTotals.revenue,
      purchaseCostFraction: allFinalizable ? summary.purchaseCostFraction : null,
      profitFraction: allFinalizable ? summary.profitFraction : null,
      purchaseCostExact: allFinalizable ? summary.exactTotals.purchaseCost : null,
      warehouseCostExact: summary.exactTotals.warehouseCost,
      profitExact: allFinalizable ? summary.exactTotals.profit : null,
    };
    cache?.set(group.variants[0], { key: group.groupKey, rows: group.variants, result });
    return result;
  });
}
