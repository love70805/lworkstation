// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WorkspacePortal from "./WorkspacePortal";
import { ToastProvider } from "../components/UI";
import { buildWorkspaceOperationalSummary } from "../domain/workspaceSummary";

const mocks = vi.hoisted(() => ({ portal: null, scope: null, month: null }));
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: (_, deps) => deps.length === 2 ? mocks.month : deps.length === 3
  ? (mocks.checking ? null : { summary:mocks.portal?.summary, ...mocks.check }) : mocks.portal }));
vi.mock("../components/AppShell", () => ({ default: ({ children }) => <main>{children}</main> }));
vi.mock("./SalesAnalytics", () => ({ default: () => null }));
vi.mock("../components/WorkspaceCostObservation", () => ({ default: () => null }));
vi.mock("../lib/useWorkspaceLedgerScope", () => ({ useWorkspaceLedgerScope: () => mocks.scope ?? ({ ready: true, context: { selected: null, query: "" }, retry: vi.fn() }) }));
vi.mock("../data/database", () => ({ db: {}, getActiveMemberContext: vi.fn(), getSelectionReferenceSnapshot: vi.fn(), getWorkspaceOperationalSummary: vi.fn() }));
vi.mock("../data/repositories/ledgerOverviewRepository", () => ({ withCurrentLedgerResults: vi.fn() }));

let container, root;
function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}
async function render(ledgers, captures = []) {
  mocks.portal = { refresh: 0, summary: buildWorkspaceOperationalSummary({ ledgers, captures }), auditEvents: [], referenceRows: [] };
  mocks.portal.summary.readyMonths = ledgers.filter(ledger=>ledger.status==='ready');
  await act(async () => root.render(<MemoryRouter initialEntries={["/workspace"]}><ToastProvider><WorkspacePortal /><Location /></ToastProvider></MemoryRouter>));
}
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.portal = null;
  mocks.scope = null;
  mocks.month = null;
  mocks.checking = false; mocks.check = null;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});

