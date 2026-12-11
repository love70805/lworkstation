// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { MemoryRouter, useSearchParams } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CostMatchingContent } from './CostMatching';
import { costDraftKey } from '../lib/costMatchingDraft';
import { buildErpCostBatchEnvelope } from '../domain/erpCostBatchEnvelope';
import { buildErpCostInboxEnvelope } from '../domain/erpInboxContract';
import { buildCostMatchingHref } from '../lib/profitFilter';
import { erpLedgerVersion } from '../domain/erpLedgerVersion';

const mocks = vi.hoisted(() => ({ snapshot: null, inboxRecords: [], requests: [], notify: vi.fn(), register: vi.fn(), cancel: vi.fn(), controlTask: vi.fn(), latestRequest: vi.fn(), publish: vi.fn(), retry: vi.fn(), switchInbox: vi.fn(), readInbox: vi.fn(), saveManual: vi.fn(), revokeManual: vi.fn() }));
vi.mock('../lib/erpInboxTransport', async importOriginal => ({ ...await importOriginal(), controlErpCollectionTask: mocks.controlTask }));
vi.mock('../data/repositories/profitRepository', async importOriginal => ({ ...await importOriginal(), saveManualCostOverride: mocks.saveManual, revokeManualCostOverride: mocks.revokeManual }));
vi.mock('../hooks/useErpCollectionTasks', () => ({ useErpCollectionTasks: () => ({ tasks: mocks.tasks ?? [], loading: false, error: '', refresh: () => {} }) }));
vi.mock('../hooks/useLatestSalesImport', () => ({ useLatestSalesImport: () => mocks.snapshot }));
vi.mock('dexie-react-hooks', () => ({ useLiveQuery: (query, _deps, initial) => query.toString().includes('listErpCostInbox') ? mocks.inboxRecords : query.toString().includes('listErpCostRequests') ? mocks.requests : query.toString().includes('listErpCostAdoptionStates') ? mocks.guardReceipts : initial }));
vi.mock('../components/UI', async importOriginal => ({ ...await importOriginal(), useToast: () => ({ notify: mocks.notify }) }));
vi.mock('../lib/autoErpRequest', async importOriginal => ({ ...await importOriginal(), ensureAutoErpRequest: mocks.register, cancelAutoErpRequest: mocks.cancel }));
vi.mock('../data/repositories/erpCatalogRepository', () => ({ registerCostCatalogCompanion: vi.fn(async () => {}) }));
vi.mock('../data/database', async importOriginal => {
  const original = await importOriginal();
  return { ...original, getLatestErpCostRequest: mocks.latestRequest, savePublishedErpCostBatch: mocks.publish, processErpCostInboxAdoption: mocks.retry,
    switchLoadedErpCostInbox: (...args) => mocks.switchInbox.getMockImplementation() ? mocks.switchInbox(...args) : original.switchLoadedErpCostInbox(...args),
    getErpCostInbox: (...args) => mocks.readInbox.getMockImplementation() ? mocks.readInbox(...args) : original.getErpCostInbox(...args),
  };
});

let container, root, writeText;
const collectionButton = () => button('开始成本核算') || button('继续成本核算') || button('正在采集成本');
const button = (text, scope = container) => [...scope.querySelectorAll('button')].find(item => item.textContent === text);
function ScopeControls({ nextScopeHref }) {
  const [params, setParams] = useSearchParams();
  return <><input aria-label="测试查询范围" value={params.get('q') ?? ''} onChange={event => { const next = new URLSearchParams(params); next.set('q', event.target.value); setParams(next); }} />{nextScopeHref && <button onClick={()=>setParams(new URL(nextScopeHref,'http://localhost').searchParams)}>测试切换逐店范围</button>}</>;
}
async function render(skcs, status = 'ready', { costs = [], approvals = [], initialEntry = '/', ledgerId = 'L', stores = [], contextStore = 'all', skuIds = [], supplierNumbers = [], nextScopeHref, compact = false, batches = [], procurement } = {}) {
  mocks.snapshot = {
    ledger: { id: ledgerId, workspaceId: 'W', period: '2026-08', status },
    rows: skcs.map((platformSkc, index) => ({ workspaceId: 'W', ledgerId, store: stores[index] ?? '甲', platformSkc, platformSku: skuIds[index] ?? `SKU-${index}`, supplierNumber:supplierNumbers[index], quantity: 1, amount: 10 })),
    costs, approvals, batches,
  };
  await act(async () => root.render(<MemoryRouter initialEntries={[initialEntry]}><ScopeControls nextScopeHref={nextScopeHref} /><CostMatchingContent compact={compact} procurement={procurement} validatedContext={{ workspaceId: 'W', ledgerId, store: contextStore }} /></MemoryRouter>));
}
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  mocks.inboxRecords = [];
  mocks.tasks = [];
  mocks.requests = [];
  mocks.controlTask.mockReset().mockResolvedValue({ task: { status: 'stopped' } });
  mocks.latestRequest.mockReset().mockResolvedValue(null);
  mocks.guardReceipts = undefined;
  mocks.switchInbox.mockReset(); mocks.readInbox.mockReset();
  mocks.saveManual.mockReset().mockResolvedValue({});
  mocks.revokeManual.mockReset().mockResolvedValue({});
  mocks.notify.mockReset(); mocks.publish.mockReset(); mocks.retry.mockReset().mockResolvedValue({ adoption: { state: 'partial', items: [{ canonicalPlatformSku: 'SKU-0', state: 'anomaly_pending' }] } }); mocks.cancel.mockReset().mockResolvedValue(null);
  mocks.register.mockReset().mockImplementation(async input => ({ id: `REG-${input.ledger.id}`, workspaceId: input.ledger.workspaceId, ledgerId: input.ledger.id, ledgerPeriod: input.ledger.period, platformSkcs: input.platformSkcs, expectedSkus: input.expectedSkus }));
  window.shopeersDesktopRuntime = { startErpCollection: vi.fn().mockResolvedValue({ok:true,status:'idle'}), getErpCollection: vi.fn().mockResolvedValue({status:'idle'}) };
  writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
it('renews a rejected stopped task in the displayed scope and starts again on the same click', async () => {
  mocks.tasks=[{workspaceId:'W',ledgerId:'L',requestId:'REG-L',taskId:'T',status:'stopped',ledgerPeriod:'2026-08',ledgerVersion:'[]',batches:[]}];
  await render(['SKC-A']);
  window.shopeersDesktopRuntime.startErpCollection
    .mockResolvedValueOnce({ok:false,code:'ERP_SESSION_CHANGED',error:'登录已变化'})
    .mockResolvedValueOnce({ok:true,status:'running',requestId:'REG-NEW'});
  mocks.register.mockImplementationOnce(async input=>({id:'REG-NEW',...input}));
  await act(async()=>collectionButton().click());
  expect(mocks.register.mock.calls.at(-1)[1].rejectedRequestId).toBe('REG-L');
  expect(mocks.register.mock.calls.at(-1)[0]).toMatchObject({platformSkcs:['SKC-A'],expectedSkus:[{platformSku:'SKU-0',platformSkc:'SKC-A',store:'甲'}]});
  expect(window.shopeersDesktopRuntime.startErpCollection.mock.calls.map(([input])=>input.requestId)).toEqual(['REG-L','REG-NEW']);
  expect(container.textContent).not.toContain('登录已变化');
});

it.each(['completed','invalidated','paused'])('keeps a %s task intact on opening an already priced month',async status=>{
  const task={workspaceId:'W',ledgerId:'L',ledgerPeriod:'2026-08',ledgerVersion:'[]',taskId:'TASK',requestId:'OLD',status,batches:[]};
  mocks.tasks=[task];
  mocks.requests=[{id:'OLD',workspaceId:'W',ledgerId:'L',platformSkcs:['SKC-A'],expectedSkus:[{platformSku:'SKU-0',platformSkc:'SKC-A',store:'甲'}]}];
  const manual={id:'M',workspaceId:'W',ledgerId:'L',platformSku:'SKU-0',status:'approved',currency:'CNY',approvedAmount:0,
    approvedBy:'finance',approvedAt:'2026-08-31T00:00:00Z',reason:'确认',referenceCost:{kind:'manual_override',store:'甲'}};
  await render(['SKC-A'],'ready',{compact:true,approvals:[manual]});
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(mocks.controlTask).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(button('重试连接')).toBeUndefined();
});

it('shows task ownership and connection failures with their own recovery actions',async()=>{
  mocks.register.mockRejectedValueOnce(Object.assign(Error('任务正在采集'),{code:'ERP_TASK_ACTIVE'}));
  await render(['SKC-A'],'ready',{compact:true});
  expect(button('刷新任务状态')).toBeTruthy();
  expect(button('重试连接')).toBeUndefined();
  mocks.register.mockRejectedValueOnce(Error('连接失败'));
  await render(['SKC-A'],'ready',{compact:true,ledgerId:'NEW'});
  await vi.waitFor(()=>expect(button('重试连接')).toBeTruthy());
  expect(button('刷新任务状态')).toBeUndefined();
});

