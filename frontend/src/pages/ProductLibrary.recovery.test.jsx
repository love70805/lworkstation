// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ProductLibrary from "./ProductLibrary";
import { saveProductLibraryViewState } from "../components/productLibraryViewState";
import AppRouteError from "../components/AppRouteError";
import { ToastProvider } from "../components/UI";
import { db, saveProductCatalogRecord, createManualCaptureRecord } from "../data/database";

const faults = vi.hoisted(() => ({ catalog: false, reference: false, capture: false, context: false, wait: null, referenceReads: 0 }));
vi.mock("../components/AppShell", () => ({ default: ({ children }) => <main data-testid="shell">{children}</main> }));
vi.mock("../data/database", async (importOriginal) => {
  const actual = await importOriginal();
  const read = (key, fn) => async (...args) => {
    if (key === 'reference') faults.referenceReads++;
    if (key === "catalog" && faults.wait) await faults.wait;
    if (faults[key]) throw Error(`合成 ${key} 读取失败`);
    const result = await fn(...args);
    if (key === 'catalog' && faults.details) await faults.details;
    return result;
  };
  return { ...actual, listProductCatalogRecords: read("catalog", actual.listProductCatalogRecords), getSelectionReferenceSnapshot: read("reference", actual.getSelectionReferenceSnapshot), getSelectionPrestorageSnapshot: read("reference", actual.getSelectionPrestorageSnapshot), listPendingCaptureRecords: read("capture", actual.listPendingCaptureRecords), getActiveMemberContext: read("context", actual.getActiveMemberContext) };
});