it.each([["cost_pending", "下一步：核对成本", "cost"], ["ready", "查看本月利润", "detail"]])("opens the selected %s month from its primary workflow action", async (status, label, view) => {
  const selected = { id: "selected/month", period: "2026-07", status, costSummary: { missingCount: status === "cost_pending" ? 2 : 0 } };
  mocks.scope = { ready: true, context: { selected, query: "ledger=selected%2Fmonth&store=测试店" }, retry: vi.fn() };
  await render([selected]);
  const action = [...container.querySelectorAll(".workspace-flow button")].find(button => button.textContent === label);
  expect(action).toBeTruthy();
  await act(async () => action.click());
  const url = new URL(container.querySelector("output").textContent, "http://localhost");
  expect(url.pathname).toBe("/profit");
  expect(url.searchParams.get("ledger")).toBe(selected.id);
  expect(url.searchParams.get("store")).toBe("all");
  expect(url.searchParams.get("view")).toBe(view);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

it('lets dashboard shortcuts choose a month, add a new month or continue the selected month', async () => {
  const selected = { id:'old/month', period:'2026-10', status:'cost_pending', costSummary:{ missingCount:1 } };
  const ledgers = [selected, { id:'new/month', period:'2026-11', status:'ready' }];
  mocks.scope = { ready:true, context:{ selected, ledgers, query:'ledger=old%2Fmonth&store=627' } };
  await render(ledgers);
  const current = () => new URL(container.querySelector('output').textContent, 'http://localhost');
  await act(async () => container.querySelector('[title="核对本月全部店铺的利润"]').click());
  expect(current().pathname).toBe('/profit');
  expect(current().searchParams.get('ledger')).toBe(selected.id);
  expect(current().searchParams.get('store')).toBe('all');
  await act(async () => container.querySelector('.workspace-flow-step').click());
  expect(current().pathname).toBe('/import-preview');
  expect(current().searchParams.get('ledger')).toBe(selected.id);
  await act(async () => container.querySelector('[title="按文件日期识别月份"]').click());
  expect(current().pathname).toBe('/import-preview');
  expect(current().search).toBe('');
  const picker = container.querySelector('[aria-label="总览月份"]');
  expect(picker.value).toBe(selected.id);
  await act(async () => {
    picker.value = ledgers[1].id;
    picker.dispatchEvent(new Event('change', { bubbles:true }));
  });
  expect(current().pathname).toBe('/workspace');
  expect(current().searchParams.get('ledger')).toBe(ledgers[1].id);
  expect(current().searchParams.has('store')).toBe(false);
});

it('takes a summary-only month back to the correct source ledger', async () => {
  const selected = { id:'archive', period:'2026-06', summary:{revenue:48,quantity:4} };
  mocks.scope = { ready:true, context:{ selected, ledgers:[selected] } };
  mocks.month = {source:selected,refresh:0,ledger:{...selected,currentResult:{state:'summary_only',profit:null,label:'仅有摘要，待核对来源'}}};
  await render([selected]);
  expect(container.querySelector('.workspace-flow-heading').textContent).toContain('核对台账来源');
  await act(async () => container.querySelector('[title="核对本月台账来源"]').click());
  const url = new URL(container.querySelector('output').textContent, 'http://localhost');
  expect(url.pathname).toBe('/ledger');
  expect(url.searchParams.get('ledger')).toBe(selected.id);
});

it('keeps the selected month even when an older one was recalculated last, without leaking stale profits', async () => {
  const oct = {id:'O',period:'2026-10',status:'ready',updatedAt:'2026-12-03',summary:{revenue:20,quantity:3}};
  const nov = {id:'N',period:'2026-11',status:'ready',updatedAt:'2026-12-01',summary:{revenue:50,quantity:4}};
  const metrics = () => container.querySelector('.dashboard-metric-grid').textContent;
  const profitAmount = () => container.querySelector('[title="核对本月全部店铺的利润"] strong');
  const select = async selected => {
    mocks.scope = { ready: true, context: { selected, query: 'ledger=' + selected.id, store:'甲店' } };
    await render([nov,oct]);
  };
  mocks.month = {source:nov,refresh:0,ledger:{...nov,currentResult:{profit:14.25,label:'未扣款利润'}}};
  await select(nov);
  expect(container.querySelector('.workspace-ledger-controls')).toBeNull();
  expect(container.textContent).not.toContain('店铺 甲店');
  expect(metrics()).toContain('2026-11 销售额');
  expect(metrics()).toContain('50.00');
  expect(metrics()).toContain('14.25');
  expect(profitAmount().dataset.money).toBe('amount');
  expect(metrics()).toContain('全部店铺');
  await select(oct);
  expect(metrics()).toContain('2026-10 利润');
  expect(metrics()).toContain('20.00');
  expect(metrics()).not.toContain('14.25');
  expect(profitAmount().dataset.money).toBeUndefined();
  mocks.month = {source:oct,refresh:0,ledger:{...oct,currentResult:{profit:null,label:'待补成本'}}};
  await select(oct);
  expect(metrics()).toContain('待补成本');
  expect(profitAmount().dataset.money).toBeUndefined();
  mocks.month.ledger.currentResult={profit:0,label:'本月利润'};
  await select(oct);
  expect(profitAmount().textContent).toMatch(/0\.00$/);
  mocks.month.ledger.currentResult={profit:-31.25,label:'本月利润'};
  await select(oct);
  expect(profitAmount().dataset.money).toBe('negative');
  expect(profitAmount().textContent).toMatch(/-.*31\.25$/);
});
it('uses current coverage for an older month without a stored missing count even before deductions arrive', async () => {
  const selected = { id: 'old', period: '2026-11', status: 'ready', costSummary: { matchedCount: 3 } };
  mocks.scope = { ready: true, context: { selected, store: '627', query: 'ledger=old&store=627' } };
  await render([selected]);
  expect(container.querySelector('.workspace-flow-toggle')).toBeNull();
  const ledger = { ...selected, costSummary: { expectedCount: 3, missingCount: 0 },
    currentResult: { state: 'current', label: '未扣款利润', profit: 0, deductionStatus: 'missing' } };
  mocks.month = { source: selected, refresh: 0, ledger };
  await render([ledger]);
  expect(container.querySelector('.workspace-flow-toggle').getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('.dashboard-metric-grid').textContent).toContain('未扣款利润');
  await act(async () => container.querySelector('.workspace-flow-heading .button').click());
  const url = new URL(container.querySelector('output').textContent, 'http://localhost');
  expect(url.pathname).toBe('/profit');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ ledger: 'old', store: 'all', view: 'detail' });
});

it('reopens a stale ready month when verified costs are missing and stays cautious on errors and month switches', async () => {
  const selected = { id: 'old', period: '2026-11', status: 'ready', costSummary: { missingCount: 0 } };
  mocks.scope = { ready: true, context: { selected } };
  const pending = { ...selected, status: 'cost_pending', costSummary: { expectedCount: 3, missingCount: 1 },
    currentResult: { state: 'pending', label: '待补成本', profit: null } };
  mocks.month = { source: selected, refresh: 0, ledger: pending };
  await render([pending]);
  expect(container.querySelector('.workspace-flow-heading').textContent).toContain('1 条 SKU 待补成本');
  mocks.month = { source: selected, refresh: 0, error: '摘要不可用' };
  await render([selected]);
  expect(container.querySelector('.workspace-flow-step.active').textContent).toContain('核对成本');
  const next = { id: 'next', period: '2026-12', status: 'draft' };
  mocks.scope = { ready: true, context: { selected: next } };
  mocks.month = { source: selected, refresh: 0, ledger: { ...selected, currentResult: { state: 'current', profit: 42 } } };
  await render([next, selected]);
  expect(container.querySelector('.workspace-flow-step.active').textContent).toContain('核对成本');
  mocks.month = { source: next, refresh: 0, ledger: { ...next, costSummary: { expectedCount: 0, missingCount: 0 },
    currentResult: { state: 'current', profit: 0 } } };
  await render([next, selected]);
  expect(container.querySelector('.workspace-flow-step.active').textContent).toContain('核对成本');
});

