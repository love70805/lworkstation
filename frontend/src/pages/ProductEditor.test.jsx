// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ProductEditor from "./ProductEditor";
import { AccountingCosts, SkuUnitProfit } from "./ProductSkuAccounting";
import ProductLibrary from "./ProductLibrary";
import { ToastProvider } from "../components/UI";
import { db, saveProductCatalogRecord, createManualCaptureRecord, updateCaptureDraft, setActiveMemberContext } from "../data/database";
import { saveManualCostOverride } from "../data/repositories/profitRepository";
import { erpProductCatalogFixture } from "../testFixtures/erpProductCatalog";
import * as catalogPresentation from "../domain/erpCatalogPresentation";
import { createContinuousCatalogQueue, continuousCatalogPath } from "../domain/continuousCatalogQueue";

const delayedWrite = vi.hoisted(() => ({ wait: null, input: null }));
const editorSnapshotOverride = vi.hoisted(() => ({ value: null, error: null, pending: null }));
const catalogRequests = vi.hoisted(() => ({ input: null, registered: false }));
vi.mock("../data/repositories/erpCatalogRepository", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, requestErpProductCatalog: async input => { catalogRequests.input = input; return { request: { id: "SYNTHETIC-CATALOG-REQUEST" }, registered: catalogRequests.registered, status: "waiting" }; } };
});
vi.mock("../components/AppShell", () => ({ default: ({ children }) => <main>{children}</main> }));
vi.mock("../data/database", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getProductEditorSnapshot: async input => {
    if (editorSnapshotOverride.error) throw editorSnapshotOverride.error;
    const result = editorSnapshotOverride.value ?? await actual.getProductEditorSnapshot(input);
    if (editorSnapshotOverride.pending) await editorSnapshotOverride.pending;
    return result;
  }, saveProductCatalogRecord: async (input) => { delayedWrite.input = input; if (delayedWrite.wait) await delayedWrite.wait; return actual.saveProductCatalogRecord(input); } };
});