let container, root, router;
const draft = { name: "恢复验收商品", platformSkc: "RECOVERY-SKC", store: "甲店", salesStatus: "pending_review", sourceUrl: "https://detail.1688.com/offer/1.html", variants: [{ platformSku: "RECOVERY-SKU", attribute: "红", purchaseUnitPrice: 10, purchasePackCount: 1, unitsPerPack: 1, salePrice: 30 }] };
const waitFor = async (predicate) => {
  for (let i = 0; i < 100; i++) {
    let ok; await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); ok = await predicate(); });
    if (ok) return;
  }
  throw Error(`Timed out: ${container.textContent}`);
};
const field = label => container.querySelector(`[aria-label="${label}"]`);
const button = name => [...container.querySelectorAll("button")].find(item => item.textContent === name);
const change = async (label, value) => act(async () => {
  const el = field(label), prototype = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const mount = async (url = "/products") => {
  router = createMemoryRouter([{ path: "/products", element: <ProductLibrary />, errorElement: <AppRouteError /> }], { initialEntries: [url] });
  await act(async () => root.render(<ToastProvider><RouterProvider router={router} /></ToastProvider>));
};
const retry = async () => act(async () => button("重试读取").click());

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(faults, { catalog: false, reference: false, capture: false, context: false, wait: null, details: null, referenceReads: 0 });
  localStorage.clear(); await db.delete(); await db.open();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); router?.dispose(); container.remove();
  db.close(); await db.delete(); vi.restoreAllMocks(); delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

describe("selection read recovery", () => {
  it("opens saved identities before reference prices are ready and waits for complete data when filtered", async () => {
    await saveProductCatalogRecord({draft});
    let finish;
    faults.details = new Promise(resolve => { finish = resolve; });
    await mount();
    await waitFor(() => container.querySelector('.catalog-opening-table tbody tr[tabindex="0"]')?.textContent.includes(draft.name));
    expect(container.querySelector('.catalog-opening-table').textContent).not.toMatch(/缺成本|参考利润/);
    expect(button('导出').disabled).toBe(true);
    await change('搜索商品档案', 'RECOVERY-SKU');
    expect(container.querySelector('.catalog-opening-table')).toBeNull();
    await act(async () => finish());
    await waitFor(() => container.querySelector('.product-table tbody')?.textContent.includes(draft.name));
    expect(button('导出').disabled).toBe(false);
  });
  it("reuses the loaded reference subscription when switching product tabs", async () => {
    await saveProductCatalogRecord({draft});
    await mount();
    await waitFor(() => [...container.querySelectorAll('[role=tab] small')].map(label => label.textContent).join('、') === '1 份、0 组' && field("搜索商品档案"));
    const reads = faults.referenceReads;
    await act(async () => container.querySelectorAll('[role=tab]')[1].click());
    await waitFor(() => field("搜索预存资料") && container.textContent.includes("暂无待补齐的预存资料"));
    await act(async () => container.querySelector('[role=tab]').click());
    await waitFor(() => container.querySelector(".product-table")?.textContent.includes(draft.name));
    expect(faults.referenceReads).toBe(reads);
  });

  it("keeps catalog filters during loading, failed read and successful retry", async () => {
    await saveProductCatalogRecord({ draft });
    let release; faults.wait = new Promise(resolve => { release = resolve; }); faults.catalog = true;
    await mount(); await waitFor(() => container.textContent.includes("正在读取商品档案"));
    await waitFor(() => field("按商品状态筛选").querySelector('option[value="pending_review"]'));
    expect(container.textContent).not.toContain("没有符合当前筛选条件的商品");
    await change("搜索商品档案", "恢复验收"); await change("按商品状态筛选", "pending_review");
    await act(async () => release()); faults.wait = null;
    await waitFor(() => container.textContent.includes("商品档案读取失败"));
    expect(container.querySelector('[data-testid="shell"]')).not.toBeNull();
    expect(container.textContent).not.toContain("页面暂时无法读取");
    expect(container.textContent).not.toContain("没有符合当前筛选条件的商品");
    expect(field("搜索商品档案").value).toBe("恢复验收"); expect(field("按商品状态筛选").value).toBe("pending_review");
    faults.catalog = false; await retry(); await waitFor(() => container.querySelector(".product-table")?.textContent.includes(draft.name));
    expect(field("搜索商品档案").value).toBe("恢复验收"); expect(field("按商品状态筛选").value).toBe("pending_review");
  });

  it("keeps the queue search and filter after a live read fails, and recovers its tab count together", async () => {
    const capture = await createManualCaptureRecord({ name: "恢复采集", sourceUrl: draft.sourceUrl });
    await mount("/products?view=pending"); await waitFor(() => container.querySelectorAll(".queue-item").length === 1);
    await change("搜索待确认采集", "恢复采集"); await change("队列筛选", "ready");
    faults.capture = true;
    await act(async () => { await db.captures.update(capture.id, { updatedAt: new Date().toISOString() }); });
    await waitFor(() => container.textContent.includes("待确认采集读取失败"));
    expect(container.textContent).not.toContain("待确认队列为空");
    expect(button("确认全部有效项").disabled).toBe(true);
    expect(field("搜索待确认采集").value).toBe("恢复采集"); expect(field("队列筛选").value).toBe("ready");
    faults.capture = false; await retry(); await waitFor(() => container.querySelectorAll(".queue-item").length === 1);
    expect(field("队列筛选").value).toBe("ready");
    expect(container.querySelector('[role="tab"][aria-selected="true"] small').textContent).toBe("1");
  });

  it("does not render an empty reference view when reference loading fails", async () => {
    await saveProductCatalogRecord({ draft }); faults.reference = true;
    await mount("/products?view=reference"); await waitFor(() => container.textContent.includes("预存区读取失败"));
    expect(container.textContent).not.toContain("还没有选品经营参考");
    await change("搜索预存资料", "RECOVERY-SKU");
    faults.reference = false; await retry(); await waitFor(() => container.textContent.includes("暂无待补齐的预存资料"));
    expect(field("搜索预存资料").value).toBe("RECOVERY-SKU");
  });

  it("retries member context before opening the product page", async () => {
    faults.context = true; await mount(); await waitFor(() => container.textContent.includes("选品工作区读取失败"));
    faults.context = false; await retry(); await waitFor(() => field("搜索商品档案"));
  });

  it("provides Chinese reload and home actions for unexpected route errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    const Broken = () => { throw Error("合成页面异常"); };
    router = createMemoryRouter([{ path: "*", element: <Broken />, errorElement: <AppRouteError /> }]);
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(container.textContent).toContain("页面暂时无法读取");
    expect(container.textContent).not.toContain("Unexpected Application Error");
    expect(container.querySelector('a[href="/workspace"]').textContent).toBe("返回经营概览");
    await act(async () => button("重新加载页面").click()); expect(reload).toHaveBeenCalledOnce();
  });
});