it('discards a late cancellation warning when a newer filter is already priced',async()=>{
  let rejectCancellation;
  mocks.cancel.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{rejectCancellation=reject;}));
  await render(['SKC-A','SKC-B'],'ready',{compact:true});
  const search = container.querySelector('[aria-label="测试查询范围"]');
  await act(async()=>Simulate.change(search,{target:{value:'SKC-B'}}));
  expect(mocks.cancel.mock.calls[0][1].request.id).toBe('REG-L');
  await act(async()=>Simulate.change(search,{target:{value:'nothing'}}));
  await act(async()=>rejectCancellation(Object.assign(Error('任务仍在运行'),{code:'ERP_TASK_ACTIVE'})));
  expect(button('重试连接')).toBeUndefined();
  expect(button('刷新任务状态')).toBeUndefined();
});

function completedCostTask() {
  mocks.latestRequest.mockResolvedValue({id:'OLD'});
  mocks.tasks=[{workspaceId:'W',ledgerId:'L',requestId:'OLD',taskId:'OLD-TASK',status:'cost_complete',catalogMode:'on_demand',ledgerPeriod:'2026-08',ledgerVersion:'[]',batches:[{deliveryId:'OLD-RECEIPT',catalogStatus:'pending'}]}];
  mocks.requests=[{id:'OLD',workspaceId:'W',ledgerId:'L',ledgerPeriod:'2026-08',platformSkcs:['SKC-A','SKC-B'],expectedSkus:[{platformSku:'SKU-0',platformSkc:'SKC-A',store:'甲'},{platformSku:'SKU-1',platformSkc:'SKC-B',store:'甲'}]}];
  mocks.register.mockImplementation(async input=>({id:'FRESH',workspaceId:input.ledger.workspaceId,ledgerId:input.ledger.id,ledgerPeriod:input.ledger.period,platformSkcs:input.platformSkcs,expectedSkus:input.expectedSkus}));
}
it('collects only this procurement file’s unpriced SKU even with another search, sibling SKU and store', async () => {
  completedCostTask();
  const batches=[{id:'import-27',sourceKind:'store_procurement'}];
  const version=erpLedgerVersion(batches);
  mocks.tasks[0].ledgerVersion=version;
  const procurement={version,sources:[{id:'import-27',store:'27',fileName:'27代采.xlsx',skus:['B','C']}]};
  const manual={id:'M',workspaceId:'W',ledgerId:'L',platformSku:'C',status:'approved',currency:'CNY',approvedAmount:0,
    approvedBy:'finance',approvedAt:'2026-08-31T00:00:00Z',reason:'人工确认',referenceCost:{kind:'manual_override',store:'27'}};
  const options={compact:true,batches,procurement,initialEntry:'/?q=other',approvals:[manual],stores:['27','27','27','627'],skuIds:['A','B','C','other']};
  await render(['S','S','T','U'],'ready',options);
  expect(container.querySelector('[aria-label="代采成本核对"]').textContent).toContain('2 个 SKU 中有 1 个缺成本');
  await act(async()=>button('补采本批缺成本（1）').click());
  const dialog=container.querySelector('[role="dialog"]');
  expect(dialog.textContent).toContain('27代采.xlsx');
  expect([...dialog.querySelectorAll('input[type=radio]')].map(input=>input.value)).toEqual(['missing']);
  await act(async()=>button('确认重新获取').click());
  const call=mocks.register.mock.calls.find(([input,opts])=>opts.rejectedRequestId==='OLD' && input.expectedSkus.length===1 && input.expectedSkus[0].platformSku==='B');
  expect(call[0]).toMatchObject({platformSkcs:['S'],expectedSkus:[{store:'27',platformSku:'B',platformSkc:'S'}]});
  expect(window.shopeersDesktopRuntime.startErpCollection).toHaveBeenCalledOnce();
  await render(['S','S','T','U'],'ready',{...options,approvals:[manual,{...manual,id:'M2',platformSku:'B'}]});
  expect(button('补采本批缺成本（1）')).toBeUndefined();
});
it('keeps the narrower retry available after a launch error even when an older paused task exists', async () => {
  completedCostTask();
  const original = mocks.tasks[0];
  original.status = 'partial';
  original.batches = [
    { batchId: 'A', status: 'incomplete', deliveryId: 'WAITING', platformSkcs: ['SKC-A'] },
    { batchId: 'B', status: 'failed', platformSkcs: ['SKC-B'] },
  ];
  mocks.tasks.push({ ...original, taskId: 'HISTORY', requestId: 'HISTORY', status: 'paused', batches: [{ status: 'pending', platformSkcs: ['SKC-A'] }] });
  mocks.controlTask.mockImplementation(async (id, {action}) => {
    if (action === 'stop' && id === original.taskId) mocks.tasks[0] = { ...original, status: 'stopped' };
    return { task: mocks.tasks[0] };
  });
  const start = window.shopeersDesktopRuntime.startErpCollection;
  start.mockResolvedValueOnce({ ok: false, error: '暂未连接' }).mockResolvedValueOnce({ ok: true, status: 'waiting_ack' });
  await render(['SKC-A', 'SKC-B', 'SKC-C']);
  const open = () => act(async () => button('重新获取 ERP 成本').click());
  const choose = scope => act(async () => container.querySelector(`input[name="erp-cost-scope"][value="${scope}"]`).click());
  expect(button('重试未完成项')).toBeUndefined();
  await open();
  const scopes = [...container.querySelectorAll('fieldset label')].map(label => label.textContent);
  expect(scopes).toEqual(['重试本轮未完成项（1 个 SKU）','仅补缺成本（2 个 SKU）','重新采集当前全部（3 个 SKU）']);
  expect(container.querySelector('input[name="erp-cost-scope"]:checked').value).toBe('missing');
  await choose('retry');
  await act(async () => button('取消').click());
  expect(start).not.toHaveBeenCalled(); expect(mocks.controlTask).not.toHaveBeenCalled();
  await open(); await choose('retry');
  await act(async () => button('确认重试').click());
  expect(start).toHaveBeenCalledOnce(); expect(container.textContent).toContain('暂未连接');
  expect(button('确认重试')?.disabled).toBe(false);
  await act(async () => button('确认重试').click());
  expect(start.mock.calls.map(([input]) => input.requestId)).toEqual(['FRESH', 'FRESH']);
  expect(mocks.controlTask).toHaveBeenCalledOnce();
  expect(mocks.register.mock.calls.find(([,deps]) => deps.rejectedRequestId === 'OLD')[0].platformSkcs).toEqual(['SKC-B']);
});
it('defaults to the previous unread SKU when every current price is manual and rejects a changed task identity', async () => {
  completedCostTask();
  const task = mocks.tasks[0];
  Object.assign(task, {status:'partial', batches:[{status:'failed', platformSkcs:['SKC-A']}]});
  const approvals = [{id:'MANUAL',workspaceId:'W',ledgerId:'L',platformSku:'SKU-0',status:'approved',currency:'CNY',approvedAmount:0,
    approvedBy:'finance',approvedAt:'2026-08-31T00:00:00Z',reason:'人工确认',referenceCost:{kind:'manual_override',store:'甲'}}];
  await render(['SKC-A'], 'ready', {approvals});
  await act(async()=>button('重新获取 ERP 成本').click());
  expect(container.querySelector('input[name="erp-cost-scope"]:checked').value).toBe('retry');
  expect(container.querySelector('input[value=missing]')).toBeNull();
  mocks.tasks[0] = { ...task, taskId:'REPLACEMENT' };
  await render(['SKC-A'], 'ready', {approvals});
  expect(button('确认重试').disabled).toBe(true);
  expect(window.shopeersDesktopRuntime.startErpCollection).not.toHaveBeenCalled();
});
it('confirms the displayed filtered scope before replacing a completed task and never repins stale task state', async () => {
  completedCostTask();await render(['SKC-A','SKC-B'],'ready',{initialEntry:'/?q=SKU-1'});
  expect(button('成本已采集')).toBeUndefined();
  await act(async()=>button('重新获取 ERP 成本').click());
  const dialog=container.querySelector('[role="dialog"]');
  expect(dialog.textContent).toContain('2026-08');expect(dialog.textContent).toContain('1 个 SKC / 1 个 SKU');expect(dialog.textContent).toContain('商品 SKC：SKC-B');
  expect(mocks.controlTask).not.toHaveBeenCalled();expect(window.shopeersDesktopRuntime.startErpCollection).not.toHaveBeenCalled();
  const confirm=button('确认重新获取');await act(async()=>{confirm.click();confirm.click();});
  expect(mocks.controlTask).toHaveBeenCalledExactlyOnceWith('OLD-TASK',expect.objectContaining({workspaceId:'W',requestId:'OLD',action:'stop'}));
  const registration=mocks.register.mock.calls.find(([,deps])=>deps.rejectedRequestId==='OLD');
  expect(registration[0]).toMatchObject({platformSkcs:['SKC-B'],expectedSkus:[{platformSku:'SKU-1',platformSkc:'SKC-B',store:'甲'}]});
  expect(window.shopeersDesktopRuntime.startErpCollection).toHaveBeenCalledExactlyOnceWith({workspaceId:'W',ledgerId:'L',requestId:'FRESH',mode:'cost',retryFailed:true});
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(button('成本已采集')).toBeUndefined();
});
it('keeps every SKU when parent SKCs differ only by canonical casing in the recollection scope', async () => {
  completedCostTask();await render(['skc-a','SKC-A']);
  await act(async()=>button('重新获取 ERP 成本').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('1 个 SKC / 2 个 SKU');
  await act(async()=>button('确认重新获取').click());
  const [scope]=mocks.register.mock.calls.find(([,deps])=>deps.rejectedRequestId==='OLD');
  expect(scope.expectedSkus).toHaveLength(2);
});
it.each(['filter','import'])('rejects an open recollection confirmation when the %s scope changes', async change => {
  completedCostTask();await render(['SKC-A','SKC-B']);
  await act(async()=>button('重新获取 ERP 成本').click());
  if(change==='filter') await act(async()=>Simulate.change(container.querySelector('[aria-label="测试查询范围"]'),{target:{value:'SKU-1'}}));
  else {
    mocks.snapshot.batches=[{id:'FRESH-IMPORT',importedAt:'2026-08-20T00:00:00Z'}];
    await act(async()=>root.render(<MemoryRouter><ScopeControls /><CostMatchingContent validatedContext={{workspaceId:'W',ledgerId:'L',store:'all'}} /></MemoryRouter>));
  }
  expect(button('确认重新获取').disabled).toBe(true);
  const stopsBeforeClick=mocks.controlTask.mock.calls.length; // Import invalidation may independently stop its old scope.
  await act(async()=>button('确认重新获取').click());
  expect(mocks.controlTask).toHaveBeenCalledTimes(stopsBeforeClick);expect(window.shopeersDesktopRuntime.startErpCollection).not.toHaveBeenCalled();
  expect(container.querySelector('[role="dialog"]').textContent).toContain('已变化');
});
it('retries a failed recollection launch with the same new request and preserves the old receipt', async () => {
  completedCostTask();await render(['SKC-A','SKC-B']);
  window.shopeersDesktopRuntime.startErpCollection.mockResolvedValueOnce({ok:false,error:'连接尚未恢复'}).mockResolvedValue({ok:true,requestId:'FRESH',status:'waiting_ack'});
  await act(async()=>button('重新获取 ERP 成本').click());
  await act(async()=>button('确认重新获取').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('连接尚未恢复');
  await act(async()=>button('确认重新获取').click());
  expect(mocks.controlTask).toHaveBeenCalledOnce();
  expect(window.shopeersDesktopRuntime.startErpCollection.mock.calls.map(([input])=>input.requestId)).toEqual(['FRESH','FRESH']);
  expect(mocks.tasks[0].batches[0].deliveryId).toBe('OLD-RECEIPT');
});
it('blocks another recollection until the newly started task snapshot supplies a stoppable identity', async () => {
  completedCostTask();await render(['SKC-A','SKC-B']);
  await act(async()=>button('重新获取 ERP 成本').click());
  await act(async()=>button('确认重新获取').click());
  expect(button('重新获取 ERP 成本').disabled).toBe(true);
  await act(async()=>button('重新获取 ERP 成本').click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(window.shopeersDesktopRuntime.startErpCollection).toHaveBeenCalledOnce();
  expect(mocks.controlTask).toHaveBeenCalledOnce();
  mocks.tasks.unshift({...mocks.tasks[0],taskId:'FRESH-TASK',requestId:'FRESH',status:'running',runnerId:'FRESH-RUNNER',batches:[{status:'running'}]});
  mocks.requests.unshift({...mocks.requests[0],id:'FRESH'});
  await act(async()=>root.render(<MemoryRouter><ScopeControls /><CostMatchingContent validatedContext={{workspaceId:'W',ledgerId:'L',store:'all'}} /></MemoryRouter>));
  expect(button('重新获取 ERP 成本').disabled).toBe(false);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  delete window.shopeersDesktopRuntime; vi.restoreAllMocks(); vi.unstubAllGlobals(); delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});
it.each([
  { skcs: [' 001234567890123456789 '], expected: '001234567890123456789', count: 1 },
  { skcs: ['SKC-Z', 'SKC-A', 'skc-z', ' SKC-A '], expected: 'SKC-Z\nSKC-A', count: 2 },
])('registers the actual single/multiple scope without legacy copy actions: $expected', async ({ skcs, expected, count }) => {
  await render(skcs);
  expect(mocks.register.mock.calls.at(-1)[0].platformSkcs).toEqual(expected.split('\n'));
  expect(button(`复制 ${count} 个平台 SKC`)).toBeUndefined();
  expect(button('下载成本导入模板')).toBeUndefined();
  expect(collectionButton().disabled).toBe(false);
});
it('registers the selected store using exactly the displayed SKCs and expected SKUs while preserving the full ledger', async () => {
  await render(['SKC-A', 'SKC-B'], 'ready', { ledgerId: 'FULL-SCOPE', stores: ['甲', '乙'], contextStore: '甲' });
  expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({
    platformSkcs: ['SKC-A'],
    expectedSkus: [{ platformSku: 'SKU-0', platformSkc: 'SKC-A', store: '甲' }],
  }), expect.any(Object));
  expect(container.textContent).toContain('当前查看平台 SKU1');
  expect(collectionButton().disabled).toBe(false);
  expect(mocks.snapshot.rows).toHaveLength(2);
});

it('keeps same-number store exclusions in actual ERP registration and recalculates when only the store scope changes', async () => {
  const scope = store => buildCostMatchingHref({ledgerId:'STORE-SCOPE',workspaceId:'W',supplierSelection:['A-KPX'],supplierStoreSelection:[{store,supplierNumber:'A-KPX'}]});
  await render(['SKC-A','SKC-B'],'ready',{ledgerId:'STORE-SCOPE',stores:['甲','乙'],supplierNumbers:['A-KPX','A-KPX'],initialEntry:scope('乙'),nextScopeHref:scope('甲')});
  expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({platformSkcs:['SKC-B'],expectedSkus:[{platformSku:'SKU-1',platformSkc:'SKC-B',store:'乙'}]}),expect.any(Object));
  mocks.register.mockClear();
  await act(async()=>button('测试切换逐店范围').click());
  await act(async()=>new Promise(resolve=>setTimeout(resolve,350)));
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({platformSkcs:['SKC-A'],expectedSkus:[{platformSku:'SKU-0',platformSkc:'SKC-A',store:'甲'}]}),expect.any(Object));
  expect(collectionButton().disabled).toBe(false);
  expect(mocks.snapshot.rows).toHaveLength(2);
});

