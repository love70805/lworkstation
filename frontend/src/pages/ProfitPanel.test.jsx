// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProfitWorkspaceContent } from "./ProfitPanel";
import { ToastProvider } from "../components/UI";
import { clearProfitViewState } from '../lib/profitViewState';
import { buildProfitHref, readProfitFilter } from '../lib/profitFilter';

const mocks = vi.hoisted(() => ({ updateRate: vi.fn(), reopen: vi.fn(), exportWorkbook:vi.fn(), status: "cost_pending" }));
vi.mock('../lib/spreadsheetExport',()=>({exportWorkbook:mocks.exportWorkbook}));
vi.mock("../data/database", () => ({ updateLedgerWarehouseRate: mocks.updateRate, reopenLedgerForCostCorrection: mocks.reopen }));
const snapshots = new Map();
function snapshotForStatus() {
  if (!snapshots.has(mocks.status)) snapshots.set(mocks.status, {  ledger: { id: "L", workspaceId: "W", period: "2026-08", status: mocks.status, warehouseRate: 0.7, profitSummary: { revenue: 10, quantity: 2, purchaseCost: 0, warehouseCost: 1.4, penalty: 0, profit: 8.6 } },
  rows: [{ store: "甲", platformSkc: "SKC", platformSku: "SKU", quantity: 2, amount: 10, penalty: 0 }],
  costs: [], approvals: [], profitLines: [{ id: 1, store: "甲", platformSku: "SKU", platformSkc: "SKC", quantity: 2, revenue: 10, unitCost: 0, purchaseCost: 0, warehouseCost: 1.4, penalty: 0, profit: 8.6, costSource: "manual_override", finalizable: true }],
});
  return snapshots.get(mocks.status);
}
vi.mock("../hooks/useLatestSalesImport", () => ({ useLatestSalesImport: () => snapshotForStatus() }));
let container, root;
const findButton = (text) => [...container.querySelectorAll("button")].find((button) => button.textContent === text);
beforeEach(async () => {
  clearProfitViewState();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear(); snapshots.clear(); mocks.status = "cost_pending"; mocks.updateRate.mockReset().mockResolvedValue({}); mocks.reopen.mockReset().mockResolvedValue({});
  mocks.exportWorkbook.mockReset().mockResolvedValue(undefined);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<MemoryRouter><ToastProvider><ProfitWorkspaceContent /></ToastProvider></MemoryRouter>));
});
it('keeps old months editable without a reopen dialog',async()=>{
  mocks.status='finalized';await act(async()=>root.render(<MemoryRouter><ToastProvider><ProfitWorkspaceContent /></ToastProvider></MemoryRouter>));
  expect(findButton('重开本月全部店铺核算')).toBeUndefined();expect(mocks.reopen).not.toHaveBeenCalled();
  expect(container.querySelector('.profit-summary-action').disabled).toBe(false);
});

it('opens and closes SKU rows under a single group with fixed accounting columns', async () => {
  const headers = () => [...container.querySelectorAll('.profit-table thead th')].map(th => th.textContent);
  const initialHeaders = headers();
  expect(initialHeaders).toEqual(['平台 SKC / SKU', '数量', '销售金额', '采用单件成本', '总采购成本', '仓储成本', '总利润', '成本状态']);
  expect(container.querySelector('.profit-variant-row')).toBeNull();
  expect(container.querySelector('.profit-table-heading button')).toBeNull();
  const group = container.querySelector('.profit-group-toggle');
  await act(async () => group.click());
  const row = container.querySelector('.profit-variant-row');
  expect(row.textContent).toContain('补录成本');
  expect(row.textContent).not.toContain('SKC');
  expect(row.cells).toHaveLength(initialHeaders.length);
  await act(async () => group.click());
  expect(container.querySelector('.profit-variant-row')).toBeNull();
  expect(headers()).toEqual(initialHeaders);
});

afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
it("opens the warehouse dialog outside collapsed details, cancels, and applies through the visible action", async () => {
  const details = container.querySelector('.profit-detail-area > details');
  await act(async () => { details.open = false; details.dispatchEvent(new Event('toggle')); });
  expect(details.open).toBe(false);
  await act(async () => container.querySelector(".profit-summary-action").click());
  let dialog = container.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("修改仓储费率");
  expect(dialog.closest("details:not([open])")).toBeNull();
  await act(async () => findButton("取消").click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(mocks.updateRate).not.toHaveBeenCalled();
  await act(async () => container.querySelector(".profit-summary-action").click());
  dialog = container.querySelector('[role="dialog"]');
  expect(dialog.closest("details:not([open])")).toBeNull();
  await act(async () => Simulate.change(dialog.querySelector('input[type="number"]'), { target: { value: "1.2" } }));
  await act(async () => findButton("应用费率").click());
  expect(mocks.updateRate).toHaveBeenCalledTimes(1);
  expect(mocks.updateRate).toHaveBeenCalledWith("L", 1.2);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(details.open).toBe(false);
});
it('preserves an in-progress manual draft when a new ERP snapshot triggers recalculation', async()=>{
  const details=[...container.querySelectorAll('details')].find(el=>el.querySelector('summary')?.textContent.startsWith('查看利润明细'));
  await act(async()=>{details.open=true;details.dispatchEvent(new Event('toggle'));});
  await act(async()=>container.querySelector('.profit-group-toggle').click());
  await act(async()=>findButton('补录成本').click());
  const input=container.querySelector('#manual-cost-value');
  input.focus();
  await act(async()=>Simulate.change(input,{target:{value:'0.009'}}));
  const previous=snapshotForStatus();
  snapshots.set(mocks.status,{...previous,rows:previous.rows.map(row=>({...row,amount:20}))});
  await act(async()=>root.render(<MemoryRouter><ToastProvider><ProfitWorkspaceContent /></ToastProvider></MemoryRouter>));
  expect(container.querySelector('#manual-cost-value')).toBe(input);
  expect(input.value).toBe('0.009');
  expect(container.querySelector('#manual-cost-reason')).toBeNull();
  expect(container.querySelector('.profit-group-toggle').getAttribute('aria-expanded')).toBe('true');
});

it('renders initial asynchronous snapshot loading without dereferencing an empty calculation', async()=>{
  await act(async()=>root.unmount());
  mocks.status='loading';snapshots.set('loading',undefined);root=createRoot(container);
  await act(async()=>root.render(<MemoryRouter><ToastProvider><ProfitWorkspaceContent /></ToastProvider></MemoryRouter>));
  expect(container.textContent).toContain('正在读取月度账本');
  expect(container.querySelector('.profit-summary-strip')).toBeNull();
});

it("opens missing details from the adjacent reversible filter", async () => {
  const details = [...container.querySelectorAll("details")].find(el => el.querySelector("summary")?.textContent.startsWith("查看利润明细"));
  await act(async () => { details.open = false; details.dispatchEvent(new Event('toggle')); });
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
  await act(async () => findButton("只看缺成本").click());
  await act(async () => new Promise(resolve => requestAnimationFrame(resolve)));
  expect(details.open).toBe(true);
  expect(container.querySelector('.profit-variant-row')).not.toBeNull();
  expect(findButton('只看缺成本').getAttribute('aria-pressed')).toBe('true');
  expect(scroll).not.toHaveBeenCalled();
  scroll.mockRestore();
  await act(async () => container.querySelector('.profit-group-toggle').click());
  for (const open of [false, true]) {
    await act(async () => { details.open = open; details.dispatchEvent(new Event('toggle')); });
  }
  expect(container.querySelector('.profit-group-toggle').getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('.profit-variant-row')).toBeNull();
});
it('retains same-number store exclusions in current profit display and saved filters', async()=>{
  await act(async()=>root.unmount());
  mocks.status='finalized';
  const base=snapshotForStatus();
  const rows=['甲','乙'].map((store,index)=>({...base.rows[0],store,platformSku:`SKU-${index}`,supplierNumber:'A-KPX'}));
  snapshots.set('finalized',{...base,rows});
  const supplierStoreSelection=[{store:'乙',supplierNumber:'A-KPX'}];
  const href=buildProfitHref({ledgerId:'L',workspaceId:'W',supplierSelection:['A-KPX'],supplierStoreSelection});
  root=createRoot(container);
  await act(async()=>root.render(<MemoryRouter initialEntries={[href]}><ToastProvider><ProfitWorkspaceContent /></ToastProvider></MemoryRouter>));
  const details=[...container.querySelectorAll('details')].find(element=>element.querySelector('summary')?.textContent.startsWith('查看利润明细'));
  await act(async()=>{details.open=true;details.dispatchEvent(new Event('toggle'));});
  await act(async()=>{for(const toggle of container.querySelectorAll('.profit-group-toggle[aria-expanded="false"]')) toggle.click();});
  expect(container.textContent).toContain('SKU-1');
  expect(container.textContent).not.toContain('SKU-0');
  expect(readProfitFilter(new URLSearchParams(),'L').supplierStoreSelection).toEqual(supplierStoreSelection);
  expect(findButton('导出旧账本')).toBeUndefined();
});
it('keeps the details and search field open while filters change', async () => {
 const details = [...container.querySelectorAll('details')].find(el => el.querySelector('summary')?.textContent.startsWith('查看利润明细'));
 await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
 const search = container.querySelector('.profit-scope-filters .search-input input');
 expect(search).not.toBeNull();
 search.focus();
 await act(async () => Simulate.change(search, { target: { value: 'S' } }));
 expect(details.open).toBe(true);
 expect(document.activeElement).toBe(search);
 await act(async () => Simulate.change(search, { target: { value: 'SKU' } }));
 expect(details.open).toBe(true);
 expect(search.value).toBe('SKU');
});