let container, root, router;
const draft = { name: "商品 A", platformSkc: "SKC-A", salesStatus: "pending_review", store: "", sourceUrl: "https://detail.1688.com/offer/1.html", variants: [{ platformSku: "SKU-A", attribute: "红色", salePrice: 30, purchaseUnitPrice: 10, purchasePackCount: 1, unitsPerPack: 1 }] };
const waitFor = async (predicate) => {
  for (let index = 0; index < 100; index += 1) {
    let result;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); result = await predicate(); });
    if (result) return;
  }
  throw new Error(`Timed out: ${container.textContent}`);
};
const input = (label) => container.querySelector(`[aria-label="${label}"]`);
const button = (name) => [...container.querySelectorAll("button")].find((element) => element.textContent === name);
const change = (element, value) => act(async () => {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const click = (name) => act(async () => button(name).click());
const mount = async (url, { library = false, initialEntries, initialIndex, readError = false, storedPreview = false, edit = true } = {}) => {
  router = createMemoryRouter([
    { path: "/products/edit", element: <ProductEditor /> },
    { path: "/products", element: library ? <ProductLibrary /> : <p>商品列表</p> },
  ], { initialEntries: initialEntries ?? ["/products", url], initialIndex });
  await act(async () => root.render(<ToastProvider><RouterProvider router={router} /></ToastProvider>));
  if (url.startsWith('/products/edit?product=') && !readError && edit) {
    await waitFor(() => button("编辑资料"));
    await click("编辑资料");
  }
  if (storedPreview) return waitFor(() => input("商品名称") && container.textContent.includes("可先修改基本信息"));
  await waitFor(() => readError ? container.textContent.includes("商品资料读取失败") : library && !url.includes("/edit") ? input(url.includes("reference") ? "搜索预存资料" : "搜索待确认采集") : input("商品名称") && !container.textContent.includes("可先修改基本信息"));
};

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  delayedWrite.wait = null; delayedWrite.input = null; catalogRequests.input = null; catalogRequests.registered = false; editorSnapshotOverride.value = null; editorSnapshotOverride.error = null; editorSnapshotOverride.pending = null;
  await db.delete(); await db.open();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  delayedWrite.wait = null;
  await act(async () => root.unmount()); router?.dispose(); container.remove();
  db.close(); await db.delete(); delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

describe("product editing workflow", () => {
  it("updates the title without rebuilding ERP evidence and refreshes links on supplier edits", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { ...draft, platformSkc: "SKC-CATALOG", variants: [{ platformSku: "SKU-RED", attribute: "红色" }] } });
    await db.erpCostRows.add(erpProductCatalogFixture());
    const links = vi.spyOn(catalogPresentation, "erpSupplierLinks");
    const purchases = vi.spyOn(catalogPresentation, "groupErpCatalogPurchases");
    try {
      await mount(`/products/edit?product=${product.id}`);
      expect(links).toHaveBeenCalled();
      expect(purchases).toHaveBeenCalled();
      links.mockClear();
      purchases.mockClear();
      for (const name of ["shou", "收纳", "收纳架"]) {
        await change(input("商品名称"), name);
        expect(container.querySelector("h1").textContent).toBe(name);
      }
      expect(links).not.toHaveBeenCalled();
      expect(purchases).not.toHaveBeenCalled();
      expect((await db.products.get(product.id)).name).toBe(draft.name);
      const url = "https://detail.1688.com/offer/900000000019.html";
      await change(input("1688 来源链接"), url);
      expect(links).toHaveBeenCalled();
      expect([...container.querySelectorAll(".supplier-source-links a")].map(a => a.href)).toContain(url);
    } finally {
      links.mockRestore();
      purchases.mockRestore();
    }
  });

  it("retains multiple suppliers and links across save/reopen without choosing a unique source", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { name: "来源核对商品", platformSkc: "SKC-CATALOG", supplierName: "供应商甲", variants: [{ platformSku: "SKU-RED", attribute: "红色 · 大号" }] } });
    const fixture = erpProductCatalogFixture();
    fixture.purchaseRecords = [
      { recordId: "DETAIL-A", purchaseOrderNo: "ORDER-A", warehouseSku: fixture.warehouseSku, supplierName: "供应商甲", supplier1688Url: "https://detail.1688.com/offer/900000000003.html", purchaseCatalog: { supplierId: "SUP-1", purchaseOrderDetailId: "DETAIL-A", purchaseSpecificationAndModel1688: "颜色:红色", purchaseProportion1688: "1-1" } },
      { recordId: "DETAIL-B", purchaseOrderNo: "ORDER-B", warehouseSku: fixture.warehouseSku, supplierName: "供应商甲", supplier1688Url: "https://shop-a.1688.com/", purchaseCatalog: { supplierId: "SUP-1", purchaseOrderDetailId: "DETAIL-B", purchaseSpecificationAndModel1688: "颜色:红色", purchaseProportion1688: "1-1" } },
      { recordId: "DETAIL-C", purchaseOrderNo: "ORDER-C", warehouseSku: fixture.warehouseSku, supplierName: "供应商乙", supplier1688Url: "https://shop-b.1688.com/", purchaseCatalog: { supplierId: "SUP-2", purchaseOrderDetailId: "DETAIL-C", barcodeSkuid: "SKU-BLUE", purchaseSpecificationAndModel1688: "颜色:蓝色", purchaseProportion1688: "1-1" } },
    ];
    await db.erpCostRows.bulkAdd([fixture, { ...fixture, publishedAt: "2026-10-01T00:00:00Z" }]);
    const quotes = await db.supplierOffers.toArray();
    await mount(`/products/edit?product=${product.id}`);
    expect(container.querySelectorAll(".catalog-source-card")).toHaveLength(2);
    expect(container.querySelectorAll(".catalog-purchase-group")).toHaveLength(2);
    expect(container.querySelectorAll(".catalog-purchase-records > li")).toHaveLength(3);
    expect(container.querySelectorAll('.supplier-card')).toHaveLength(2);
    expect(container.querySelectorAll('.supplier-source-links a')).toHaveLength(3);
    expect(container.querySelector('button[aria-label^="采用供应商"]')).toBeNull();
    expect(container.textContent).not.toContain('，请选择');
    const originalUrl = input('1688 来源链接').value;
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).attributes.supplierProfiles.length === 2);
    await act(async () => router.navigate("/products"));
    await act(async () => router.navigate(`/products/edit?product=${product.id}`));
    await waitFor(() => input("1688 来源链接")?.value === originalUrl);
    expect(container.querySelectorAll('.supplier-source-links a')).toHaveLength(3);
    const profiles = (await db.products.get(product.id)).attributes.supplierProfiles;
    expect(profiles[0].sourceLinks).toHaveLength(2);
    expect(profiles[1].stableSupplierId).toBe('SUP-2');
    expect(profiles[1].variants.map(item => item.platformSku)).toEqual(['SKU-BLUE']);
    expect(new Set(profiles[0].sourceRecords.map(item => item.recordId))).toEqual(new Set(['DETAIL-A', 'DETAIL-B']));
    expect(new Set(profiles[1].sourceRecords.map(item => item.recordId))).toEqual(new Set(['DETAIL-C']));
    expect(await db.supplierOffers.toArray()).toEqual(quotes);
    expect(await db.profitLines.count()).toBe(0);
    expect(container.textContent).not.toContain("多个 ERP 链接来源");
  });
  it('does not request attribute confirmation when a description and code only change order', async () => {
    const { product } = await saveProductCatalogRecord({ draft: { name: '顺序测试商品', platformSkc: 'SKC-CATALOG', variants: [{ platformSku: 'SKU-RED', attribute: '1pc 小挂钩-A' }] } });
    const fixture = erpProductCatalogFixture();
    fixture.attribute = 'A-1pc 小挂钩'; fixture.catalogMappings[0].attribute = fixture.attribute;
    await db.erpCostRows.add(fixture);
    await mount(`/products/edit?product=${product.id}`);
    expect(container.querySelector('.attribute-source-choice')).toBeNull();
    await click('保存修改');
    await waitFor(() => delayedWrite.input?.draft.variants.some(item => item.platformSku === 'SKU-RED' && item.attribute === '1pc 小挂钩-A'));
  });
  it('retains late links and suppliers while a manual title is unsaved', async () => {
    const { product } = await saveProductCatalogRecord({ draft: { name: '原始商品', platformSkc: 'SKC-CATALOG', variants: [{ platformSku: 'SKU-RED' }] } });
    const fixture = erpProductCatalogFixture();
    const record = { recordId: 'LINK-A', warehouseSku: fixture.warehouseSku, supplierName: '甲', supplier1688Url: 'https://detail.1688.com/offer/900000000003.html', purchaseCatalog: { supplierId: 'SUP-A' } };
    fixture.purchaseRecords = [record];
    const id = await db.erpCostRows.add(fixture);
    await mount(`/products/edit?product=${product.id}`);
    await change(input('商品名称'), '未保存人工标题');
    await act(async () => db.erpCostRows.update(id, { purchaseRecords: [record, { ...record, recordId: 'LINK-A2', supplier1688Url: 'https://shop-a.1688.com/' }, { ...record, recordId: 'LINK-B', supplierName: '乙', supplier1688Url: 'https://shop-b.1688.com/', purchaseCatalog: { supplierId: 'SUP-B' } }] }));
    await waitFor(() => container.querySelectorAll('.supplier-source-links a').length === 3);
    expect(input('商品名称').value).toBe('未保存人工标题');
    await click('保存修改');
    await waitFor(async () => (await db.products.get(product.id)).attributes.supplierProfiles.length === 2);
    const profiles = (await db.products.get(product.id)).attributes.supplierProfiles;
    expect(profiles[0].sourceLinks).toHaveLength(2);
    expect(profiles[1].sourceLinks).toHaveLength(1);
    expect(await db.supplierOffers.count()).toBe(0);
  });
  it('keeps early name, tag and variant edits through receipt hydration and a real save', async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    let finish;
    editorSnapshotOverride.pending = new Promise(resolve => { finish = resolve; });
    try {
      await mount(`/products/edit?product=${product.id}`, { storedPreview: true });
      expect(input('商品名称').value).toBe(draft.name);
      expect(input('第 1 个规格名称').value).toBe('红色');
      expect(input('平台 SKC').disabled).toBe(true);
      await change(input('商品名称'), '先输入的名称');
      await change(input('商品标签'), '手工标签');
      await change(input('第 1 个规格名称'), '深红');
      input('商品名称').focus();
      expect(button('保存修改').disabled).toBe(false);
      await click('保存修改');
      expect(button('等待核对后保存').disabled).toBe(true);
      expect((await db.products.get(product.id)).name).toBe(draft.name);
    } finally { finish(); }
    await waitFor(async () => (await db.products.get(product.id)).name === '先输入的名称');
    expect(document.activeElement).toBe(input('商品名称'));
    expect(input('第 1 个规格名称').value).toBe('深红');
    expect((await db.products.get(product.id)).tags).toEqual(['手工标签']);
    expect((await db.platformSkus.where('productId').equals(product.id).first()).attribute).toBe('深红');
  });

  it("opens saved products in view mode, aligns edit actions, and discards only the current form edits", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    await mount('/products/edit?product='+product.id,{edit:false});
    expect(input("商品名称").closest("fieldset").disabled).toBe(true);
    expect(container.querySelector(".catalog-row-actions")).toBeNull();
    await click("编辑资料");
    await waitFor(() => container.querySelector(".catalog-row-actions .catalog-cost-edit"));
    expect(input("商品名称").closest("fieldset").disabled).toBe(false);
    expect(container.querySelector(".catalog-row-actions .variant-remove")).toBeTruthy();
    await change(input("商品名称"),"未保存的新名称");
    await click("取消编辑");
    await click("继续编辑");
    expect(input("商品名称").value).toBe("未保存的新名称");
    await click("取消编辑");
    await click("放弃修改");
    expect(input("商品名称").value).toBe(draft.name);
    expect(input("商品名称").closest("fieldset").disabled).toBe(true);
    expect((await db.products.get(product.id)).name).toBe(draft.name);
  });

  it("recovers a failed editor read instead of remaining on a loading screen", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    editorSnapshotOverride.error = new Error("隔离读取故障");
    await mount(`/products/edit?product=${product.id}`, { readError: true });
    expect(button("返回列表")).toBeTruthy();
    editorSnapshotOverride.error = null;
    await click("重试读取");
    await waitFor(() => input("商品名称"));
    expect(input("商品名称").value).toBe(draft.name);
    await click("编辑资料");
    await change(input("商品名称"), "重试后修改");
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).name === "重试后修改");
  });

  it("edits several new rows before SKU entry without overwriting the SKU sharing a prefix or its supplier", async () => {
    const { product } = await saveProductCatalogRecord({ draft, status:"draft" });
    await mount(`/products/edit?product=${product.id}`);
    await click("添加供应商");
    await change(input("供应商 2 名称"), "备用供货");
    await click("添加规格");
    await click("添加规格");
    await change(input("第 2 个规格名称"), "蓝色");
    await change(input("第 3 个规格名称"), "白色");
    await change(input("第 3 个平台 SKU"), "　");
    expect(container.querySelector('.prestorage-editor-status').textContent).toContain('平台 SKU');
    await change(input("第 2 个平台 SKU"), "SKU-A");
    expect(button("保存预存资料").disabled).toBe(true);
    await change(input("第 2 个平台 SKU"), "SKU-A2");
    await change(input("第 2 个平台 SKU"), "");
    await change(input("第 2 个平台 SKU"), "SKU-A2");
    expect(input("第 2 个规格名称").value).toBe("蓝色");
    await act(async()=>input("删除第 3 个规格").click());
    expect(button("保存预存资料").disabled).toBe(false);
    await click("保存预存资料");
    await waitFor(async () => await db.platformSkus.count() === 2);
    expect((await db.platformSkus.toArray()).map(sku=>[sku.platformSku, sku.attribute]).sort()).toEqual([["SKU-A","红色"], ["SKU-A2","蓝色"]]);
    const saved = delayedWrite.input.draft;
    expect(saved.suppliers).toHaveLength(2);
    for (const supplier of saved.suppliers) expect(supplier.variants.map(variant=>variant.platformSku)).toEqual(["SKU-A","SKU-A2"]);
    expect(saved.fieldEdits?.variants?.["蓝色"]).toBeUndefined();
  });

  it("matches new rows in a sparse supplier even while a duplicate SKU is being edited or removed", async () => {
    const { product } = await saveProductCatalogRecord({ draft, status:"draft" });
    const variants = [...draft.variants, {platformSku:'SKU-B', attribute:'蓝色'}];
    const suppliers = [{id:'main', variants}, {id:'other', supplierName:'乙', variants:[{platformSku:'SKU-B', purchaseUnitPrice:11, purchasePackCount:1}]}];
    editorSnapshotOverride.value = {mode:"product", product, draft:{...draft, variants, suppliers}};
    await mount(`/products/edit?product=${product.id}`);
    await click("添加规格");
    await click("添加规格");
    await change(input("第 3 个平台 SKU"), "SKU-B");
    await change(input("第 3 个平台 SKU"), "SKU-B3");
    await change(input("第 4 个平台 SKU"), "SKU-B");
    await act(async()=>input("删除第 4 个规格").click());
    expect(input("乙 SKU-B 采购价").value).toBe("11");
    expect(input("乙 SKU-B3 采购价").value).toBe("");
    expect(container.querySelector(".excluded-variants")).toBeNull();
    await click("保存预存资料");
    await waitFor(() => delayedWrite.input?.draft.variants.length === 3);
    expect(delayedWrite.input.draft.suppliers[1].variants.map(item=>item.platformSku)).toEqual(["SKU-B","SKU-B3"]);
  });

  it("explicitly confirms an existing attribute from its source without requiring a text change", async () => {
    const { product } = await saveProductCatalogRecord({ draft, status: "draft" });
    editorSnapshotOverride.value = { mode: "product", product, draft: { ...draft, suppliers: [] }, prefill: { conflicts: [{ platformSku: "SKU-A", field: "attribute", candidates: [{ value: "蓝色", sources: [{ kind: "erp" }] }] }] } };
    await mount(`/products/edit?product=${product.id}`);
    await click("保留当前属性：红色");
    expect(container.textContent).toContain("已确认属性，保存后生效");
    await click("保存预存资料");
    await waitFor(() => delayedWrite.input?.draft.fieldEdits?.variants?.["SKU-A"]?.attribute === true);
    expect(delayedWrite.input.draft.variants[0].attribute).toBe("红色");
  });

  it("retains unsaved input and the leave guard when a live reread fails", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    await mount(`/products/edit?product=${product.id}`);
    await change(input("商品名称"), "读取失败期间的草稿");
    editorSnapshotOverride.error = new Error("后续读取故障");
    await act(async () => { await db.products.update(product.id, { updatedAt: "2026-10-14T02:00:00Z" }); });
    await waitFor(() => container.textContent.includes("商品资料读取失败"));
    await click("返回列表");
    await waitFor(() => container.textContent.includes("商品有未保存修改"));
    expect(button("保存后离开").disabled).toBe(true);
    await click("继续编辑");
    editorSnapshotOverride.error = null;
    await click("重试读取");
    await waitFor(() => input("商品名称"));
    expect(input("商品名称").value).toBe("读取失败期间的草稿");
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).name === "读取失败期间的草稿");
  });

  it("offers newly returned SKUs without overwriting an unsaved manual title", async () => {
    const id = await db.erpCostRows.add(erpProductCatalogFixture());
    await mount("/products/edit?skc=SKC-CATALOG&sku=SKU-RED");
    await change(input("商品名称"), "本次未保存标题");
    const row = await db.erpCostRows.get(id);
    await act(async () => { await db.erpCostRows.update(id, { catalogMappings: [...row.catalogMappings, { ...row.catalogMappings[0], platformSku: "SKU-GREEN", attribute: "绿色" }] }); });
    await waitFor(() => container.querySelectorAll(".variants-table tbody tr").length === 3);
    expect(input("商品名称").value).toBe("本次未保存标题");
    expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(3);
    expect(input("商品名称").value).toBe("本次未保存标题");
    await click("保存预存资料"); await waitFor(async () => await db.platformSkus.count() === 3);
    expect((await db.products.toArray())[0].name).toBe("本次未保存标题");
  });
  it("fills a late image for the same SKU while retaining an unsaved title", async () => {
    const fixture = erpProductCatalogFixture();
    fixture.imageUrl = "";
    fixture.catalogMappings = fixture.catalogMappings.map(mapping => ({ ...mapping, imageUrl: "" }));
    const id = await db.erpCostRows.add(fixture);
    await mount("/products/edit?skc=SKC-CATALOG&sku=SKU-RED");
    await change(input("商品名称"), "手工未保存标题");
    await act(async () => { await db.erpCostRows.update(id, { imageUrl: "https://images.example.invalid/late.png", catalogMappings: fixture.catalogMappings.map(mapping => ({ ...mapping, imageUrl: "https://images.example.invalid/late.png" })) }); });
    await waitFor(() => input("商品图片链接").value === "https://images.example.invalid/late.png");
    expect(input("商品名称").value).toBe("手工未保存标题");
  });
  it("keeps the unified archive entry available for refreshing complete metadata", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { name: "已有商品", platformSkc: "SKC-A", variants: [{ platformSku: "SKU-A" }] } });
    editorSnapshotOverride.value = { mode: "product", product, capture: null, draft: { name: "已有商品", platformSkc: "SKC-A", variants: [{ platformSku: "SKU-A" }], suppliers: [], tags: [] }, prefill: { source: "erp", skuCount: 1, warnings: [], sources: [], purchases: [], referencePeriod: "2026-08", catalogCoverage: Object.fromEntries(["directory", "mappings", "images", "suppliers", "purchaseEvidence"].map(group => [group, { state: "complete" }])) } };
    await mount(`/products/edit?product=${product.id}`);
    expect(button("获取 ERP 商品档案").disabled).toBe(false);
  });

  it("requires a title candidate and explicit identity-branch exclusion, then saves the clear SKU in one step", async () => {
    const conflict = { platformSku: "CONFLICT-SKU", reason: "relationship_conflict" };
    editorSnapshotOverride.value = { mode: "new", product: null, capture: null, draft: { name: "", platformSkc: "SAMPLE-SKC", productStatus: "on_sale", variants: [{ platformSku: "CLEAR-SKU" }], suppliers: [], identityConflicts: [conflict] }, prefill: { source: "erp", skuCount: 1, warnings: [], sources: [], purchases: [], titleCandidates: [{ name: "星云收纳盒", rawNames: ["1个蓝色星云收纳盒-FFV sh901"] }, { name: "备用挂绳扣", rawNames: ["备用挂绳扣"] }], needsTitleChoice: true, identityConflicts: [conflict] } };
    await mount("/products/edit?skc=SAMPLE-SKC");
    expect(input("商品名称").value).toBe(""); expect(button("保存预存资料").disabled).toBe(true);
    await click("星云收纳盒"); expect(input("商品名称").value).toBe("星云收纳盒");
    expect(button("保存预存资料").disabled).toBe(true);
    await click("排除此冲突分支"); expect(button("保存预存资料").disabled).toBe(false);
    await click("保存预存资料"); await waitFor(async () => await db.products.count() === 1);
    expect((await db.platformSkus.toArray()).map(row => row.platformSku)).toEqual(["CLEAR-SKU"]);
    expect(delayedWrite.input.draft.excludedIdentitySkus).toEqual(["CONFLICT-SKU"]);
    expect(delayedWrite.input.draft.fieldEdits.name).toBe(true);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("routes saved product metadata collection to the unified background archive entry", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { name: "无销售档案", platformSkc: "UNSOLD-SKC", variants: [{ platformSku: "UNSOLD-SKU" }] } });
    await mount(`/products/edit?product=${product.id}`);
    expect(input("资料采购截止月份")).toBeNull();
    await click("获取 ERP 商品档案");
    await waitFor(() => router.state.location.pathname === '/products');
    expect(router.state.location.search).toBe('?collection=1');
    expect(catalogRequests.input).toBeNull();
    expect(await db.salesRows.count()).toBe(0);
  });

  it("shows a short option while keeping the full attribute on an unrelated save", async () => {
    const raw = "多色-桌面固定夹-A";
    const { product } = await saveProductCatalogRecord({ draft: { ...draft, variants: [{ ...draft.variants[0], attribute: raw }] } });
    await mount("/products/edit?product=" + product.id);
    expect(input("第 1 个规格名称").value).toBe("桌面固定夹");
    expect(container.querySelector(".original-attribute")?.textContent).toContain(raw);
    await change(input("商品名称"), "新名称");
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).name === "新名称");
    expect(delayedWrite.input.draft.variants[0].attribute).toBe(raw);
    expect(delayedWrite.input.draft.fieldEdits.variants?.["SKU-A"]?.attribute).toBeFalsy();
  });

  it("keeps a manually entered option when the SKU is filled in last, without marking partial keys", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { ...draft, variants: [draft.variants[0]] } });
    await mount("/products/edit?product=" + product.id);
    await click("添加规格");
    await change(input("第 2 个规格名称"), "多色-粉色");
    await change(input("第 2 个平台 SKU"), "NEW");
    await change(input("第 2 个平台 SKU"), "NEW-01");
    expect(input("第 2 个规格名称").value).toBe("多色-粉色");
    await click("保存修改");
    await waitFor(async () => (await db.platformSkus.count()) === 2);
    const edits = (await db.products.get(product.id)).attributes.fieldEdits.variants;
    expect(edits["NEW-01"]?.attribute).toBe(true);
    expect(edits.NEW).toBeUndefined();
  });

  it("offers a specific option only on request when ERP did not supply a name", async () => {
    editorSnapshotOverride.value = { mode: "new", draft: {
      ...draft, name: "", variants: [{ platformSku: "SKU-A", attribute: "A-多色-蓝色折叠收纳盒" }],
    }, prefill: { source: "erp", skuCount: 1, warnings: [], sources: [], purchases: [] } };
    await mount("/products/edit?sku=SKU-A");
    expect(input("商品名称").value).toBe("");
    await click("用规格作名称「蓝色折叠收纳盒」");
    expect(input("商品名称").value).toBe("蓝色折叠收纳盒");
    expect(delayedWrite.input).toBeNull();
  });

  it("keeps manual options intact and offers a choice for an older automatic name", async () => {
    editorSnapshotOverride.value = { mode: "new", draft: { ...draft, name: "旧名称" }, prefill: {
      source: "erp", skuCount: 1, warnings: [], sources: [], purchases: [], needsTitleChoice: true,
      titleCandidates: [{ name: "配件" }, { name: "商品主体", rawNames: ["2个黑色商品主体"], platformSkus: ["SKU-A"] }],
    } };
    await mount("/products/edit?sku=SKU-A");
    expect(container.querySelector(".catalog-title-evidence")?.textContent).toContain("2个黑色商品主体");
    expect(container.querySelector(".catalog-title-evidence")?.textContent).toContain("SKU-A");
    await click("商品主体");
    expect(input("商品名称").value).toBe("商品主体");
    await change(input("第 1 个规格名称"), "多色-粉色");
    expect(input("第 1 个规格名称").value).toBe("多色-粉色");
  });

  it("preserves hidden historical fees and quotations during a metadata-only edit", async () => {
    const { product } = await saveProductCatalogRecord({ draft: { ...draft, imageUrl: "https://images.example.invalid/old.png", shippingAmount: 8, handlingFee: 2, packageWeight: 0.8, englishTitle: "Legacy", supplierCode: "OLD", sourceProductId: "123" } });
    const offers = await db.supplierOffers.toArray();
    await mount(`/products/edit?product=${product.id}`);
    for (const label of ["英文标题", "供应商编号", "1688 商品 ID", "整单运费（CNY）", "单份操作费（CNY）", "包装重量（kg）", "发布平台"]) expect(input(label)).toBeNull();
    expect(container.querySelector(".validation-panel")).toBeNull();
    expect(container.textContent).not.toContain("采购总份数");
    await change(input("商品名称"), "人工标题"); await change(input("商品图片链接"), "");
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).name === "人工标题");
    expect(await db.supplierOffers.toArray()).toEqual(offers);
    expect(delayedWrite.input.draft.fieldEdits).toMatchObject({ name: true, imageUrl: true });
    expect(delayedWrite.input.draft.quoteEditIntent?.supplierIds ?? []).toEqual([]);
    expect(delayedWrite.input.draft).toMatchObject({ shippingAmount: 8, handlingFee: 2, packageWeight: 0.8, englishTitle: "Legacy" });
  });

  it("asks for one status choice on conflicting historical statuses and retains their raw values", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    await db.products.update(product.id, { productStatus: null, salesStatus: "on_sale", publicationStatus: "off_shelf" });
    await mount(`/products/edit?product=${product.id}`);
    expect(input("商品状态").value).toBe("");
    expect(button("保存修改").disabled).toBe(true);
    expect((await db.products.get(product.id)).publicationStatus).toBe("off_shelf");
    await change(input("商品状态"), "off_sale");
    expect(button("保存修改").disabled).toBe(false);
    await click("保存修改");
    await waitFor(() => delayedWrite.input?.draft.productStatus === "off_sale");
    expect(delayedWrite.input.draft.statusEdited).toBe(true);
  });

  it("edits a sparse secondary supplier quote by SKU rather than array position", async () => {
    const { product } = await saveProductCatalogRecord({ draft: {
      name: "两仓库商品", platformSkc: "SKC-SPARSE", variants: [{ platformSku: "SKU-A", attribute: "A" }, { platformSku: "SKU-B", attribute: "B" }],
      suppliers: [
        { id: "SUP-A", supplierName: "甲", sourceUrl: "https://shop-a.1688.com/", catalogSource: "erp", variants: [{ platformSku: "SKU-A", purchaseUnitPrice: "", purchasePackCount: 0 }] },
        { id: "SUP-B", supplierName: "乙", sourceUrl: "https://shop-b.1688.com/", catalogSource: "erp", variants: [{ platformSku: "SKU-B", purchaseUnitPrice: "", purchasePackCount: 0 }] },
      ],
    } });
    await mount(`/products/edit?product=${product.id}`);
    await change(input("乙 SKU-B 采购价"), "7");
    await change(input("乙 SKU-B 采购份数"), "2");
    expect(input("乙 SKU-A 采购价").value).toBe("");
    await click("保存修改");
    await waitFor(async () => await db.supplierOffers.count() === 1);
    expect((await db.supplierOffers.toArray())[0]).toMatchObject({ platformSku: "SKU-B", supplierName: "乙", purchaseUnitPrice: 7, landedUnitCost: 7 });
    await act(async () => { await router.navigate("/products"); });
    await act(async () => { await router.navigate(`/products/edit?product=${product.id}`); });
    await waitFor(() => button("编辑资料"));
    await click("编辑资料");
    await waitFor(() => input("乙 SKU-B 采购价")?.value === "7" && !input("乙 SKU-B 采购价").matches(':disabled') && input("第 2 个采购价"));
    expect(input("第 2 个采购价").value).toBe("");
    const offersBefore = await db.supplierOffers.toArray();
    const savedAt = (await db.products.get(product.id)).updatedAt;
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).updatedAt !== savedAt);
    expect(await db.supplierOffers.toArray()).toEqual(offersBefore);
  });

  it("clicks establish catalog from ERP references and saves the full multi-SKU draft", async () => {
    await db.erpCostRows.add(erpProductCatalogFixture());
    router = createMemoryRouter([{ path: "/products", element: <ProductLibrary /> }, { path: "/products/edit", element: <ProductEditor /> }], { initialEntries: ["/products?view=reference"] });
    await act(async () => root.render(<ToastProvider><RouterProvider router={router} /></ToastProvider>));
    await waitFor(() => button("补充资料"));
    await click("补充资料");
    await waitFor(() => input("商品名称"));
    expect(input("商品名称").value).toBe("ERP 多规格收纳盒");
    expect(input("商品图片链接").value).toBe("https://images.example.invalid/red.png");
    expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(2);
    expect(container.textContent).toContain("ERP 档案资料");
    expect(input("第 1 个采购价").value).toBe("");
    expect(input("商品状态").value).toBe("on_sale");
    expect(input("英文标题")).toBeNull(); expect(input("供应商编号")).toBeNull(); expect(input("发布状态")).toBeNull();
    expect(button("确认进入工作台")).toBeUndefined();
    await click("保存预存资料");
    await waitFor(async () => await db.products.count() === 1);
    expect(await db.platformSkus.count()).toBe(2);
    expect(await db.supplierOffers.count()).toBe(0);
    const product = (await db.products.toArray())[0];
    await act(async () => { await router.navigate(`/products/edit?product=${product.id}`); });
    await waitFor(() => button("编辑资料"));
    await click("编辑资料");
    await waitFor(() => button("保存预存资料"));
    expect(product.status).toBe("draft");
    expect(input("商品名称").value).toBe(product.name);
  });

  it("reads the global ledger price and zero manual unit cost using the actual ledger rate", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    const scope={workspaceId:product.workspaceId,ledgerId:'CURRENT'};
    await db.ledgers.put({id:scope.ledgerId,workspaceId:scope.workspaceId,period:'2026-08',status:'ready',warehouseRate:'0.45'});
    await db.importBatches.put({...scope,id:'IMPORT',store:'甲',period:'2026-08',status:'completed',fileHash:'H',validRowCount:1});
    await db.salesRows.add({...scope,batchId:'IMPORT',store:'甲',platformSku:'SKU-A',platformSkc:'SKC-A',quantity:2,quantityExact:'2',unitPriceRaw:'6.5',amount:13,amountExact:'13',rawAddedAt:'2026-08-11 14:00:00',sourceAddedDate:'2026-08-11'});
    await saveManualCostOverride({ledgerId:scope.ledgerId,store:'甲',platformSku:'SKU-A',unitCost:0,reason:'样品免采购费'});
    await mount('/products/edit?product='+product.id);
    const cells=()=>container.querySelectorAll('.catalog-variants-table tbody tr:first-child td');
    await waitFor(()=>cells()[2]?.textContent.includes('人工更正'));
    expect(cells()[2].textContent).toContain('¥0.00');
    expect(cells()[3].querySelector('strong').textContent).toBe('¥6.50');
    expect(cells()[3].querySelector('strong').title).toBe('6.5');
    expect(cells()[3].querySelector('input,button')).toBeNull();
    expect(cells()[4].textContent).toContain('¥6.05');
  });
  it("shows the source ratio, leaves a settlement tie for manual choice and saves only the archive price", async () => {
    const { product } = await saveProductCatalogRecord({ status:"draft",draft:{...draft,store:"甲",prestorage:true,
      variants:[{platformSku:"SKU-A",attribute:"红色"},{platformSku:"SKU-B",attribute:"蓝色"}]} });
    const scope = {workspaceId:product.workspaceId,ledgerId:'BILL',store:'甲',sourceKind:'store_procurement'};
    await db.ledgers.put({id:scope.ledgerId,workspaceId:scope.workspaceId,period:'2026-08',status:'ready',warehouseRate:'0.50'});
    await db.importBatches.put({...scope,id:'BATCH',period:'2026-08',status:'completed',fileHash:'H',validRowCount:3});
    const row = {...scope,batchId:'BATCH',platformSkc:'SKC-A',platformSku:'SKU-A',quantityExact:'2',quantity:2,unitPriceRaw:'',
      rawAddedAt:'2026-08-17 11:00:00',sourceAddedDate:'2026-08-17',amount:11,amountExact:'11'};
    await db.salesRows.bulkAdd([{...row,sourceRow:1},{...row,sourceRow:2,amount:18,amountExact:'18'},{...row,sourceRow:3,platformSku:'SKU-B'}]);
    const original=await db.salesRows.toArray();
    await mount('/products/edit?product='+product.id);
    const pick = value => input('采用结算单价 ¥'+value+' 为档案售价');
    await waitFor(()=>pick('5.50') && pick('9.00'));
    expect(container.textContent).toContain('多价待核');
    expect(container.textContent).toContain('代采货款 ¥18 ÷ 2 件');
    expect(container.textContent).toContain('代采结算价');
    await act(async()=>pick('9.00').click());
    await waitFor(()=>container.textContent.includes('档案价 ¥9.00'));
    await act(async()=>pick('5.50').click());
    await waitFor(()=>container.textContent.includes('档案价 ¥5.50'));
    await click("保存预存资料");
    const stored=()=>db.platformSkus.where('productId').equals(product.id).toArray();
    await waitFor(async()=> (await stored()).some(sku=>sku.salePriceSource?.kind==='manual'));
    const skus=await stored();
    expect(skus.find(sku=>sku.platformSku==='SKU-A')).toMatchObject({ salePrice:5.5,salePriceSource:{kind:'manual'} });
    expect(skus.find(sku=>sku.platformSku==='SKU-B')).toMatchObject({ salePrice:5.5,salePriceSource:{kind:'ledger',basis:'procurement'} });
    expect(await db.salesRows.toArray()).toEqual(original);
  });

  it("shows two decimals and reveals small costs on request", async () => {
    const costs = ['3.5', '0.9347', '0.0000000198'].map((unit, i) => ({ store: String(i), period: '2026-11', unit }));
    await act(async () => root.render(<AccountingCosts costs={costs} reference={{}} />));
    expect([...container.querySelectorAll('strong')].map(el => [el.textContent, el.title])).toEqual([
      ['¥3.50', '3.5'], ['¥0.93', '0.9347'], ['¥0.00', '0.0000000198'],
    ]);
    await act(async () => container.querySelectorAll('.precise-amount')[1].click());
    expect(document.querySelector('.amount-details').textContent).toContain('¥0.0000000198');
  });

  it("separates precision details from the existing product profit link", async () => {
    const costs = ['2.50','2.504'].map((unit,i) => ({ store:String(i), period:'2030-01', ledgerId:'L', unit }));
    const route = createMemoryRouter([{ path:'/', element:<AccountingCosts costs={costs} reference={{}}
      profitLink={cost => '/profit?store='+cost.store} skuLabel="Test" /> }]);
    await act(async () => root.render(<RouterProvider router={route} />));
    const links = container.querySelectorAll('a.catalog-profit-link');
    expect(links[0].textContent).toContain('¥2.50');
    expect(links[1].getAttribute('href')).toBe('/profit?store=1');
    expect(links[1].querySelector('button')).toBeNull();
    await act(async () => container.querySelector('button.precise-amount').click());
    expect(document.querySelector('.amount-details').textContent).toContain('¥2.504');
    expect(route.state.location.pathname).toBe('/');
    route.dispose();
  });

  it("shows an adopted ERP fallback once and never applies it to a different shop or month", async () => {
    const reference = {referenceKind:'adopted_erp', unitCost:'1.07', sourceLabel:'台账已采用 ERP',
      historical:{referenceStore:'627', referencePeriod:'2026-11', referenceLedgerId:'NOV'}};
    const cost = {ledgerId:'NOV', period:'2026-11', store:'627', source:'erp', mode:'weighted', rate:'0.70', unit:'1.07'};
    const price = {ledgerId:'NOV', period:'2026-11', store:'627', status:'ready', value:'1.16'};
    async function show(costs, prices) {
      await act(async () => root.render(<><AccountingCosts costs={costs} reference={reference} />
        <SkuUnitProfit costs={costs} reference={reference} prices={prices} /></>));
    }
    await show([cost], [price]);
    expect(container.querySelectorAll('.catalog-cost-cell strong')).toHaveLength(1);
    expect(container.textContent).toContain('627 店 · 2026-11 · 台账已采用 ERP');
    expect(container.textContent).toContain('¥-0.61');
    await show([{...cost, source:'manual_override', unit:'0.9'}], [price]);
    expect(container.querySelectorAll('.catalog-cost-cell strong')).toHaveLength(2);
    expect(container.textContent).toContain('人工更正');
    expect(container.textContent).toContain('¥-0.44');
    await show([cost], [{...price, ledgerId:'OCT'}]);
    expect(container.textContent).toContain('待同店成本与费率');
    await show([{...cost, store:'628', unit:null}], [{...price, store:'628'}]);
    expect(container.textContent).toContain('待同店成本与费率');
  });
  it("shows current quote and missing sale price, then persists sequential raw tags", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    await mount(`/products/edit?product=${product.id}`);
    expect(button("保存修改")).toBeTruthy(); expect(button("保存草稿")).toBeUndefined();
    await change(input("第 1 个采购价"), "20");
    expect(container.querySelector(".variants-table tbody tr").textContent).toContain("¥20");
    expect(container.querySelector(".variants-table tbody tr").textContent).toContain("1688 参考");
    expect(container.querySelector(".variants-table tbody tr").textContent).not.toContain("定稿历史");
    expect(input("第 1 个售价")).toBeNull();
    await waitFor(() => container.querySelector(".variants-table tbody tr").textContent.includes("暂无台账售价"));
    for (const value of ["A", "A,", "A,B"]) await change(input("商品标签"), value);
    expect(input("商品标签").value).toBe("A,B");
    await click("保存修改");
    await waitFor(async () => (await db.products.get(product.id)).tags.length === 2);
    expect((await db.products.get(product.id)).tags).toEqual(["A", "B"]);
    await click("商品管理");
    expect(router.state.location.pathname).toBe("/products");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("protects back/refresh, preserves failed save, and allows continuing or discarding", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    await mount(`/products/edit?product=${product.id}`);
    await change(input("商品状态"), "on_sale");
    expect(button("保存修改").disabled).toBe(false);
    await change(input("商品名称"), "");
    expect(button("保存修改").disabled).toBe(true);
    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload); expect(beforeUnload.defaultPrevented).toBe(true);
    await act(async () => { await router.navigate(-1); });
    expect(container.querySelector('[role="dialog"]').textContent).toContain("商品有未保存修改");
    await click("保存后离开");
    await waitFor(() => container.textContent.includes("请先处理商品名称、身份或状态选择"));
    expect(router.state.location.pathname).toBe("/products/edit");
    await click("继续编辑"); expect(input("商品状态").value).toBe("on_sale");
    await click("商品管理"); await click("放弃修改");
    expect(router.state.location.pathname).toBe("/products");
    await act(async () => { await router.navigate(-1); });
    await waitFor(() => input("商品状态"));
    expect(input("商品状态").value).toBe("pending_review");
    await act(async () => { await router.navigate(1); });
    expect(router.state.location.pathname).toBe("/products");
  });

  it("saves before leaving and never marks edits made during a write as saved", async () => {
    const { product } = await saveProductCatalogRecord({ draft });
    await mount(`/products/edit?product=${product.id}`);
    await change(input("商品名称"), "已提交名称");
    let release;
    delayedWrite.wait = new Promise((resolve) => { release = resolve; });
    await click("保存修改");
    await change(input("商品名称"), "写入期间的新名称");
    await act(async () => { release(); }); delayedWrite.wait = null;
    await waitFor(async () => (await db.products.get(product.id)).name === "已提交名称");
    expect(input("商品名称").value).toBe("写入期间的新名称");
    expect(container.querySelector(".editor-titlebar").textContent).toContain("未保存修改");
    await click("商品管理"); await click("保存后离开");
    await waitFor(() => router.state.location.pathname === "/products");
    expect((await db.products.get(product.id)).name).toBe("写入期间的新名称");
  });

  it("returns to the same searched and filtered queue after three capture confirmations", async () => {
    for (let index = 1; index <= 3; index += 1) {
      const capture = await createManualCaptureRecord({ name: `队列商品 ${index}`, sourceUrl: draft.sourceUrl });
      await updateCaptureDraft({ captureId: capture.id, draft: { ...draft, name: `队列商品 ${index}`, variants: [{ ...draft.variants[0], platformSku: `QUEUE-${index}` }] } });
    }
    await mount("/products?view=pending", { library: true, initialEntries: ["/products?view=pending"] });
    await change(input("搜索待确认采集"), "队列商品"); await change(input("队列筛选"), "ready");
    for (let index = 1; index <= 3; index += 1) {
      await waitFor(() => container.querySelectorAll(".queue-item").length === 4 - index);
      await act(async () => container.querySelector('[title="编辑采集记录"]').click());
      await waitFor(() => button("确认进入工作台"));
      await click("确认进入工作台"); await click("确认写入");
      await waitFor(() => input("搜索待确认采集"));
      expect(router.state.location.search).toBe("?view=pending");
      expect(input("搜索待确认采集").value).toBe("队列商品"); expect(input("队列筛选").value).toBe("ready");
    }
    expect(await db.products.count()).toBe(3);
  });

  it("blocks forward navigation to another product and loads its own draft after discard", async () => {
    const { product: first } = await saveProductCatalogRecord({ draft });
    const { product: second } = await saveProductCatalogRecord({ draft: { ...draft, name: "商品 B", variants: [] } });
    const firstUrl = `/products/edit?product=${first.id}`;
    await mount(firstUrl, { initialEntries: [firstUrl, `/products/edit?product=${second.id}`], initialIndex: 0 });
    await change(input("商品名称"), "未保存的 A");
    await act(async () => { await router.navigate(1); });
    expect(input("商品名称").value).toBe("未保存的 A");
    await click("放弃修改"); await waitFor(() => input("商品名称")?.value === "商品 B");
    expect((await db.products.get(first.id)).name).toBe("商品 A");
  });

  it("retains a new product identity if more input arrives during its first draft save", async () => {
    await mount("/products/edit");
    await change(input("商品名称"), "新建草稿");
    let release;
    delayedWrite.wait = new Promise((resolve) => { release = resolve; });
    await click("保存草稿"); await change(input("商品标签"), "保存期间输入");
    await act(async () => release()); delayedWrite.wait = null;
    await waitFor(async () => await db.products.count() === 1);
    expect(input("商品标签").value).toBe("保存期间输入");
    expect(container.querySelector(".editor-titlebar").textContent).toContain("未保存修改");
    await click("保存草稿");
    await waitFor(() => router.state.location.search.includes("product="));
    expect(await db.products.count()).toBe(1);
    expect((await db.products.toArray())[0].tags).toEqual(["保存期间输入"]);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});