it('collapses each ready month and reopens steps when costs become pending', async () => {
  const show = async (id, missingCount) => {
    const selected = { id, period: id, status: missingCount ? 'cost_pending' : 'ready', costSummary: { missingCount } };
    mocks.scope = { ready: true, context: { selected, query: 'ledger=' + id }, retry: vi.fn() };
    await render([selected]);
  };
  await show('2026-08', 0);
  const toggle = () => container.querySelector('.workspace-flow-toggle');
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle().click());
  expect(container.querySelector('#completed-flow-steps').hidden).toBe(false);
  await show('2026-09', 0);
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  await show('2026-09', 1);
  expect(toggle()).toBeNull();
  expect(container.querySelector('.workspace-flow-step.active').textContent).toContain('核对成本');
  await show('2026-09', 0);
  expect(container.querySelector('#completed-flow-steps').hidden).toBe(true);
});

it("keeps a ready month out of outstanding tasks when a newer draft exists", async () => {
  await render([
    { id: "old/ready", period: "2026-06", status: "ready", updatedAt: "2026-07-01", costSummary: { missingCount: 0 } },
    { id: "new-draft", period: "2026-09", status: "draft", updatedAt: "2026-10-12" },
  ]);
  expect(container.querySelector(".tasks-panel .widget-count").textContent).toBe("1 项");
  expect(container.querySelector(".tasks-panel").textContent).not.toContain("2026-06");
  await act(async () => container.querySelector('button[aria-label="2026-09 账本待完善：查看台账"]').click());
  expect(container.querySelector("output").textContent).toBe("/ledger?ledger=new-draft");
});

it("counts and exposes all remaining months with their own routes while closed months stay out", async () => {
  await render([
    { id: "aug", period: "2026-08", status: "draft" },
    { id: "june", period: "2026-06", status: "cost_pending", costSummary: { missingCount: 1 } },
    { id: "july", period: "2026-07", status: "cost_pending", costSummary: { missingCount: 2 } },
    { id: "sep", period: "2026-09", status: "draft" },
    { id: "closed", period: "2026-05", status: "finalized" },
    { id: "locked", period: "2026-04", status: "locked" },
  ], [{ id: "C", status: "pending" }]);
  expect(container.querySelector(".tasks-panel .widget-count").textContent).toBe("5 项");
  expect([...container.querySelectorAll(".tasks-panel > .task-list .task-item strong")].map(item => item.textContent)).toEqual(["待确认采集", "2026-06 成本待补", "2026-07 成本待补"]);
  const remaining = container.querySelector(".task-more");
  expect(remaining.open).toBe(false);
  expect(remaining.querySelector("summary").textContent).toBe("查看其余 2 项待办");
  expect([...remaining.querySelectorAll(".task-item strong")].map(item => item.textContent)).toEqual(["2026-08 账本待完善", "2026-09 账本待完善"]);
  remaining.open = true;
  await act(async () => remaining.querySelector('button[aria-label="2026-09 账本待完善：查看台账"]').click());
  expect(container.querySelector("output").textContent).toBe("/ledger?ledger=sep");
});

it("a cost task targets the month that needs costs rather than the latest draft", async () => {
  await render([
    { id: "old-cost", period: "2026-06", status: "cost_pending", costSummary: { missingCount: 3 } },
    { id: "new-draft", period: "2026-09", status: "draft", updatedAt: "2026-10-12" },
  ]);
  expect(container.querySelector(".tasks-panel").textContent).toContain("2026-06 成本待补");
  await act(async () => container.querySelector('button[aria-label="2026-06 成本待补：核对成本"]').click());
  expect(container.querySelector("output").textContent).toBe("/cost-matching?ledger=old-cost");
});

it('opens the missing shop editor for the affected ledger, with old shop filters cleared',async()=>{
  mocks.check = {tasks:[{kind:'deduction',ledgerId:'old/1',period:'2026-11',missingStores:['680']}]};
  await render([{id:'old/1',period:'2026-11',status:'ready'},{id:'later',period:'2026-12',status:'ready'}]);
  expect(container.textContent).toContain('其中 1 个月待补扣款');
  expect(container.textContent).toContain('待补店铺 · 680');
  expect(container.textContent).not.toContain('暂无待办');
  await act(async()=>container.querySelector('button[aria-label="2026-11 扣款未齐：补录扣款"]').click());
  expect(container.querySelector('output').textContent).toBe('/profit?ledger=old%2F1&store=all&missing=0&view=detail&edit=deduction');
});

it.each([true,false])('never shows a false all-clear while checking or after a read error (%s)',async checking=>{
  mocks.checking=checking; mocks.check={error:'unavailable'};
  await render([{id:'L',period:'2026-11',status:'ready'}]);
  expect(container.textContent).not.toMatch(/暂无待办|暂无待处理账本/);
  expect(container.textContent).toContain(checking?'正在核对各月扣款':'扣款待办读取失败');
});