it("searches all reference identities by supplier number and store, then clears to the full dataset", async () => {
  const workspaceId = "workspace-default";
  await db.ledgers.add({ id: "SEARCH-L", workspaceId, period: "2026-08" });
  await db.importBatches.bulkAdd(["甲店", "乙店"].map((store, index) => ({ id: `SEARCH-B${index}`, workspaceId, ledgerId: "SEARCH-L", store, status: "completed" })));
  await db.salesRows.bulkAdd(Array.from({ length: 15 }, (_, index) => ({ id: `SEARCH-R${index}`, workspaceId, ledgerId: "SEARCH-L", batchId: index < 10 ? "SEARCH-B0" : "SEARCH-B1", store: index < 10 ? "甲店" : "乙店", platformSku: `SEARCH-SKU${index}`, platformSkc: `SEARCH-SKC${index}`, supplierNumber: `货号${index}`, attribute: "正常", quantity: 1, amount: 1, sourceRow: index + 2 })));
  await mount("/products?view=reference");
  await waitFor(() => container.textContent.includes("匹配 15 / 15 个商品 · 15 个 SKU"));
  await change("按供方货号筛选", "货号14");
  await waitFor(() => container.textContent.includes("匹配 1 / 15 个商品 · 1 个 SKU"));
  expect(container.querySelector('.reference-summary').textContent).toBe('当前待补商品1平台 SKU1资料已齐全0缺参考成本 SKU1');
  expect(container.querySelector(".selection-reference-table").textContent).toContain("SEARCH-SKC14");
  await change("搜索预存资料", "SEARCH-SKU14");
  await waitFor(() => container.textContent.includes("匹配 1 / 15 个商品 · 1 个 SKU"));
  await change("搜索预存资料", "SEARCH-SKU13");
  await waitFor(() => container.textContent.includes("匹配 0 / 15 个商品 · 0 个 SKU"));
  await change("搜索预存资料", "SEARCH-SKU14");
  await change("参考来源店铺", "甲店");
  await waitFor(() => container.textContent.includes("匹配 0 / 15 个商品 · 0 个 SKU"));
  await act(async () => button("清空筛选").click());
  await waitFor(() => container.textContent.includes("匹配 15 / 15 个商品 · 15 个 SKU"));
  expect(await db.salesRows.count()).toBe(15);
});

it("finds a catalog option using either source order and keeps the full stored attribute", async () => {
  const workspaceId = "workspace-default", ledgerId = "ALIASES-L", store = "甲店";
  const variant = { ...draft.variants[0], attribute: "多色-杏色" };
  await saveProductCatalogRecord({ draft: { ...draft, variants: [variant] } });
  await db.ledgers.add({ id: ledgerId, workspaceId, period: "2026-08" });
  await db.importBatches.add({ id: "ALIASES-B", workspaceId, ledgerId, store, status: "completed" });
  await db.salesRows.add({ workspaceId, ledgerId, batchId: "ALIASES-B", store, platformSku: variant.platformSku,
    platformSkc: draft.platformSkc, attribute: "杏色-多色", quantity: 1, amount: 30, sourceRow: 2 });
  await mount();
  await waitFor(() => container.querySelector('.product-sku-branch small')?.textContent === '杏色');
  for (const query of ['杏色-多色', '多色-杏色', '杏色']) {
    await change("搜索商品档案", "不存在的规格");
    await waitFor(() => container.textContent.includes("匹配 0 / 1 条"));
    await change("搜索商品档案", query);
    await waitFor(() => container.textContent.includes("匹配 1 / 1 条"));
    expect(container.querySelector('.product-sku-branch small').title).toBe("多色-杏色");
  }
  expect((await db.platformSkus.toCollection().first()).attribute).toBe("多色-杏色");
});