it("restores an explicitly excluded traffic SKU and keeps an unsaved warehouse mapping when ERP data arrives", async () => {
  const fixture = erpProductCatalogFixture();
  fixture.catalogMappings = fixture.catalogMappings.map(row => row.platformSku === "SKU-BLUE" ? { ...row, attribute: "1% of people choose" } : row);
  const id = await db.erpCostRows.add(fixture);
  await mount("/products/edit?skc=SKC-CATALOG&sku=SKU-RED");
  expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(1);
  expect(container.textContent).toContain("已排除规格（1）");
  await change(input("第 1 个 ERP 仓库 SKU"), "WH17");
  await act(async () => input("恢复规格 SKU-BLUE").click());
  expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(2);
  await act(async () => db.erpCostRows.update(id, { productName: "晚到标题" }));
  await waitFor(() => input("第 1 个 ERP 仓库 SKU").value === "WH17");
  expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(2);
  await click("保存预存资料"); await waitFor(async () => await db.platformSkus.count() === 2);
  const product = (await db.products.toArray())[0];
  expect(product.attributes.variantChoices["SKU-BLUE"].state).toBe("included");
  expect((await db.platformSkus.toArray()).find(row => row.platformSku === "SKU-RED").warehouseSku).toBe("WH17");
});

