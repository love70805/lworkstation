import { describe, expect, it } from "vitest";
import { catalogAttributeKey, catalogVariantLabels } from "./catalogAttributes";
import { buildReferenceIdentityIndex, projectReferenceIdentity } from "./selectionReferenceIdentity";
import { createLedgerCatalogDraftBuilder } from "./ledgerCatalogDraft";

describe("catalog attribute comparison", () => {
  it.each([['(1% of people choose) 1pc 小挂钩-A', 'A-(1% of people choose) 1pc 小挂钩'], ['1个白色沙滩帐篷-A1', 'A1-1个白色沙滩帐篷']])('accepts description/code order without changing either source: %s', (ledger, erp) => {
    const index = buildReferenceIdentityIndex({ ledgerIdentityRows: [{ platformSku: 'SKU-A', platformSkc: 'SKC-A', attribute: ledger }], erpCatalogRows: [{ platformSku: 'SKU-A', platformSkc: 'SKC-A', attribute: erp }] });
    const projected = projectReferenceIdentity({ attribute: ledger }, index.get('SKU-A'));
    expect(projected).toMatchObject({ attribute: ledger, attributeConflict: false, attributeOrderEquivalent: true });
    expect(projected.attributeEvidence.map(item => item.value).sort()).toEqual([ledger, erp].sort());
    const builder = createLedgerCatalogDraftBuilder();
    builder.addRows([{ platformSku: 'SKU-A', platformSkc: 'SKC-A', store: '店铺', attribute: ledger }, { platformSku: 'SKU-A', platformSkc: 'SKC-A', store: '店铺', attribute: erp }], 'BATCH');
    expect(builder.finish().issues).toEqual([]);
  });
  it.each([
    ['A-(1% of people choose) 1pc 小挂钩', 'B-(1% of people choose) 1pc 小挂钩'],
    ['A-(1% of people choose) 1pc 小挂钩', '(1% of people choose) 2pc 小挂钩-A'],
    ['A-(1% of people choose) 1pc 小挂钩', '(5% of people choose) 1pc 小挂钩-A'],
    ['A-红色小挂钩', '蓝色小挂钩-A'], ['10-20厘米', '20厘米-10'], ['A-B-小挂钩', '小挂钩-B-A'],
  ])('retains content or ambiguous differences: %s / %s', (left, right) => {
    expect(catalogAttributeKey(left)).not.toBe(catalogAttributeKey(right));
  });
  it.each(["粉色", "蓝色", "均码", "黑色", "白色"])("accepts order-only %s / B differences and preserves both raw sources", color => {
    const ledger = `${color}-B`, erp = `B-${color}`;
    const index = buildReferenceIdentityIndex({
      ledgerIdentityRows: [{ platformSku: "SKU-A", platformSkc: "SKC-A", attribute: ledger, ledgerId: "L", period: "2026-09" }],
      erpCatalogRows: [{ platformSku: "SKU-A", platformSkc: "SKC-A", attribute: erp, warehouseSku: "W" }],
    });
    const row = projectReferenceIdentity({ attribute: ledger }, index.get("SKU-A"));
    expect(row).toMatchObject({ attribute: ledger, attributeConflict: false, attributeOrderEquivalent: true, platformSkcConflict: false });
    expect(row.attributeEvidence.map(item => item.value).sort()).toEqual([ledger, erp].sort());
    expect(row.attributeEvidence.flatMap(item => item.sources.map(source => source.kind)).sort()).toEqual(["erp", "ledger"]);
  });
  it.each([
    ["米色--A","A-米色-"], ["紫色-1PC-默认", "1PC-紫色"], ["橙色小杯-2件-默认","橙色小杯-2件"],
    ["红色-均码-10pcs-B","B-红色-均码-10pcs"],
  ])("accepts only harmless empty slots, default packs or known axes in %s", (a,b) => {
    expect(catalogAttributeKey(a)).toBe(catalogAttributeKey(b));
  });
  it.each([
    ["2--5","2-5"], ["粉色--S","粉色-S"], ["白色--A","白色-B"], ["白色-1PC-默认","白色-2PC"],
    ["红色-均码-10pcs-B","A-红色-均码-10pcs"], ["白色-1PC-默认","白色-1PC-均码"],
    ["颜色:白色;款式:默认;规格:1件","颜色:白色;规格:1件"], ["白色-1PC-默认款","白色-1PC"],
  ])("preserves distinct sizes, labels, ranges and styles in %s", (a,b) => {
    expect(catalogAttributeKey(a)).not.toBe(catalogAttributeKey(b));
  });
  it("accepts explicit dimensions while preserving values and rejecting duplicate dimensions", () => {
    expect(catalogAttributeKey("粉色-M")).toBe(catalogAttributeKey("M-粉色"));
    expect(catalogAttributeKey("Black-XL")).toBe(catalogAttributeKey("XL-Black"));
    expect(catalogAttributeKey("颜色:粉色;规格:B")).toBe(catalogAttributeKey("规格:B;颜色:粉色"));
    expect(catalogAttributeKey("颜色:粉色;颜色:蓝色")).not.toBe(catalogAttributeKey("颜色:蓝色;颜色:粉色"));
  });
  it.each([["粉色-B", "蓝色-B"], ["1-3", "3-1"], ["10-20cm", "20cm-10"], ["红色-蓝色", "蓝色-红色"], ["M-L", "L-M"], ["B-B-粉色", "粉色-B-B"]])("keeps real or ambiguous differences: %s / %s", (left, right) => {
    expect(catalogAttributeKey(left)).not.toBe(catalogAttributeKey(right));
  });
  it.each([
    ["杏色-多色", "多色-杏色"], ["多色-红色", "红色-多色"],
    ["多色-粉色-A", "A-多色-粉色"], ["蓝色折叠盒-多色-A", "A-蓝色折叠盒-多色"],
    ["多色-桌面固定夹-A", "A-多色-桌面固定夹"],
    ["款式：A；颜色：多色；尺寸：蓝色折叠盒", "颜色:多色|尺寸:蓝色折叠盒|款式:A"],
  ])("retains the two originals and resolves reordered options %s", (ledger, erp) => {
    const row = { platformSku: "SKU", platformSkc: "SKC", store: "店铺", attribute: ledger };
    const other = { ...row, attribute: erp };
    const index = buildReferenceIdentityIndex({ ledgerIdentityRows: [row], erpCatalogRows: [other] });
    const identity = projectReferenceIdentity({}, index.get("SKU"));
    expect(identity).toMatchObject({ attribute: erp, attributeConflict: false, attributeOrderEquivalent: true });
    expect(identity.attributeEvidence).toHaveLength(2);
    const builder = createLedgerCatalogDraftBuilder();
    builder.addRows([row], "A");
    builder.addRows([other], "B");
    expect(builder.finish()).toMatchObject({ issues: [], candidates: [{ attribute: ledger.normalize('NFKC') }] });
  });
  it.each([
    ["多色-粉色-A", "多色-杏色-A"], ["多色-红色-A", "多色-红色-B"],
    ["多色-红色-1PC", "多色-红色-2PC"], ["多色-红色-M", "多色-红色-L"],
    ["多色-黑色-白色", "多色-白色-黑色"], ["多色-10-20", "20-10-多色"],
    ["多色-A-B", "多色-B-A"], ["颜色:多色;款式:A;尺寸:蓝色", "颜色:蓝色;款式:A;尺寸:多色"],
  ])("keeps genuinely different or ambiguous attributes %s / %s", (a, b) => {
    expect(catalogAttributeKey(a)).not.toBe(catalogAttributeKey(b));
  });
  it("never suppresses a SKC identity conflict even if attributes are equivalent", () => {
    const index = buildReferenceIdentityIndex({ ledgerIdentityRows: [{ platformSku: "A", platformSkc: "S1", attribute: "粉色-B" }], erpCatalogRows: [{ platformSku: "A", platformSkc: "S2", attribute: "B-粉色" }] });
    expect(projectReferenceIdentity({}, index.get("A"))).toMatchObject({ platformSkcConflict: true, attributeConflict: false });
  });
  it("does not flag the same SKU in a streamed import solely for attribute order", () => {
    const builder = createLedgerCatalogDraftBuilder();
    builder.addRows([{ platformSku: "A", platformSkc: "S", store: "店铺", attribute: "粉色-B" }, { platformSku: "A", platformSkc: "S", store: "店铺", attribute: "B-粉色" }], "BATCH");
    expect(builder.finish()).toMatchObject({ issues: [], candidates: [{ attribute: "粉色-B" }] });
  });
});