it("searches catalog SKUs inside the selected store and supplier range without losing other stores", async () => {
  await saveProductCatalogRecord({ draft });
  await saveProductCatalogRecord({ draft: { ...draft, name: "乙店商品", platformSkc: "SECOND-SKC", store: "乙店", variants: [{ ...draft.variants[0], platformSku: "SECOND-SKU" }] } });
  const workspaceId = "workspace-default";
  await db.ledgers.add({ id: "CATALOG-SEARCH-L", workspaceId, period: "2026-08" });
  await db.importBatches.bulkAdd(["甲店", "乙店"].map((store, index) => ({ id: `CATALOG-SEARCH-B${index}`, workspaceId, ledgerId: "CATALOG-SEARCH-L", store, status: "completed" })));
  await db.salesRows.bulkAdd(["RECOVERY", "SECOND"].map((prefix, index) => ({ id: `CATALOG-SEARCH-R${index}`, workspaceId, ledgerId: "CATALOG-SEARCH-L", batchId: `CATALOG-SEARCH-B${index}`, store: index === 0 ? "甲店" : "乙店", platformSku: `${prefix}-SKU`, platformSkc: `${prefix}-SKC`, supplierNumber: `货号${index + 1}`, attribute: "红", quantity: 1, amount: 30, sourceRow: index + 2 })));
  await mount(); await waitFor(() => container.textContent.includes("匹配 2 / 2 条"));
  const referenceReads = faults.referenceReads;
  await change("按店铺筛选", "乙店");
  await change("按供方货号筛选", "货号2");
  await change("搜索商品档案", "SECOND-SKU");
  await waitFor(() => container.textContent.includes("匹配 1 / 2 条"));
  expect(container.querySelector(".product-table").textContent).toContain("乙店商品");
  await change("搜索商品档案", "RECOVERY-SKU");
  await waitFor(() => container.textContent.includes("匹配 0 / 2 条"));
  await act(async () => button("清空筛选").click());
  await waitFor(() => container.textContent.includes("匹配 2 / 2 条"));
  expect(await db.salesRows.count()).toBe(2);
  expect(faults.referenceReads).toBe(referenceReads);
  expect(await db.products.count()).toBe(2);
});

it("keeps catalog SKCs out of prestorage even with a saved historical all-records filter", async () => {
  await saveProductCatalogRecord({ draft });
  const workspaceId = "workspace-default";
  await db.ledgers.add({id:"REF-L",workspaceId,period:"2026-08"});
  await db.importBatches.add({id:"REF-B",workspaceId,ledgerId:"REF-L",store:"甲店",status:"completed"});
  await db.salesRows.bulkAdd(["RECOVERY-SKU","UNLINKED-SKU", "PENDING-SKU"].map((platformSku,index)=>({
    id:`REF-R${index}`,workspaceId,ledgerId:"REF-L",batchId:"REF-B",store:"甲店",platformSku,platformSkc: index === 2 ? "PENDING-SKC" : "RECOVERY-SKC",supplierNumber:"共同货号",quantity:1,amount:30,sourceRow:index+2,
  })));
  // A previous release saved its old default automatically.
  const key = `shopeers-product-library-filters-v1:${JSON.stringify([workspaceId,"reference"])}`;
  localStorage.setItem(key, JSON.stringify({catalogFilter:"all", catalogFilterVersion: 3}));
  await mount("/products?view=reference");
  await waitFor(() => container.querySelector(".selection-reference-table")?.textContent.includes("PENDING-SKU"));
  expect(field("按建档情况筛选")).toBeNull();
  expect(container.querySelector(".selection-reference-table").textContent).not.toContain("RECOVERY-SKU");
  expect(container.querySelector(".selection-reference-table").textContent).not.toContain("UNLINKED-SKU");
  expect(container.textContent).toContain("匹配 1 / 1 个商品 · 1 个 SKU");
  await change("搜索预存资料", "RECOVERY");
  await waitFor(() => container.textContent.includes("匹配 0 / 1 个商品 · 0 个 SKU"));
  await act(async () => button("清空筛选").click());
  await waitFor(() => container.querySelector(".selection-reference-table")?.textContent.includes("PENDING-SKU"));
  expect(container.querySelector(".selection-reference-table").textContent).not.toContain("RECOVERY-SKC");
  await act(async () => root.unmount()); router.dispose(); root=createRoot(container);
  await mount("/products?view=reference");
  await waitFor(() => container.querySelector(".selection-reference-table")?.textContent.includes("PENDING-SKU"));
  expect(container.querySelector(".selection-reference-table").textContent).not.toContain("RECOVERY-SKC");
  await act(async () => [...container.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.includes('商品库')).click());
  await waitFor(() => button('补齐 1 个新增 SKU'));
  await change('搜索商品档案', 'UNLINKED-SKU');
  await waitFor(() => container.textContent.includes('匹配 1 / 1 条'));
  expect(container.querySelector('.product-table').textContent).toContain('RECOVERY-SKC');
  expect(await db.platformSkus.count()).toBe(1);
  expect(await db.salesRows.count()).toBe(3);
  expect(await db.products.count()).toBe(1);
});