it("moves a late automatic traffic exclusion out of an edited active list while retaining manual fields for restore", async () => {
  const fixture = erpProductCatalogFixture();
  const id = await db.erpCostRows.add(fixture);
  await mount("/products/edit?skc=SKC-CATALOG&sku=SKU-RED");
  await change(input("商品名称"), "本次手工标题");
  const blueRow = [...container.querySelectorAll(".variants-table tbody tr")].find(row => row.querySelector('input[aria-label*="平台 SKU"]')?.value === "SKU-BLUE");
  await change(blueRow.querySelector('input[aria-label$="个 ERP 仓库 SKU"]'), "WH17");
  await act(async () => db.erpCostRows.update(id, { catalogMappings: fixture.catalogMappings.map(row => row.platformSku === "SKU-BLUE" ? { ...row, attribute: "1% of people choose" } : row) }));
  await waitFor(() => container.textContent.includes("已排除规格（1）"));
  expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(1);
  expect(input("商品名称").value).toBe("本次手工标题");
  await act(async () => input("恢复规格 SKU-BLUE").click());
  expect(container.querySelectorAll(".variants-table tbody tr")).toHaveLength(2);
  expect(input("第 2 个 ERP 仓库 SKU").value).toBe("WH17");
  await click("保存预存资料"); await waitFor(async () => await db.platformSkus.count() === 2);
  const product = (await db.products.toArray())[0];
  expect(product.attributes.variantChoices["SKU-BLUE"].state).toBe("included");
  expect(product.attributes.excludedVariants).toEqual([]);
  expect((await db.platformSkus.toArray()).find(row => row.platformSku === "SKU-BLUE").warehouseSku).toBe("WH17");
});