it('keeps the running task scope when display search changes or missing-cost rows shrink', async () => {
  const request = { id: 'ACTIVE', workspaceId: 'W', ledgerId: 'TASK-L', ledgerPeriod: '2026-08', ledgerVersion: '[]', platformSkcs: ['SKC-A', 'SKC-B'], expectedSkus: [{ platformSku: 'SKU-0', platformSkc: 'SKC-A', store: '甲' }, { platformSku: 'SKU-1', platformSkc: 'SKC-B', store: '甲' }] };
  mocks.requests = [request];
  mocks.tasks = [{ taskId: 'TASK', requestId: request.id, workspaceId: 'W', ledgerId: 'TASK-L', ledgerPeriod: request.ledgerPeriod, ledgerVersion: '[]', status: 'running', requestSnapshot: request, batches: [], createdAt: new Date().toISOString() }];
  await render(['SKC-A', 'SKC-B'], 'ready', { ledgerId: 'TASK-L' });
  await act(async () => Simulate.change(container.querySelector('[aria-label="测试查询范围"]'), { target: { value: 'SKC-B' } }));
  await act(async () => new Promise(resolve => setTimeout(resolve, 350)));
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(container.textContent).toContain('查看筛选不改变此任务');
  expect(collectionButton().disabled).toBe(false);
});

it('cancels the old scope immediately and registers only the final query after rapid typing', async () => {
  await render(['SKC-A', 'SKC-B'], 'ready', { ledgerId: 'TYPING-SCOPE' });
  mocks.register.mockClear(); mocks.cancel.mockClear();
  const changeQuery = async value => act(async () => Simulate.change(container.querySelector('[aria-label="测试查询范围"]'), { target: { value } }));
  await changeQuery('SKC-A');
  expect(mocks.cancel).toHaveBeenCalledOnce();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(collectionButton().disabled).toBe(true);
  await changeQuery('SKC');
  await changeQuery('SKC-B');
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.cancel).toHaveBeenCalledOnce();
  await act(async () => new Promise(resolve => setTimeout(resolve, 350)));
  expect(mocks.register).toHaveBeenCalledOnce();
  expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({ platformSkcs: ['SKC-B'], expectedSkus: [{ platformSku: 'SKU-1', platformSkc: 'SKC-B', store: '甲' }] }), expect.any(Object));
  expect(collectionButton().disabled).toBe(false);
  expect(collectionButton().disabled).toBe(false);
  await changeQuery('empty-range');
  expect(mocks.cancel).toHaveBeenCalledTimes(2);
  await act(async () => new Promise(resolve => setTimeout(resolve, 350)));
  expect(mocks.register).toHaveBeenCalledOnce();
  expect(collectionButton().disabled).toBe(true);
  expect(mocks.snapshot.rows).toHaveLength(2);
});

it('does not cancel another month request when navigating while its background task continues', async () => {
  await render(['SKC-A'], 'ready', { ledgerId: 'BACKGROUND-MONTH' });
  mocks.cancel.mockClear();
  await render(['SKC-B'], 'ready', { ledgerId: 'VIEWED-MONTH' });
  await act(async () => new Promise(resolve => setTimeout(resolve, 350)));
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(mocks.register.mock.calls.at(-1)[0].ledger.id).toBe('VIEWED-MONTH');
});