it("keeps imported basic drafts in prestorage, shows complete missing fields and includes them in continuous completion", async () => {
  const first = await saveProductCatalogRecord({ status: "draft", draft: { name: "", platformSkc: "STAGED", store: "甲店", prestorage: true, variants: [{ platformSku: "STAGED-A" }] } });
  await mount();
  await waitFor(() => container.querySelector(".product-table"));
  expect(container.querySelector(".product-table").textContent).not.toContain("STAGED-A");
  await act(async () => [...container.querySelectorAll("[role=tab]")].find(tab => tab.textContent.includes("预存区")).click());
  await waitFor(() => container.querySelector(".prestorage-readiness")?.textContent.includes("商品图片"));
  expect(container.querySelector(".selection-reference-table").textContent).toContain("STAGED-A");
  expect(container.querySelector(".prestorage-readiness").textContent).toContain("参考成本");
  await act(async () => button("连续补齐").click());
  await waitFor(() => router.state.location.pathname === "/products/edit");
  expect(new URLSearchParams(router.state.location.search).get("product")).toBe(first.product.id);
});

it("filters whole drafts by gap, updates the count and keeps the next edit inside that filter", async () => {
  const blank = await saveProductCatalogRecord({ status: "draft", draft: { name: "", platformSkc: "EMPTY", store: "甲店", prestorage: true,
    variants: [{ platformSku: "EMPTY-A", attribute:"青" }, { platformSku: "EMPTY-B", attribute:"蓝" }] } });
  await saveProductCatalogRecord({ status: "draft", draft: { name: "收纳架", platformSkc: "NAMED", store: "甲店", prestorage: true,
    variants: [{ platformSku: "NAMED-A", attribute:"小" }] } });
  await mount("/products?view=reference");
  await waitFor(() => field("按待补资料筛选"));
  const chip = label => [...field("按待补资料筛选").querySelectorAll("button")].find(item => item.textContent.startsWith(label));
  expect(chip("商品名称").textContent).toBe("商品名称 1");
  expect(chip("商品图片").textContent).toBe("商品图片 2");
  await act(async () => chip("商品名称").click());
  await waitFor(() => container.textContent.includes("匹配 1 / 2 个商品 · 2 个 SKU"));
  expect(container.textContent).not.toContain("NAMED-A");
  expect(container.textContent).toContain("EMPTY-B");
  await act(async () => chip("全部").click());
  await waitFor(() => container.textContent.includes("NAMED-A"));
  await act(async () => chip("商品名称").click());
  await act(async () => button("连续补齐").click());
  await waitFor(() => router.state.location.pathname === "/products/edit");
  expect(new URLSearchParams(router.state.location.search).get("product")).toBe(blank.product.id);
  saveProductLibraryViewState(blank.product.workspaceId, "reference", null);
});