describe("SKU reading labels", () => {
  it.each([
    [["杏色-多色", "多色-粉色", "紫色-多色"], ["杏色", "粉色", "紫色"]],
    [["款式：A；颜色：多色；尺寸：蓝色折叠收纳盒"], ["蓝色折叠收纳盒"]],
    [["A-多色-蓝色折叠收纳盒"], ["蓝色折叠收纳盒"]],
    [["多色-桌面固定夹-A", "多色-黑色-A", "多色-蓝色-A"], ["桌面固定夹", "黑色", "蓝色"]],
    [["多色-红色-A", "B-多色-蓝色"], ["A-红色", "B-蓝色"]],
    [["多色-红色-A", "红色"], ["A-红色", "红色"]],
    [["多色-黑色-1PC", "2PC-黑色-多色"], ["黑色-1PC", "黑色-2PC"]],
    [["多色-黑色-M", "L-黑色-多色"], ["黑色-M", "黑色-L"]],
    [["多色-红色-A", "红色", "A-红色"], ["多色-红色-A", "红色", "A-红色"]],
    [["黑色-多色-双座", "黑色-多色-单座"], ["黑色-双座", "黑色-单座"]],
    [["多色", "均码", "A", "", "10-20cm", "蓝色-红色"], ["多色", "均码", "A", "", "10-20cm", "蓝色-红色"]],
  ])("derives unambiguous labels from the whole family regardless of row order (%j)", (values, expected) => {
    const variants = values.map((attribute, i) => ({ platformSku: "S" + i, attribute }));
    const saved = structuredClone(variants);
    expect(catalogVariantLabels(variants)).toEqual(expected);
    expect(catalogVariantLabels([...variants].reverse()).reverse()).toEqual(expected);
    expect(variants).toEqual(saved);
  });
  it("preserves a manual edit, blank SKU and unresolved sources", () => {
    const variants = [
      { attribute: "多色-红色", platformSku: "s1" },
      { attribute: "多色-蓝色", platformSku: "s2", attributeConflict: true },
      { attribute: "多色-灰色", platformSku: "s3", platformSkcConflict: true },
      { attribute: "多色-杏色", manualAttribute: true }, { attribute: "", platformSku: " " },
    ];
    expect(catalogVariantLabels(variants, { S1: { attribute: true } })).toEqual(variants.map(v => v.attribute));
  });
});