async function seedContinuousCatalog(count = 3) {
  const groups = [];
  for (let index = 0; index < count; index += 1) {
    const suffix = String(index).padStart(2, "0");
    const platformSkc = `QUEUE-SKC-${suffix}`, platformSku = `QUEUE-SKU-${suffix}`;
    await db.erpCostRows.add({ workspaceId: "workspace-default", platformSkc, platformSku, warehouseSku: `WH-${suffix}`, productName: `连续商品${suffix}`, attribute: "标准", unitCost: 2, publishedAt: "2026-09-01T00:00:00.000Z" });
    groups.push({ variants: [{ platformSkc, platformSku }] });
  }
  return createContinuousCatalogQueue("workspace-default", groups);
}

describe("continuous catalog", () => {
  it("starts at the first full-filter item from page two, preserves list state and handles the next page", async () => {
    await seedContinuousCatalog(23);
    await mount("/products?view=reference", { library: true });
    await waitFor(() => container.textContent.includes("匹配 23 / 23 个商品 · 23 个 SKU"));
    await change(input("搜索预存资料"), "QUEUE");
    await act(async () => input("下一页").click());
    await waitFor(() => container.querySelector(".selection-reference-table").textContent.includes("QUEUE-SKC-22"));
    await click("连续补齐");
    await waitFor(() => container.textContent.includes("第 1 个 / 共 23 个"));
    expect(input("平台 SKC").value).toBe("QUEUE-SKC-00");
    for (let index = 0; index < 21; index += 1) {
      await click("跳过");
      await waitFor(() => input("平台 SKC")?.value === `QUEUE-SKC-${String(index + 1).padStart(2, "0")}`);
    }
    await click("保存并下一个");
    await waitFor(() => container.textContent.includes("第 23 个 / 共 23 个"));
    expect((await db.products.toArray())[0]).toMatchObject({ platformSkc: "QUEUE-SKC-21", status: "draft", productStatus: "on_sale" });
    await click("跳过");
    await waitFor(() => container.querySelector(".selection-reference-table"));
    expect(input("搜索预存资料").value).toBe("QUEUE");
    expect(input("按建档情况筛选")).toBeNull();
    expect(container.querySelector(".selection-reference-table").textContent).toContain("QUEUE-SKC-22");
    expect(document.activeElement.id).toBe("continuous-catalog-start");
  });

  it("does not advance or discard new edits made during a successful save", async () => {
    const queue = await seedContinuousCatalog();
    await mount(continuousCatalogPath(queue, 0));
    let release; delayedWrite.wait = new Promise(resolve => { release = resolve; });
    await click("保存并下一个");
    await waitFor(() => delayedWrite.input);
    await change(input("商品名称"), "保存期间的新标题");
    await act(async () => release());
    await waitFor(async () => await db.products.count() === 1);
    expect(input("商品名称").value).toBe("保存期间的新标题");
    expect(container.textContent).toContain("第 1 个 / 共 3 个");
    delayedWrite.wait = null;
    await waitFor(() => !button("保存并下一个").disabled);
    await click("保存并下一个");
    await waitFor(() => container.textContent.includes("第 2 个 / 共 3 个"));
    expect((await db.products.toArray())[0].name).toBe("保存期间的新标题");
    expect(await db.products.count()).toBe(1);
  });

  it("keeps failed identity conflicts on the current item and focuses the SKU", async () => {
    const queue = await seedContinuousCatalog();
    await saveProductCatalogRecord({ draft: { name: "其他商品", platformSkc: "OTHER", variants: [{ platformSku: "TAKEN-SKU" }] } });
    await mount(continuousCatalogPath(queue, 0));
    await change(input("第 1 个平台 SKU"), "TAKEN-SKU");
    await click("保存并下一个");
    await waitFor(() => container.textContent.includes("保存失败"));
    expect(container.textContent).toContain("第 1 个 / 共 3 个");
    await waitFor(() => document.activeElement === input("第 1 个平台 SKU"));
    expect(await db.products.count()).toBe(1);
  });

  it("skips targets already catalogued elsewhere and protects unsaved skip edits", async () => {
    const queue = await seedContinuousCatalog();
    await mount(continuousCatalogPath(queue, 0));
    await change(input("商品名称"), "未保存标题");
    await click("跳过");
    await waitFor(() => button("继续编辑"));
    await click("继续编辑");
    expect(input("商品名称").value).toBe("未保存标题");
    await saveProductCatalogRecord({ draft: { name: "他处建档", platformSkc: "QUEUE-SKC-01", variants: [{ platformSku: "QUEUE-SKU-01" }] } });
    await click("跳过");
    await waitFor(() => button("放弃修改")); await click("放弃修改");
    await waitFor(() => input("平台 SKC")?.value === "QUEUE-SKC-02");
    expect(container.textContent).toContain("第 3 个 / 共 3 个");
    expect(await db.products.count()).toBe(1);
  });

  it("rejects a removed source without losing user edits", async () => {
    const queue = await seedContinuousCatalog();
    await mount(continuousCatalogPath(queue, 0));
    await change(input("商品名称"), "需保留的输入");
    await act(async () => db.erpCostRows.where("platformSku").equals("QUEUE-SKU-00").delete());
    await waitFor(() => container.textContent.includes("商品来源已变化或移除"));
    expect(button("保存并下一个").disabled).toBe(true);
    expect(input("商品名称").value).toBe("需保留的输入");
    expect(await db.products.count()).toBe(0);
  });

  it("blocks a workspace switch while retaining current edits", async () => {
    const queue = await seedContinuousCatalog();
    await mount(continuousCatalogPath(queue, 0));
    await change(input("商品名称"), "原工作区输入");
    await act(async () => setActiveMemberContext({ workspaceId: "another-workspace" }));
    await waitFor(() => container.textContent.includes("工作区已改变"));
    expect(button("保存并下一个").disabled).toBe(true);
    expect(input("商品名称").value).toBe("原工作区输入");
    expect(await db.products.count()).toBe(0);
  });

  it("saves a queued accounting product before leaving through the unsaved guard", async () => {
    const queue = await seedContinuousCatalog();
    await mount(continuousCatalogPath(queue, 0));
    await change(input("商品名称"), "保存后跳过");
    await click("跳过"); await waitFor(() => button("保存后离开"));
    await click("保存后离开");
    await waitFor(() => input("平台 SKC")?.value === "QUEUE-SKC-01");
    expect((await db.products.toArray())[0]).toMatchObject({ name: "保存后跳过", status: "draft", productStatus: "on_sale" });
  });

  it("does not overwrite an externally created product while editing a queued item", async () => {
    const queue = await seedContinuousCatalog();
    await mount(continuousCatalogPath(queue, 0));
    await change(input("商品名称"), "我的未保存输入");
    await act(async () => saveProductCatalogRecord({ draft: { name: "其他操作保存", platformSkc: "QUEUE-SKC-00", variants: [{ platformSku: "QUEUE-SKU-00" }] } }));
    await waitFor(() => container.textContent.includes("此商品已由其他操作建档"));
    expect(input("商品名称").value).toBe("我的未保存输入");
    expect(button("保存并下一个").disabled).toBe(true);
    expect((await db.products.toArray())[0].name).toBe("其他操作保存");
  });
});