it('reuses the sole existing SKC draft when its SKU evidence arrives before saved ownership', async () => {
  const workspaceId = 'workspace-default';
  await db.products.add({ id: 'EMPTY-DRAFT', workspaceId, name: '已预存商品', platformSkc: 'EMPTY-PARENT', status: 'draft', store: '甲店', attributes: { catalogOrigin: 'ledger_import' } });
  await db.ledgers.add({ id: 'EMPTY-L', workspaceId, period: '2026-09' });
  await db.importBatches.add({ id: 'EMPTY-B', workspaceId, ledgerId: 'EMPTY-L', store: '甲店', status: 'completed' });
  await db.salesRows.add({ id: 'EMPTY-R', workspaceId, ledgerId: 'EMPTY-L', batchId: 'EMPTY-B', store: '甲店', platformSku: 'INCOMING-BRANCH', platformSkc: 'EMPTY-PARENT', attribute: '红色', quantity: 1, amount: 10 });
  await mount('/products?view=reference');
  await waitFor(() => container.querySelector('.selection-reference-table')?.textContent.includes('INCOMING-BRANCH'));
  expect(container.querySelectorAll('.reference-group-table')).toHaveLength(1);
  expect(container.textContent).toContain('匹配 1 / 1 个商品 · 1 个 SKU');
  await act(async () => button('连续补齐').click());
  await waitFor(() => router.state.location.pathname === '/products/edit');
  expect(new URLSearchParams(router.state.location.search).get('product')).toBe('EMPTY-DRAFT');
  expect(await db.products.count()).toBe(1);
  expect(await db.platformSkus.count()).toBe(0);
});

it("keeps active advanced scope visible when collapsed and restores all rows after removing it", async () => {
  await saveProductCatalogRecord({ draft });
  await saveProductCatalogRecord({ draft: { ...draft, name: "另一个商品", platformSkc: "OTHER-SKC", variants: [{ ...draft.variants[0], platformSku: "OTHER-SKU" }] } });
  await mount(); await waitFor(() => container.textContent.includes("匹配 2 / 2 条"));
  const toggle = () => container.querySelector('.library-more-filters');
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle().click());
  await change("按经营数据筛选", "missing_mapping");
  await waitFor(() => container.querySelector('button[aria-label="移除筛选：经营数据：仓库 SKU 待映射"]'));
  await act(async () => toggle().click());
  expect(container.querySelector('.library-filter-advanced').hidden).toBe(true);
  expect(toggle().textContent).toContain('（1）');
  await act(async () => container.querySelector('button[aria-label="移除筛选：经营数据：仓库 SKU 待映射"]').click());
  expect(field('按经营数据筛选').value).toBe('all');
  expect(toggle().textContent).not.toContain('（1）');
  expect(container.textContent).toContain('匹配 2 / 2 条');
  await act(async () => button('全部字段').click());
  expect(container.querySelectorAll('.product-table thead th')).toHaveLength(13);
  await act(async () => root.unmount()); root = createRoot(container);
  await mount(); await waitFor(() => container.querySelector('.product-table-all'));
  expect(container.querySelectorAll('.product-table thead th')).toHaveLength(13);
});

it("keeps the default library compact and exposes historical captures only when present", async () => {
  await mount(); await waitFor(() => container.querySelector('.product-table-panel'));
  expect(container.querySelectorAll('.product-view-tabs [role=tab]').length).toBe(2);
  expect(container.textContent).not.toMatch(/安装 1688|1688 扩展状态|新增采集/);
  await act(async () => createManualCaptureRecord({ name: "历史资料样例", sourceUrl: draft.sourceUrl }));
  await waitFor(() => [...container.querySelectorAll('.product-view-tabs button')].some(el => el.textContent.includes('历史采集')));
  const history = [...container.querySelectorAll('.product-view-tabs button')].find(el => el.textContent.includes('历史采集'));
  await act(async () => history.click());
  await waitFor(() => container.querySelector('.queue-item'));
  expect(container.textContent).toContain('历史资料样例');
  expect(container.textContent).not.toMatch(/安装 1688|1688 扩展状态|新增采集/);
  expect(container.querySelector('[title="编辑采集记录"]')).toBeTruthy();
});