it('does not guess a SKU parent by filtering away conflicting ledger rows', async () => {
  const costs=[{platformSku:'SAME-SKU',platformSkc:'SKC-A',unitCost:5,resolutionStatus:'resolved',purchaseRecords:[{recordId:'R',purchaseDate:'2026-08-01',quantity:1,unitPrice:5}],selectedRecordIds:['R']}];
  await render(['SKC-A', 'SKC-B'], 'ready', { ledgerId: 'CONFLICT-SCOPE', stores: ['甲', '乙'], contextStore: '甲', skuIds: ['SAME-SKU', 'SAME-SKU'],costs });
  expect(container.textContent).toContain('当前 SKU 在完整台账中对应多个平台 SKC');
  expect(mocks.register).not.toHaveBeenCalled();
  expect(collectionButton().disabled).toBe(true);
  expect(mocks.snapshot.rows).toHaveLength(2);
  expect(container.querySelector('.match-stat.match-success').textContent).toContain('当前有效成本0');
  expect(container.textContent).toContain('归属待核对');
  expect(button('逐项更正')).toBeUndefined();
  await act(async()=>button('详情').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('对应多个平台 SKC');
  expect(button('人工更正')).toBeUndefined();
});

it('saves the selected SKU and closes without opening a correction queue',async()=>{
  await render(['SKC-A','SKC-X','SKC-Y','SKC-Z'],'ready',{ledgerId:'NEXT-IDENTITY',skuIds:['A','B','B','C']});
  await act(async()=>button('人工更正').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('甲 · A');
  await act(async()=>Simulate.change(container.querySelector('#manual-cost-value'),{target:{value:'0'}}));
  expect(button('保存并下一项')).toBeUndefined();
  await act(async()=>button('保存更正').click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(mocks.saveManual).toHaveBeenCalledExactlyOnceWith({ledgerId:'NEXT-IDENTITY',store:'甲',platformSku:'A',unitCost:'0',reason:'人工输入单件成本并确认更正'});
});

it('stops new amount edits when an open correction receives a conflicting identity',async()=>{
  await render(['SKC-A'],'ready',{ledgerId:'OPEN-IDENTITY',skuIds:['A']});
  await act(async()=>button('人工更正').click());
  expect(container.querySelector('#manual-cost-value')).not.toBeNull();
  await render(['SKC-A','SKC-B'],'ready',{ledgerId:'OPEN-IDENTITY',skuIds:['A','A']});
  expect(container.querySelector('#manual-cost-value')).toBeNull();
  expect(container.querySelector('[role="dialog"]').textContent).toContain('对应多个平台 SKC');
  expect(button('保存更正')).toBeUndefined();
  expect(mocks.saveManual).not.toHaveBeenCalled();
});

it('retains revocation of an existing manual zero while a parent conflict blocks new amounts',async()=>{
  const ledgerId='REVOKE-IDENTITY',approval={id:'M',workspaceId:'W',ledgerId,platformSku:'A',status:'approved',currency:'CNY',approvedAmount:0,approvedBy:'finance',approvedAt:'2026-08-31T00:00:00Z',reason:'人工输入单件成本并确认更正',referenceCost:{kind:'manual_override',store:'甲'}};
  await render(['SKC-A','SKC-B'],'ready',{ledgerId,skuIds:['A','A'],approvals:[approval]});
  await act(async()=>button('详情').click());
  expect(container.querySelector('#manual-cost-value')).toBeNull();
  expect(button('保存更正')).toBeUndefined();
  await act(async()=>button('撤销当前更正').click());
  expect(mocks.revokeManual).toHaveBeenCalledExactlyOnceWith({ledgerId,approvalId:'M'});
  expect(mocks.saveManual).not.toHaveBeenCalled();
});

it('ignores a late registration acknowledgement from the previous search range', async () => {
  let finishPrevious;
  mocks.register.mockImplementationOnce(input => new Promise(resolve => { finishPrevious = () => resolve({ id: 'STALE-REQUEST', ...input.ledger }); }));
  await render(['SKC-A', 'SKC-B'], 'ready', { ledgerId: 'ACK-SCOPE' });
  const previousIsCurrent = mocks.register.mock.calls[0][1].isCurrent;
  expect(collectionButton().disabled).toBe(true);
  await act(async () => Simulate.change(container.querySelector('[aria-label="测试查询范围"]'), { target: { value: 'SKC-B' } }));
  expect(previousIsCurrent()).toBe(false);
  await act(async () => finishPrevious());
  expect(collectionButton().disabled).toBe(true);
  await act(async () => new Promise(resolve => setTimeout(resolve, 350)));
  expect(collectionButton().disabled).toBe(false);
  expect(mocks.register.mock.calls.at(-1)[0].expectedSkus).toEqual([{ platformSku: 'SKU-1', platformSkc: 'SKC-B', store: '甲' }]);
});
it.each(['finalized','locked'])('allows cost collection and edits on a legacy %s month',async status=>{
  await render(['SKC-1'],status);expect(button('账本已定稿')).toBeUndefined();
  expect(collectionButton().disabled).toBe(false);
  await act(async()=>button('手动导入').click());expect(container.querySelector('.cost-manual-textarea').disabled).toBe(false);expect(button('导入成本文件').disabled).toBe(false);expect(mocks.register).toHaveBeenCalled();
});
const formalCost = {
  id: 'COST-1', platformSku: 'SKU-0', platformSkc: 'SKC-1', warehouseSku: 'WH-1', unitCost: 10,
  publishedAt: '2026-09-01T00:00:00Z', resolutionStatus: 'resolved', evidenceComplete: true,
  selectedRecordIds: ['P-1'], purchaseRecords: [{ recordId: 'P-1', warehouseSku: 'WH-1', purchaseDate: '2026-08-10', quantity: 1, unitPrice: 10, eligible: true }],
};
it('keeps completed cost counts in history while the ledger is still loading adoption receipts', async () => {
  completedCostTask();
  window.shopeersDesktopRuntime.requestInbox = vi.fn();
  mocks.guardReceipts = { workspaceId: 'previous-workspace', rows: [] };
  await render(['SKC-A'],'ready',{compact:true});
  expect(container.querySelector('#erp-cost-history-toggle').checked).toBe(false);
  expect(container.querySelector('#erp-cost-history')).toBeNull();
  expect(container.querySelector('#erp-collection-progress')).toBeNull();
});

it('places one secondary recollection action beside the completed scope and opens confirmation', async () => {
  completedCostTask();
  mocks.inboxRecords = [{ id:'IN-1',workspaceId:'W',ledgerId:'L',requestId:'OLD',deliveryId:'OLD-RECEIPT',status:'applied',appliedBatchId:'B-1' }];
  await render(['SKC-A'],'ready',{compact:true,costs:[{...formalCost,ledgerId:'L',platformSkc:'SKC-A'}]});
  const actions = [...container.querySelectorAll('button')].filter(node=>node.textContent==='重新获取 ERP 成本');
  expect(actions).toHaveLength(1);
  expect(actions[0].closest('.profit-collection-toolbar')).toBeTruthy();
  expect(container.querySelector('#erp-collection-progress')).toBeNull();
  await act(async () => container.querySelector('#erp-cost-history-toggle').click());
  const history = container.querySelector('#erp-cost-history');
  expect(history.textContent).toContain('本次 2 款 / 2 个 SKU');
  expect(history.textContent).toContain('店铺 甲');
  await act(async () => history.querySelector('.cost-history-entry').click());
  expect(history.textContent).toContain('原任务范围');
  expect(history.querySelector('.page-actions')).toBeNull();
  await act(async()=>actions[0].click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('重新获取 ERP 成本');
  expect(window.shopeersDesktopRuntime.startErpCollection).not.toHaveBeenCalled();
});

it('shows every cost record for the ledger across store changes and removes the whole list when hidden', async () => {
  completedCostTask();
  const old = mocks.tasks[0];
  mocks.tasks.push(
    {...old, taskId:'OTHER', requestId:'OTHER', expectedSkus:[{platformSkc:'SKC-B',platformSku:'B-2',store:'乙'}]},
    {...old, taskId:'LEGACY', requestId:'LEGACY'},
    {...old, taskId:'CATALOG', requestId:'CATALOG', runMode:'catalog', batches:[]},
  );
  const options = {compact:true, stores:['甲','乙'], contextStore:'甲'};
  await render(['SKC-A','SKC-B'],'ready',options);
  const toggle = () => container.querySelector('#erp-cost-history-toggle');
  const shops = () => [...container.querySelectorAll('.cost-history-entry strong')].map(el=>el.textContent);
  expect(shops()).toEqual([]);
  await act(async () => toggle().click());
  expect(shops()).toEqual(['店铺 甲','店铺 乙','店铺未记录']);
  await render(['SKC-A','SKC-B'],'ready',{...options,contextStore:'乙'});
  expect(container.querySelector('.profit-collection-scope').textContent).toContain('店铺：乙');
  expect(shops()).toEqual(['店铺 甲','店铺 乙','店铺未记录']);
  await act(async () => root.render(null));
  await render(['SKC-A','SKC-B'],'ready',options);
  expect(toggle().checked).toBe(true);
  await act(async () => container.querySelector('.cost-history-entry').click());
  await act(async () => toggle().click());
  expect(container.querySelector('#erp-cost-history')).toBeNull();
  expect(container.textContent).not.toContain('本次成本采集结果');
  await act(async () => root.render(null));
  await render(['SKC-A','SKC-B'],'ready',options);
  expect(toggle().checked).toBe(false);
});

it('keeps live collection controls reachable in both views and lists the live run once', async () => {
  completedCostTask();
  Object.assign(mocks.tasks[0], {status:'running',runMode:'cost',runnerId:'runner',batches:[{status:'running',platformSkcs:['SKC-A']}]});
  await render(['SKC-A'],'ready',{compact:true});
  const progress = container.querySelector('#erp-collection-progress');
  expect(progress).toBeTruthy();
  expect(container.querySelector('#erp-cost-history')).toBeNull();
  await act(async () => container.querySelector('#erp-cost-history-toggle').click());
  const rows = container.querySelectorAll('.cost-history-entry');
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('查看当前进度');
  await act(async () => rows[0].click());
  expect(document.activeElement).toBe(progress);
  expect(container.querySelectorAll('.erp-collection-progress')).toHaveLength(1);
});

it('keeps the history switch usable for a ledger with no remaining sales', async () => {
  await render([],'ready',{compact:true});
  expect(container.querySelector('#erp-cost-history')).toBeNull();
  await act(async () => container.querySelector('#erp-cost-history-toggle').click());
  expect(container.querySelector('#erp-cost-history').textContent).toContain('本账本暂无成本采集记录');
});

it('continues an unstarted whole-ledger task with only the still-unpriced SKU, even on the all-products view', async () => {
  completedCostTask();
  Object.assign(mocks.tasks[0], {status:'paused', batches:[{status:'pending',platformSkcs:['SKC-A','SKC-B']}]});
  await render(['SKC-A','SKC-B'],'ready',{costs:[{...formalCost,platformSkc:'SKC-A'}]});
  await act(async()=>collectionButton().click());
  expect(mocks.controlTask).toHaveBeenCalledExactlyOnceWith('OLD-TASK', expect.objectContaining({action:'stop',requestId:'OLD'}));
  const [input]=mocks.register.mock.calls.find(([,options])=>options.rejectedRequestId==='OLD');
  expect(input.platformSkcs).toEqual(['SKC-B']);
  expect(input.expectedSkus.map(r=>r.platformSku)).toEqual(['SKU-1']);
  expect(window.shopeersDesktopRuntime.startErpCollection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({requestId:'FRESH'}));
});
it('drains an existing staged return before starting any narrower ERP query', async () => {
  completedCostTask();
  Object.assign(mocks.tasks[0], {status:'paused',batches:[{status:'collected',platformSkcs:['SKC-A'],resultDeliveryId:'QUEUED'},
    {status:'pending',platformSkcs:['SKC-B']}]});
  await render(['SKC-A','SKC-B'],'ready',{costs:[{...formalCost,platformSkc:'SKC-A'}]});
  await act(async()=>collectionButton().click());
  expect(window.shopeersDesktopRuntime.startErpCollection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({requestId:'OLD',deliveryOnly:true}));
  expect(mocks.controlTask).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
});
function incomingFixture(ledgerId) {
  const request = { id: `REQ-${ledgerId}`, workspaceId: 'W', ledgerId, ledgerPeriod: '2026-08', platformSkcs: ['SKC-1'], expectedSkus: [{ platformSku: 'SKU-0', platformSkc: 'SKC-1' }] };
  const batch = buildErpCostBatchEnvelope({ batchId: `B-${ledgerId}`, workspaceId: 'W', ledgerId, requestId: request.id, platformSkcs: request.platformSkcs, expectedSkus: request.expectedSkus,
    generatedAt: '2026-09-01T00:00:00Z', results: [{ warehouseSku: 'WH-1', mappings: request.expectedSkus, unitCost: 10 }],
    warehouseEvidence: [{ warehouseSku: 'WH-1', evidenceComplete: true, purchaseRecords: [{ recordId: 'P-1', purchaseDate: '2026-08-10', quantity: 1, unitPrice: 10 }] }],
  });
  return { request, inbox: { id: `INBOX-${ledgerId}`, workspaceId: 'W', ledgerId, requestId: request.id, batchId: batch.batchId, status: 'pending', envelope: buildErpCostInboxEnvelope({ batch, deliveryId: `D-${ledgerId}`, sentAt: batch.generatedAt }) } };
}
function exceptionReceipt(ledgerId, number, platformSku, records) {
  const request = { id: `REQ-${ledgerId}-${number}`, workspaceId: 'W', ledgerId, ledgerPeriod: '2026-08', platformSkcs: ['SKC-1'], expectedSkus: [{ platformSku, platformSkc: 'SKC-1' }] };
  const batch = buildErpCostBatchEnvelope({ batchId: `B-${ledgerId}-${number}`, workspaceId: 'W', ledgerId, requestId: request.id, platformSkcs: request.platformSkcs, expectedSkus: request.expectedSkus,
    generatedAt: `2026-09-0${number}T00:00:00Z`, results: [{ warehouseSku: `WH-${number}`, mappings: request.expectedSkus, previewUnitCost: 1 }],
    warehouseEvidence: [{ warehouseSku: `WH-${number}`, evidenceComplete: true, purchaseRecords: records }],
  });
  return { request, inbox: { id: `INBOX-${ledgerId}-${number}`, workspaceId: 'W', ledgerId, requestId: request.id, batchId: batch.batchId, status: 'pending', receivedAt: batch.generatedAt,
    envelope: buildErpCostInboxEnvelope({ batch, deliveryId: `D-${ledgerId}-${number}`, sentAt: batch.generatedAt }),
    adoption: { version: 'erp-auto-adoption@1', state: 'partial', summary: { adoptedCount: 0, remainingCount: 1, anomalyCount: 1 }, items: [{ platformSku, canonicalPlatformSku: platformSku, state: 'anomaly_pending' }] },
  } };
}
it.each([false,true])('shows the price entry only after this round and its local evaluation finish (compact %s)', async compact => {
  const ledgerId = 'REVIEW-AFTER-ROUND';
  const { request, inbox } = exceptionReceipt(ledgerId, 1, 'SKU-0', [{recordId:'ONE',purchaseDate:'2026-08-10',quantity:1,unitPrice:1}]);
  const draw = () => render(['SKC-1'],'ready',{ledgerId,compact});
  const hidden = () => {
    expect(button('核对价格异常')).toBeUndefined();
    expect(button('查看暂存异常')).toBeUndefined();
    expect(button('补录缺失成本')).toBeUndefined();
  };
  mocks.requests = [request];
  await draw(); hidden();
  const batch = {batchId:'B',platformSkcs:['SKC-1'],status:'running'};
  const task = {workspaceId:'W',ledgerId,ledgerPeriod:'2026-08',requestId:request.id,taskId:'T',status:'running',batches:[batch]};
  mocks.tasks = [task];
  mocks.inboxRecords = [{...inbox,requestId:'OLD',deliveryId:'OLD'}];
  await draw(); hidden();
  task.status = 'partial';
  Object.assign(batch,{status:'incomplete',deliveryId:'D'});
  await draw(); hidden();
  mocks.inboxRecords = [{...inbox,deliveryId:'D',adoptionPending:true}];
  await draw(); hidden();
  mocks.inboxRecords = [{...inbox,deliveryId:'D',adoptionFailure:{message:'保存失败'}}];
  await draw(); hidden();
  mocks.inboxRecords = [{...inbox,deliveryId:'D'}];
  await draw(); expect(button('核对价格异常')).toBeDefined();
  await act(async()=>button('核对价格异常').click());
  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  mocks.tasks = [{...task,status:'ready',batches:[{status:'pending',platformSkcs:['SKC-1']}]}];
  await draw(); hidden(); expect(container.querySelector('[role="dialog"]')).toBeNull();
  mocks.tasks = [];
  await draw(); expect(button('核对价格异常')).toBeDefined();
});

it('warns about the unfinished round and its remaining SKCs before a confirmed replacement', async () => {
  completedCostTask();
  Object.assign(mocks.tasks[0], {status:'paused',batches:[{deliveryId:'D',status:'delivered',platformSkcs:['SKC-A']},{status:'pending',platformSkcs:['SKC-B']}]});
  await render(['SKC-A','SKC-B']);
  await act(async()=>button('重新获取 ERP 成本').click());
  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog.textContent).toContain('2026-08 采集任务尚未完成，还有 1 个 SKC 未送达');
  expect(dialog.textContent).toContain('确认重新获取会结束原任务');
  await act(async()=>button('取消',dialog).click());
  expect(mocks.controlTask).not.toHaveBeenCalled();
  expect(window.shopeersDesktopRuntime.startErpCollection).not.toHaveBeenCalled();
});

it('keeps manual editing and purchase confirmation alongside evidence in one dialog', async () => {
  const ledgerId = 'SINGLE-PRICE-DIALOG', { request, inbox } = exceptionReceipt(ledgerId, 1, 'SKU-0', [{ recordId: 'ONE', purchaseDate: '2026-08-10', quantity: 10, unitPrice: 1 }]);
  mocks.requests = [request]; mocks.inboxRecords = [{ ...inbox, status: 'loaded' }];
  mocks.switchInbox.mockResolvedValue({});
  await render(['SKC-1'], 'cost_pending', { ledgerId });
  await act(async () => button('查看证据').click());
  expect(container.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
  await act(async () => Simulate.change(container.querySelector('#manual-cost-value'), { target: { value: '9.3' } }));
  expect(container.querySelector('.cost-correction-evidence')).toBeNull();
  expect(container.querySelector('#manual-cost-value').value).toBe('9.3');
  expect(container.querySelector('.cost-detail-evidence').textContent).toContain('¥1.00');
  expect(button('确认采购价正确')).toBeDefined();
  expect(button('确认本 SKU 全部真实采购价')).toBeUndefined();
  expect(mocks.retry).not.toHaveBeenCalled();
  expect(mocks.saveManual).not.toHaveBeenCalled();
});

it('confirms the existing purchase prices in the same dialog without transcribing a manual cost', async () => {
  const ledgerId = 'INLINE-PRICE-CONFIRM';
  const records = [1.2, 1.6, 1.1].map((unitPrice, i) => ({ recordId: `RECENT-${i}`, purchaseDate: `2026-08-${20 + i}`, quantity: i + 1, unitPrice }));
  const history = Array.from({ length: 6 }, (_, i) => ({ recordId: `OLD-${i}`, purchaseDate: `2026-08-0${i + 1}`, quantity: 1, unitPrice: 10 }));
  const { request, inbox } = exceptionReceipt(ledgerId, 1, 'SKU-0', [...history, ...records]);
  mocks.requests = [request]; mocks.inboxRecords = [inbox];
  await render(['SKC-1'], 'cost_pending', { ledgerId });
  await act(async () => button('查看证据').click());
  const dialog = container.querySelector('[role="dialog"]');
  const evidence = dialog.querySelector('.purchase-review');
  expect(evidence.querySelectorAll('.purchase-review-reason')).toHaveLength(3);
  expect(evidence.textContent).toContain('最近的合格采购（3 笔）');
  mocks.retry.mockRejectedValueOnce(new Error('保存暂不可用'));
  await act(async () => button('确认采购价正确').click());
  expect(dialog.querySelector('[role="alert"]').textContent).toBe('保存暂不可用');
  mocks.retry.mockResolvedValueOnce({ adoption: { state: 'applied', items: [{ canonicalPlatformSku: 'SKU-0', state: 'adopted' }] } });
  await act(async () => button('确认采购价正确').click());
  const write = mocks.retry.mock.lastCall[0];
  expect(write.inboxId).toBe(inbox.id);
  expect(write.resolutions.map(item => [item.recordId, item.originalUnitPrice, item.resolvedUnitPrice]).sort()).toEqual(records.map(item => [item.recordId, item.unitPrice, item.unitPrice]).sort());
  expect(write.resolutions.every(item => item.action === 'confirm_true_price')).toBe(true);
  expect(mocks.saveManual).not.toHaveBeenCalled();
  expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(container.querySelector('[role="dialog"]')).toBe(dialog);
  expect(dialog.querySelector('[role="alert"]')).toBeNull();
});

it('keeps zero-price evidence on the explicit manual path', async () => {
  const ledgerId = 'ZERO-PRICE-CONFIRM', { request, inbox } = exceptionReceipt(ledgerId, 1, 'SKU-0', [{ recordId: 'ZERO', purchaseDate: '2026-08-10', quantity: 2, unitPrice: 0 }]);
  mocks.requests = [request]; mocks.inboxRecords = [inbox];
  await render(['SKC-1'], 'cost_pending', { ledgerId });
  await act(async () => button('查看证据').click());
  expect(button('确认采购价正确')).toBeUndefined();
  expect(container.querySelector('#manual-cost-value')).not.toBeNull();
  expect(mocks.retry).not.toHaveBeenCalled();
});

it('reads original procurement from an unloaded receipt without creating a cost draft or silently adopting it', async () => {
  const ledgerId = 'DIRECT-CONFIRM', { request, inbox } = exceptionReceipt(ledgerId, 1, 'SKU-0', [{ recordId: 'ONE', purchaseDate: '2026-08-10', quantity: 10, unitPrice: 1 }]);
  mocks.requests = [request]; mocks.inboxRecords = [inbox];
  await render(['SKC-1'], 'cost_pending', { ledgerId });
  await act(async () => button('查看证据').click());
  expect(container.textContent).not.toContain('载入此批采购证据');
  expect(container.querySelector('.cost-detail-evidence').textContent).toContain('¥1.00');
  expect(mocks.switchInbox).not.toHaveBeenCalled();
  expect(localStorage.getItem(costDraftKey(ledgerId))).toBeNull();
  expect(mocks.saveManual).not.toHaveBeenCalled();
  expect(mocks.retry).not.toHaveBeenCalled();
});





it('binds separately opened SKU details to their own receipts without a next-item queue', async () => {
  const ledgerId = 'NEXT-RECEIPT';
  const first = exceptionReceipt(ledgerId, 1, 'SKU-0', [{ recordId: 'ONE', purchaseDate: '2026-08-10', quantity: 10, unitPrice: 1 }]);
  const records = [...Array.from({ length: 6 }, (_, i) => ({ recordId: `OLD-${i}`, purchaseDate: `2026-07-0${i + 1}`, quantity: 10, unitPrice: 2.3 })),
    ...[1, 2, 3].map(i => ({ recordId: `LOW-${i}`, purchaseDate: `2026-08-0${i}`, quantity: 10, unitPrice: 1.55 }))];
  const second = exceptionReceipt(ledgerId, 2, 'SKU-2', records);
  mocks.requests = [first.request, second.request]; mocks.inboxRecords = [first.inbox, second.inbox];
  await render(['SKC-1', 'SKC-1', 'SKC-1'], 'cost_pending', { ledgerId, costs: [{ ...formalCost, platformSku: 'SKU-1' }] });
  await act(async () => container.querySelector('.erp-review-panel .erp-review-sku button:last-child').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('甲 · SKU-0');
  await act(async () => {
    Simulate.change(container.querySelector('#manual-cost-value'), { target: { value: '0' } });
  });
  await act(async () => button('保存更正').click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => container.querySelector('[aria-label="甲 · SKU-2 · 直接人工更正"]').click());
  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog.textContent).toContain('甲 · SKU-2');
  expect(dialog.textContent).toContain('近期采购价格相比历史下降');
  expect(dialog.textContent).toContain('仓库 SKU WH-2');
  expect(dialog.textContent).toContain('¥1.5500/件');
  expect(dialog.textContent).not.toContain('仓库 SKU WH-1');
  expect(button('保存并下一项')).toBeUndefined();
  expect(mocks.saveManual).toHaveBeenCalledExactlyOnceWith({ ledgerId, store: '甲', platformSku: 'SKU-0', unitCost: '0', reason: '人工输入单件成本并确认更正' });
  expect(mocks.switchInbox).not.toHaveBeenCalled();
});
it('waits for automatic receipt adoption and shows adopted costs without loading a draft or a red error', async () => {
  const ledgerId = 'RECEIPT-PENDING', { request, inbox } = incomingFixture(ledgerId);
  mocks.requests = [request]; mocks.inboxRecords = [{ ...inbox, adoptionPending: true }];
  mocks.switchInbox.mockRejectedValue(new Error('page must not load the receipt'));
  await render(['SKC-1'], 'ready', { ledgerId });
  expect(mocks.switchInbox).not.toHaveBeenCalled();
  mocks.inboxRecords = [{ ...inbox, adoptionPending: false, status: 'applied', adoption: { version: 'erp-auto-adoption@1', state: 'applied', summary: { adoptedCount: 1, remainingCount: 0 } } }];
  await render(['SKC-1'], 'ready', { ledgerId, costs: [formalCost] });
  expect(container.textContent).toContain('ERP 已采用');
  expect(container.textContent).not.toContain('当前载入状态已变化');
  expect(mocks.switchInbox).not.toHaveBeenCalled();
  expect(localStorage.getItem(costDraftKey(ledgerId))).toBeNull();
});
it('ignores only a stale load of the same receipt that was already adopted', async () => {
  const ledgerId = 'RECEIPT-STALE', { request, inbox } = incomingFixture(ledgerId);
  mocks.requests = [request]; mocks.inboxRecords = [inbox];
  mocks.readInbox.mockResolvedValue({ ...inbox, status: 'applied' });
  mocks.switchInbox.mockRejectedValue(Object.assign(new Error('当前载入状态已变化，请刷新待处理列表后重试。'), { code: 'ERP_INBOX_STATE_CHANGED' }));
  await render(['SKC-1'], 'ready', { ledgerId, costs: [formalCost] });
  expect(mocks.switchInbox).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('ERP 已采用');
  expect(container.textContent).not.toContain('当前载入状态已变化');
  expect(mocks.notify.mock.calls.some(([, kind]) => kind === 'error')).toBe(false);
  expect(localStorage.getItem(costDraftKey(ledgerId))).toBeNull();
});
it('keeps genuine stale or failed loads visible when the receipt was not adopted', async () => {
  const ledgerId = 'RECEIPT-REJECTED', { request, inbox } = incomingFixture(ledgerId);
  mocks.requests = [request]; mocks.inboxRecords = [inbox];
  mocks.readInbox.mockResolvedValue({ ...inbox, status: 'rejected' });
  mocks.switchInbox.mockRejectedValue(Object.assign(new Error('当前载入状态已变化，请刷新待处理列表后重试。'), { code: 'ERP_INBOX_STATE_CHANGED' }));
  await render(['SKC-1'], 'ready', { ledgerId });
  expect(container.textContent).toContain('当前载入状态已变化');
  expect(mocks.notify.mock.calls.some(([, kind]) => kind === 'error')).toBe(true);
});
it('does not start a second automatic load when receipt queries refresh during an existing load', async () => {
  const ledgerId = 'RECEIPT-INFLIGHT', { request, inbox } = incomingFixture(ledgerId);
  mocks.requests = [request]; mocks.inboxRecords = [inbox];
  let rejectLoad;
  mocks.switchInbox.mockImplementation(() => new Promise((_resolve, reject) => { rejectLoad = reject; }));
  mocks.readInbox.mockResolvedValue({ ...inbox, status: 'applied' });
  await render(['SKC-1'], 'ready', { ledgerId });
  mocks.inboxRecords = [{ ...inbox }];
  await render(['SKC-1'], 'ready', { ledgerId, costs: [formalCost] });
  expect(mocks.switchInbox).toHaveBeenCalledOnce();
  await act(async () => rejectLoad(Object.assign(new Error('当前载入状态已变化'), { code: 'ERP_INBOX_STATE_CHANGED' })));
  expect(container.textContent).not.toContain('当前载入状态已变化');
  expect(localStorage.getItem(costDraftKey(ledgerId))).toBeNull();
});
it('shows adopted ERP and never offers adoption without a new evidence batch', async () => {
  await render(['SKC-1'], 'ready', { costs: [formalCost], ledgerId: 'ADOPTED' });
  expect(container.textContent).toContain('ERP 已采用');
  expect(container.textContent).toContain('2026/9/1');
  expect(button('采用已匹配 ERP 成本')).toBeUndefined();
  expect(button('完成成本处置后可采用')).toBeUndefined();
  expect(mocks.publish).not.toHaveBeenCalled();
});
it('refreshes an open cost dialog when the formal ERP cost is adopted', async () => {
  await render(['SKC-1'], 'ready', { ledgerId: 'DIALOG-FRESH' });
  await act(async () => button('详情').click());
  expect(container.querySelector('.cost-detail-current')?.textContent).toContain('没有成本');
  await render(['SKC-1'], 'ready', { ledgerId: 'DIALOG-FRESH', costs: [formalCost] });
  expect(container.querySelector('.cost-detail-current strong').textContent).toBe('ERP 已采用 · ¥10.00/件');
  expect(container.querySelector('.cost-detail-current')?.textContent).toContain('正式成本已生效');
});
it('shows adopted purchase evidence and saves with Enter only after explicit manual correction', async () => {
  const ledgerId = 'DETAILS-ONLY';
  await render(['SKC-1'], 'ready', { ledgerId, costs: [formalCost] });
  await act(async () => button('详情').click());
  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog.textContent).toContain('成本详情');
  expect(dialog.querySelector('.cost-detail-current strong').textContent).toBe('ERP 已采用 · ¥10.00/件');
  const purchases = dialog.querySelector('.purchase-review-list');
  expect(purchases.closest('details')).toBeNull();
  expect(purchases.textContent).toContain('2026-08-10');
  expect(purchases.textContent).toContain('¥10.0000/件');
  expect(dialog.querySelector('#manual-cost-value')).toBeNull();
  expect(button('保存更正', dialog)).toBeUndefined();
  await act(async () => {
    dialog.querySelector('.cost-evidence-details summary').focus();
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(mocks.saveManual).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();

  await act(async () => button('人工更正', dialog).click());
  const input = dialog.querySelector('#manual-cost-value');
  expect(input.value).toBe('10');
  expect(dialog.querySelector('#manual-cost-reason')).toBeNull();
  await act(async () => Simulate.change(input, { target: { value: '9.3' } }));
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(mocks.saveManual).toHaveBeenCalledExactlyOnceWith({ ledgerId, store: '甲', platformSku: 'SKU-0', unitCost: '9.3', reason: '人工输入单件成本并确认更正' });
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});
it('corrects only missing store SKUs directly without loading a receipt, accepting zero and tiny real costs', async () => {
  await render(['SKC-1', 'SKC-2', 'SKC-3'], 'ready', { ledgerId: 'DIRECT', stores: ['甲', '乙', '丙'], costs: [formalCost] });
  await act(async () => container.querySelector('[aria-label="乙 · SKU-1 · 直接人工更正"]').click());
  const dialog = () => container.querySelector('[role="dialog"]');
  expect(dialog().textContent).toContain('乙 · SKU-1');
  expect(dialog().textContent).not.toContain('第 1 / 2 项');
  expect(container.querySelector('#manual-cost-value').value).toBe('');
  expect(container.querySelector('.cost-correction-evidence')).toBeNull();
  const form = [...container.querySelector('.modal-body').children];
  expect(form.indexOf(container.querySelector('#manual-cost-value').parentElement)).toBeLessThan(form.indexOf(container.querySelector('.cost-detail-evidence')));
  const fill = async amount => act(async () => {
    Simulate.change(container.querySelector('#manual-cost-value'), { target: { value: amount } });
  });
  await fill('0');
  await act(async () => button('保存更正').click());
  expect(dialog()).toBeNull();
  await act(async () => container.querySelector('[aria-label="丙 · SKU-2 · 直接人工更正"]').click());
  expect(mocks.saveManual).toHaveBeenNthCalledWith(1, { ledgerId: 'DIRECT', store: '乙', platformSku: 'SKU-1', unitCost: '0', reason: '人工输入单件成本并确认更正' });
  expect(dialog().textContent).toContain('丙 · SKU-2');
  expect(dialog().textContent).not.toContain('第 2 / 2 项');
  expect(container.querySelector('#manual-cost-reason')).toBeNull();
  await fill('0.00001');
  await act(async () => button('保存更正').click());
  expect(mocks.saveManual).toHaveBeenNthCalledWith(2, { ledgerId: 'DIRECT', store: '丙', platformSku: 'SKU-2', unitCost: '0.00001', reason: '人工输入单件成本并确认更正' });
  expect(dialog()).toBeNull();
  expect(mocks.switchInbox).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
});
it('counts only the anomalous SKU and keeps healthy siblings out of the missing-cost correction queue', async () => {
  const ledgerId = 'SIBLING-CORRECTION';
  const siblingCosts = [1.9791, 1.0323].map((price, index) => ({
    ...formalCost, id: `C-${index}`, platformSku: `SKU-${index + 1}`, unitCost: price,
    purchaseRecords: formalCost.purchaseRecords.map(record => ({ ...record, unitPrice: price })),
  }));
  mocks.inboxRecords = [{ id: 'SIBLING-INBOX', ledgerId, workspaceId: 'W', status: 'pending', receivedAt: '2026-09-01T00:00:00Z',
    adoption: { version: 'erp-auto-adoption@1', state: 'partial', summary: { adoptedCount: 2, anomalyCount: 1, remainingCount: 1 },
      items: [{ platformSku: 'SKU-0', canonicalPlatformSku: 'SKU-0', state: 'anomaly_pending' }, ...['SKU-1', 'SKU-2'].map(platformSku => ({ platformSku, canonicalPlatformSku: platformSku, state: 'adopted' }))] },
  }];
  await render(['SKC-1', 'SKC-1', 'SKC-1'], 'cost_pending', { ledgerId, costs: siblingCosts });
  expect(container.querySelector('.match-correction strong').textContent).toBe('1 条店铺 SKU');
  for (const sku of ['SKU-1', 'SKU-2']) expect(container.querySelector(`[data-platform-sku="${sku}"] .cost-match-current-cell`).textContent).toContain('ERP 已采用');
  await act(async () => container.querySelector('[aria-label="甲 · SKU-0 · 直接人工更正"]').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('甲 · SKU-0');
  expect(container.querySelector('[role="dialog"]').textContent).not.toContain('第 1 / 1 项');
  expect(button('保存并下一项')).toBeUndefined();
});
it('keeps direct correction within the selected store even when a SKU is shared across stores', async () => {
  await render(['SKC-1', 'SKC-1'], 'ready', { ledgerId: 'STORE-CORRECTION', stores: ['甲', '乙'], skuIds: ['SHARED', 'SHARED'], contextStore: '乙' });
  await act(async () => container.querySelector('[aria-label="乙 · SHARED · 直接人工更正"]').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('乙 · SHARED');
  expect(container.querySelector('[role="dialog"]').textContent).not.toContain('第 1 / 1 项');
  expect(button('保存并下一项')).toBeUndefined();
});
it('closes after saving even when another SKU becomes effective in the meantime', async () => {
  let finishSave;
  mocks.saveManual.mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
  await render(['SKC-1', 'SKC-2', 'SKC-3'], 'ready', { ledgerId: 'SKIP-CORRECTION' });
  await act(async () => container.querySelector('[aria-label="甲 · SKU-0 · 直接人工更正"]').click());
  await act(async () => {
    Simulate.change(container.querySelector('#manual-cost-value'), { target: { value: '8.5' } });
  });
  await act(async () => button('保存更正').click());
  await render(['SKC-1', 'SKC-2', 'SKC-3'], 'ready', { ledgerId: 'SKIP-CORRECTION', costs: [{ ...formalCost, platformSku: 'SKU-1', platformSkc: 'SKC-2' }] });
  await act(async () => finishSave({}));
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(button('保存并完成')).toBeUndefined();
});
it('keeps a failed direct correction and entered amount open for retry', async () => {
  mocks.saveManual.mockRejectedValue(new Error('隔离保存故障'));
  await render(['SKC-1'], 'ready', { ledgerId: 'CORRECTION-FAILURE' });
  await act(async () => container.querySelector('[aria-label="甲 · SKU-0 · 直接人工更正"]').click());
  await act(async () => {
    Simulate.change(container.querySelector('#manual-cost-value'), { target: { value: '3.5' } });
  });
  await act(async () => button('保存更正').click());
  expect(container.querySelector('[role="dialog"]').textContent).toContain('隔离保存故障');
  expect(container.querySelector('#manual-cost-value').value).toBe('3.5');
});
it('shows current cost coverage instead of requesting another correction from historical exception metadata', async () => {
  const adoption = { version: 'erp-auto-adoption@1', state: 'partial', summary: { adoptedCount: 0, remainingCount: 1 }, items: [{ canonicalPlatformSku: 'SKU-0', platformSku: 'SKU-0', state: 'anomaly_pending' }] };
  mocks.inboxRecords = [{ id: 'HISTORICAL-ANOMALY', ledgerId: 'COST-COVERED', workspaceId: 'W', status: 'pending', adoption, receivedAt: '2026-10-09T00:00:00Z' }];
  await render(['SKC-1'], 'ready', { ledgerId: 'COST-COVERED', costs: [formalCost] });
  expect(container.querySelector('.cost-flow-guide').textContent).toContain('本月成本已齐');
  expect(container.querySelector('.cost-exception-groups')).toBeNull();
  expect(container.querySelector('.cost-anomaly-warning')).toBeNull();
  expect(mocks.inboxRecords[0].adoption).toBe(adoption);
});
it.each(['finalized', 'locked'])('keeps evidence and manual correction available for a legacy %s month', async status => {
  await render(['SKC-1'], status, { ledgerId: `DETAILS-${status}`, costs: [formalCost] });
  await act(async () => button('详情').click());
  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog.textContent).not.toContain('已定稿或锁定');
  expect(dialog.querySelector('.purchase-review-list').textContent).toContain('¥10.0000/件');
  await act(async () => button('人工更正', dialog).click());
  expect(dialog.querySelector('#manual-cost-value').value).toBe('10');
});
it('recognizes a restored draft already in the automatic inbox and explains its block', async () => {
  const ledgerId = 'RESTORED-INBOX';
  localStorage.setItem(costDraftKey(ledgerId), JSON.stringify({
    sourceText: '{}', batchEnvelope: { batchId: 'B-RESTORED', summary: { outputRowCount: 0, warehouseSkuCount: 0 } }, resolutions: [], updatedAt: Date.now(),
  }));
  mocks.inboxRecords = [{
    id: 'I-RESTORED', batchId: 'B-RESTORED', ledgerId, workspaceId: 'W',
    status: 'pending', receivedVia: 'restored-cost-draft', receivedAt: '2026-09-24T00:00:00Z',
    adoption: { version: 'erp-auto-adoption@1', state: 'blocked', reason: 'legacy_request_scope_missing', summary: { adoptedCount: 0, remainingCount: 1 } },
  }];
  await render(['SKC-1'], 'ready', { ledgerId });
  expect(container.textContent).toContain('旧请求无法从当前账本重建平台 SKU 范围');
  expect(button('采用手动批次成本')).toBeUndefined();
  expect(button('重试已处理异常')).toBeDefined();
});

it('shows durable automatic-adoption failures and retries through the validated backend without manual resolutions', async () => {
  const ledgerId = 'FAILED-AUTO';
  localStorage.setItem(costDraftKey(ledgerId), JSON.stringify({ sourceText: '{}', batchEnvelope: { batchId: 'B-FAILED', summary: { outputRowCount: 0, warehouseSkuCount: 0 } }, resolutions: [], updatedAt: Date.now() }));
  mocks.inboxRecords = [{ id: 'I-FAILED', batchId: 'B-FAILED', ledgerId, workspaceId: 'W', status: 'pending', receivedVia: 'desktop-inbox', receivedAt: '2026-09-28T00:00:00Z', adoptionFailure: { message: '隔离采用故障' } }];
  mocks.retry.mockResolvedValue({ status: 'pending', adoption: { summary: { adoptedCount: 0, remainingCount: 1 } } });
  await render(['SKC-1'], 'ready', { ledgerId });
  expect(container.textContent).toContain('ERP 自动采用未完成');
  expect(container.textContent).toContain('隔离采用故障');
  expect(button('重试自动采用').disabled).toBe(false);
  await act(async () => button('详情').click());
  expect(container.querySelector('.cost-detail-current').textContent).toContain('回传证据已保存');
  await act(async () => button('重试自动采用').click());
  expect(mocks.retry).toHaveBeenCalledExactlyOnceWith({ inboxId: 'I-FAILED', resolutions: [] });
  expect(mocks.publish).not.toHaveBeenCalled();
});

it.each(['rejected', 'voided'])('does not promise recovery or retry in details after a failed receipt becomes %s', async status => {
  const ledgerId = `FAILED-${status}`;
  localStorage.setItem(costDraftKey(ledgerId), JSON.stringify({ sourceText: '{}', batchEnvelope: { batchId: 'B-FAILED', summary: { outputRowCount: 0, warehouseSkuCount: 0 } }, resolutions: [], updatedAt: Date.now() }));
  mocks.inboxRecords = [{ id: 'I-FAILED', batchId: 'B-FAILED', ledgerId, workspaceId: 'W', status, receivedAt: '2026-09-28T00:00:00Z', adoptionFailure: { message: '历史故障' } }];
  await render(['SKC-1'], 'ready', { ledgerId });
  expect(button('重试自动采用')).toBeUndefined();
  await act(async () => button('详情').click());
  const detail = container.querySelector('.cost-detail-current').textContent;
  expect(detail).not.toContain('自动采用未完成');
  expect(detail).not.toContain('继续重试');
  expect(detail).not.toContain('历史故障');
  expect(mocks.retry).not.toHaveBeenCalled();
});

it('keeps a newer failed receipt visible while reviewing an older draft', async () => {
  const ledgerId = 'OLD-DRAFT-NEW-FAILURE';
  localStorage.setItem(costDraftKey(ledgerId), JSON.stringify({ sourceText: '{}', batchEnvelope: { batchId: 'B-OLD', summary: { outputRowCount: 0, warehouseSkuCount: 0 } }, resolutions: [], updatedAt: Date.now() }));
  mocks.inboxRecords = [
    { id: 'I-OLD', batchId: 'B-OLD', ledgerId, workspaceId: 'W', status: 'pending', receivedVia: 'desktop-inbox', receivedAt: '2026-09-27T00:00:00Z' },
    { id: 'I-NEW', batchId: 'B-NEW', ledgerId, workspaceId: 'W', status: 'pending', receivedVia: 'desktop-inbox', receivedAt: '2026-09-28T00:00:00Z', adoptionFailure: { message: '新批次隔离故障' } },
  ];
  await render(['SKC-1'], 'ready', { ledgerId });
  expect(container.textContent).toContain('较新的 ERP 回传自动采用未完成：新批次隔离故障');
  expect(mocks.publish).not.toHaveBeenCalled();
});
it.each([
  { initialEntry: '/?missing=1', costs: [formalCost], title: '本月成本已齐' },
  { initialEntry: '/?q=does-not-exist', costs: [], title: '当前筛选没有匹配明细' },
])('does not mistake an empty filter for missing SKC: $title', async ({ initialEntry, costs, title }) => {
  await render(['SKC-1'], 'ready', { initialEntry, costs, ledgerId: initialEntry });
  expect(container.textContent).toContain(title);
  expect(container.querySelector('.cost-skc-warning')).toBeNull();
  expect(button('检查导入映射')).toBeUndefined();
  expect(button('待补平台 SKC')).toBeUndefined();
});
it('keeps page two after an effective-cost update and leaving and returning', async () => {
  const skcs = Array.from({ length: 20 }, (_, index) => `SKC-${index + 1}`);
  const options = { ledgerId: 'PAGINATION' };
  await render(skcs, 'cost_pending', options);
  await act(async () => container.querySelector('[aria-label="第 2 页"]').click());
  expect(container.textContent).toContain('显示第 13 至 20 条');
  await render(skcs, 'cost_pending', { ...options, costs: [formalCost] });
  expect(container.textContent).toContain('显示第 13 至 20 条');
  await act(async () => root.render(null));
  await render(skcs, 'cost_pending', options);
  expect(container.textContent).toContain('显示第 13 至 20 条');
});

it.each([{ skcs: [] }, { skcs: ['SKC-1'] }])('removes repeated desktop extension controls in empty and normal states: $skcs', async ({ skcs }) => {
  window.shopeersDesktopRuntime = { desktop: true };
  try {
    await render(skcs);
    expect(container.textContent).not.toContain('ERP 扩展状态');
    expect(container.textContent).not.toContain('安装 ERP 助手');
    expect(container.querySelector('.erp-assistant-modal')).toBeNull();
  } finally { delete window.shopeersDesktopRuntime; }
});

it.each([{ skcs: [] }, { skcs: ['SKC-1'] }])('preserves browser extension installation in empty and normal states: $skcs', async ({ skcs }) => {
  await render(skcs);
  expect(button('安装 ERP 助手')).toBeDefined();
  await act(async () => button('安装 ERP 助手').click());
  expect(container.querySelector('.erp-assistant-modal')).not.toBeNull();
});