it('keeps suppliers after operating data in both views and opens the sources outside the product row', async () => {
  const supplierProfiles = Array.from({ length: 6 }, (_, i) => ({
    supplierId: 'supplier-' + i, supplierName: '家居用品供应商' + i,
    sourceUrl: i === 2 ? '' : `https://detail.1688.com/offer/${100 + i}.html`,
  }));
  await db.products.add({ id: 'SOURCES', workspaceId: 'workspace-default', name: '杯架', platformSkc: 'CUP-RACK',
    status: 'active', store: '627', attributes: { supplierProfiles } });
  await mount();
  await waitFor(() => container.querySelector('.product-supplier-toggle'));
  const assertFolded = () => {
    const table = container.querySelector('.product-table');
    expect(table.querySelector('thead th:last-child').textContent).toContain('供应商与 1688 来源');
    expect(table.querySelector('tbody td:last-child .product-supplier-toggle').textContent).toContain('6 条来源');
    expect(table.textContent).not.toContain('家居用品供应商');
  };
  assertFolded();
  await act(async () => button('全部字段').click());
  await waitFor(() => container.querySelector('.product-table-all'));
  assertFolded();
  const before = router.state.location.pathname;
  await act(async () => container.querySelector('.product-supplier-toggle').click());
  await waitFor(() => document.querySelector('.product-supplier-popover'));
  expect(document.querySelectorAll('.product-supplier-popover li')).toHaveLength(6);
  expect(document.querySelectorAll('.product-supplier-popover a')).toHaveLength(5);
  expect(document.querySelector('.product-supplier-popover').textContent).toContain('待补链接');
  expect(container.querySelector('.product-table tbody .product-supplier-line')).toBeNull();
  expect(router.state.location.pathname).toBe(before);
});

it('previews five SKU branches per product, expands all columns together and searches hidden branches', async () => {
  await saveProductCatalogRecord({ draft: { ...draft, variants: Array.from({ length: 40 }, (_, i) => ({ ...draft.variants[0], platformSku: `BRANCH-${String(i).padStart(2, '0')}`, attribute: `规格${i}` })) } });
  await mount(); await waitFor(() => container.querySelector('.product-table .product-sku-toggle'));
  expect(container.querySelectorAll('.product-sku-branch')).toHaveLength(5);
  expect(container.querySelectorAll('.product-price-line')).toHaveLength(5);
  await change('搜索商品档案', '规格39');
  await waitFor(() => container.querySelector('.product-sku-branch strong')?.textContent === 'BRANCH-39');
  expect(container.querySelector('.product-sku-branch small').textContent).toBe('规格39');
  expect(container.querySelectorAll('.product-sku-branch')).toHaveLength(5);
  await change('搜索商品档案', 'BRANCH-39'); await waitFor(() => container.textContent.includes('匹配 1 / 1 条'));
  await act(async () => container.querySelector('.product-sku-toggle').click());
  expect(container.querySelectorAll('.product-sku-branch')).toHaveLength(40);
  expect(container.querySelectorAll('.product-price-line')).toHaveLength(40);
  const variants = [...container.querySelectorAll('tbody.product-record tr.product-sku-row')];
  expect(variants).toHaveLength(40);
  for (const row of variants) {
    expect(row.querySelectorAll('th[scope="row"] .product-sku-branch')).toHaveLength(1);
    expect(row.querySelectorAll('.product-price-line')).toHaveLength(1);
    expect(row.querySelectorAll('.product-cost-line')).toHaveLength(1);
    expect(row.querySelectorAll('.product-profit-line')).toHaveLength(1);
  }
  expect(container.querySelector('.product-record-heading [rowspan]').getAttribute('rowspan')).toBe('41');
  expect(container.querySelector('.product-sku-toggle').getAttribute('aria-expanded')).toBe('true');
  await act(async () => container.querySelector('.product-sku-toggle').click());
  expect(container.querySelectorAll('.product-sku-branch')).toHaveLength(5);
  expect(container.querySelector('.product-record-heading [rowspan]').getAttribute('rowspan')).toBe('6');
});
