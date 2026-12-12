// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductCollectionTools from './ProductCollectionTools';
import { ToastProvider } from './UI';
const mocks = vi.hoisted(() => ({ tasks: [], control: vi.fn(), prepare: vi.fn(), direct: vi.fn() }));
vi.mock('../hooks/useErpCollectionTasks', () => ({ useErpCollectionTasks: () => ({ tasks: mocks.tasks, refresh: vi.fn() }) }));
vi.mock('../lib/erpInboxTransport', () => ({ controlErpCollectionTask: mocks.control }));
vi.mock('../data/repositories/erpCatalogRepository', () => ({ prepareProductArchiveCollection: mocks.prepare, requestPrestorageCatalog: mocks.direct }));
let root, host, runtime;
const button = name => [...host.querySelectorAll('button')].find(node => node.textContent === name);
const openTools = async () => {
  if (button('获取商品档案').getAttribute('aria-expanded') === 'false') await act(async () => button('获取商品档案').click());
};
const render = (props = {}) => act(async () => root.render(<ToastProvider><ProductCollectionTools workspaceId="W" {...props} /></ToastProvider>));
const task = () => ({ taskId:'T', requestId:'R', ledgerId:'L', workspaceId:'W', status:'cost_complete', ledgerPeriod:'2026-10', catalogMode:'on_demand', batches:[{platformSkcs:['A'], status:'delivered', deliveryId:'D'}] });
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; mocks.tasks=[]; mocks.control.mockReset(); mocks.prepare.mockReset(); mocks.direct.mockReset();
  runtime = {startErpCollection:vi.fn().mockResolvedValue({ok:true,status:'running',requestId:'R'}),getErpCollection:vi.fn().mockResolvedValue({status:'idle'}),openErpLogin:vi.fn()};
  window.shopeersDesktopRuntime=runtime;
  host=document.createElement('div'); document.body.append(host); root=createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); delete window.shopeersDesktopRuntime; });
it('requests the filtered drafts without restarting a stopped ledger run and supports resuming incomplete receipts', async () => {
  const prestorageGroups = [{productId:'P1'}, {productId:'P2'}], onSelectTask = vi.fn();
  mocks.tasks = [{ ...task(), status:'stopped' }];
  mocks.direct.mockResolvedValue({ request:{id:'CAT', platformSkcs:['A'], confirmedSkus:[{platformSku:'SKU-A'}]}, skipped:1 });
  runtime.startErpCollection.mockResolvedValue({ok:true,status:'starting',taskId:'NEW',requestId:'CAT'});
  await render({prestorageGroups, onSelectTask});
  await act(async () => { const action = button('补取 ERP 档案 · 2 款'); action.click(); action.click(); });
  expect(mocks.direct).toHaveBeenCalledTimes(1);
  expect(mocks.direct).toHaveBeenCalledWith({workspaceId:'W',groups:prestorageGroups});
  expect(runtime.startErpCollection).toHaveBeenCalledWith({workspaceId:'W',ledgerId:null,requestId:'CAT',mode:'catalog'});
  expect(mocks.control).not.toHaveBeenCalled();
  expect(onSelectTask).toHaveBeenCalledWith('NEW');
  await render({prestorageGroups,onSelectTask,requestedTask:'NEW',focusCollection:true});
  expect(host.textContent).not.toContain('范围已失效');
  expect(button('补取 ERP 档案 · 2 款').disabled).toBe(true);
  mocks.tasks.push({...task(), ledgerId:null, taskId:'NEW', requestId:'CAT', catalogOnly:true, runMode:'catalog', status:'partial',
    batches:[{platformSkcs:['A'],status:'catalog',catalogStatus:'failed'}]});
  await render({prestorageGroups,onSelectTask,requestedTask:'NEW'});
  expect(host.textContent).toContain('已跳过 1 款');
  await act(async()=>button('继续获取商品档案').click());
  expect(mocks.control).toHaveBeenCalledWith('NEW',expect.objectContaining({mode:'catalog',refreshCatalog:false}));
  expect(mocks.prepare).toHaveBeenCalledWith(mocks.tasks[1]);
  mocks.tasks[1] = {...mocks.tasks[1], status:'completed', batches:[{platformSkcs:['A'],catalogStatus:'completed'}]};
  await render({prestorageGroups,onSelectTask,requestedTask:'NEW',focusCollection:true});
  expect(host.textContent).toContain('ERP 档案查询完成');
  expect(host.textContent).toContain('已跳过 1 款');
  expect(host.textContent).not.toContain('商品档案获取进度');
  expect(button('补取 ERP 档案 · 2 款').disabled).toBe(false);
});
it('counts matching SKCs individually and retries only unmatched drafts in the active filter', async () => {
  const prestorageGroups = ['A','b','C'].map(platformSkc=>({platformSkc,productId:'P-'+platformSkc}));
  mocks.tasks=[{...task(),ledgerId:null,catalogOnly:true,runMode:'catalog',status:'partial',
    batches:[{batchId:'1',platformSkcs:['A','B','C','D'],status:'catalog',catalogStatus:'failed',catalogUnmatchedSkcs:['B','D']},
      {batchId:'2',platformSkcs:['E'],status:'catalog',catalogStatus:'failed'}]}];
  mocks.direct.mockResolvedValue({request:{id:'R2',platformSkcs:['B'],confirmedSkus:[{platformSku:'SKU-B'}]},skipped:0});
  runtime.startErpCollection.mockResolvedValue({ok:true,status:'starting',taskId:'NEXT'});
  await render({prestorageGroups,filterPending:true});
  expect(button('补取 ERP 档案 · 3 款').disabled).toBe(true);
  expect(button('仅重试未完整匹配的 1 款').disabled).toBe(true);
  await render({prestorageGroups});
  const text=host.querySelector('.erp-collection-counts').textContent;
  expect(text).toContain('完整匹配 2 SKC');
  expect(text).toContain('未完整匹配 2 SKC');
  expect(text).toContain('回执待确认 1 SKC');
  expect(host.textContent).toContain('未完整匹配的 SKC：B、D');
  expect(host.textContent).not.toContain('待补资料 5 SKC');
  await act(async()=>button('仅重试未完整匹配的 1 款').click());
  expect(mocks.direct).toHaveBeenCalledWith({workspaceId:'W',groups:[prestorageGroups[1]]});
  expect(mocks.control).not.toHaveBeenCalled();
});

it('does not treat missing optional fields as a missing mapping',async()=>{
  mocks.tasks=[{...task(),ledgerId:null,catalogOnly:true,runMode:'catalog',status:'partial',
    batches:[{batchId:'1',platformSkcs:['A'],status:'catalog',catalogStatus:'failed',catalogUnmatchedSkcs:[],catalogError:'图片缺项 1'}]}];
  await render({prestorageGroups:[{platformSkc:'A'}]});
  expect(button('获取商品档案').getAttribute('aria-expanded')).toBe('false');
  await openTools();
  expect(host.querySelector('.erp-collection-counts').textContent).toContain('完整匹配 1 SKC');
  expect(host.textContent).toContain('图片缺项 1');
  expect(host.textContent).not.toContain('仅重试未完整匹配');
  expect(button('继续获取商品档案')).toBeTruthy();
});

it('does not start another collection without a verified scope or while a runner is active', async () => {
  const props = {prestorageGroups:[{productId:'P'}]};
  mocks.tasks=[{...task(),status:'running',runnerId:'RUNNER',runMode:'catalog'}];
  await render(props);
  expect(button('补取 ERP 档案 · 1 款').disabled).toBe(true);
  mocks.tasks=[];
  mocks.direct.mockRejectedValue(new Error('无法确认 SKU'));
  await render(props);
  await act(async()=>button('补取 ERP 档案 · 1 款').click());
  expect(host.textContent).toContain('无法确认 SKU');
  expect(runtime.startErpCollection).not.toHaveBeenCalled();
});
it('offers automatic acquisition when mappings become available', async () => {
  await render();
  await openTools();
  expect(button('一键获取商品档案').disabled).toBe(true);
  expect(button('导入 ERP 商品档案')).toBeUndefined();
  expect(host.textContent).not.toContain('手动导入档案');
  expect(mocks.control).not.toHaveBeenCalled();
  mocks.tasks=[task()]; await render();
  expect(button('一键获取商品档案').disabled).toBe(false);
  expect(host.textContent).not.toContain('已采用');
  await act(async()=>button('一键获取商品档案').click());
  expect(mocks.prepare).toHaveBeenCalledWith(mocks.tasks[0]);
  expect(mocks.control).toHaveBeenCalledWith('T',expect.objectContaining({workspaceId:'W',action:'request_resume',mode:'catalog',catalogMode:'on_demand',refreshCatalog:false}));
  expect(runtime.startErpCollection).toHaveBeenCalledWith({workspaceId:'W',ledgerId:'L',requestId:'R',mode:'catalog'});
});
it('refreshes completed metadata explicitly without resetting delivered costs', async () => {
  mocks.tasks=[{...task(),status:'completed',runMode:'catalog',batches:[{...task().batches[0],catalogStatus:'completed'}]}]; await render();
  expect(host.querySelector('#product-archive-collection')).toBeNull();
  await openTools();
  expect(host.querySelector('.erp-task-details')).toBeNull();
  await act(async()=>button('重新获取商品档案').click());
  expect(mocks.control.mock.calls[0][1]).toMatchObject({mode:'catalog',refreshCatalog:true});
  expect(mocks.control.mock.calls[0][1]).not.toHaveProperty('retryFailed');
});
it('does not launch an unregistered scope and shows a retryable error', async () => {
  mocks.tasks=[task()]; mocks.prepare.mockRejectedValue(new Error('范围已变化')); await render();
  await openTools();
  await act(async()=>button('一键获取商品档案').click());
  expect(mocks.control).not.toHaveBeenCalled(); expect(runtime.startErpCollection).not.toHaveBeenCalled();
  expect(host.textContent).toContain('范围已变化'); expect(button('一键获取商品档案').disabled).toBe(false);
});

it('opens the outstanding task across months, deduplicates its scope, and retries only its unfinished batches', async () => {
  const old = { ...task(), status: 'partial', runMode: 'catalog', expectedSkus: [{platformSku:'s1',platformSkc:'A'}, {platformSku:'S1',platformSkc:'a'}, {platformSku:'S2',platformSkc:'B'}],
    batches: [{...task().batches[0], batchId:'B1', catalogStatus:'completed'}, {batchId:'B2', platformSkcs:['B'],deliveryId:'D2',status:'incomplete',catalogStatus:'failed'}] };
  const small = {...task(), taskId:'T2', requestId:'R2', ledgerPeriod:'2026-11', status:'partial', runMode:'catalog', batches:[{...task().batches[0],status:'incomplete',catalogStatus:'completed'}]};
  mocks.tasks=[small,old]; await render();
  expect(host.querySelector('select').value).toBe('T');
  expect(host.querySelector('option[value="T"]').textContent).toContain('2 款商品 · 2 个 SKU · 待补采');
  await act(async()=>button('继续获取商品档案').click());
  expect(mocks.control).toHaveBeenCalledWith('T',expect.objectContaining({requestId:'R',refreshCatalog:false}));
  await render({requestedTask:'T2'});
  await openTools();
  expect(host.querySelector('select').value).toBe('T2');
  expect(host.textContent).not.toContain('商品资料检查已结束');
  expect(host.textContent).not.toContain('商品档案仍有缺项');
  await render({requestedTask:'removed'});
  expect(button('一键获取商品档案').disabled).toBe(true);
  expect(host.textContent).toContain('原采集任务已停止或范围已失效');
  expect(mocks.control).toHaveBeenCalledTimes(1);
});
it('puts uncollected scopes ahead of completed scopes and removes finished progress on arrival and revisit', async () => {
  const done = { ...task(), taskId:'newer', ledgerPeriod:'2026-11', runMode:'catalog', batches:[{...task().batches[0],catalogStatus:'completed'}] };
  mocks.tasks=[done, task()];
  await render();
  await openTools();
  expect(host.querySelector('select').value).toBe('T');
  await act(async () => button('一键获取商品档案').click());
  mocks.tasks=[done,{ ...task(), runMode:'catalog', batches:[{...task().batches[0],catalogStatus:'running'}] }];
  await render();
  expect(host.querySelector('.erp-task-details')).not.toBeNull();
  mocks.tasks=[done,{ ...done,taskId:'T' }];
  await render();
  expect(host.querySelector('#product-archive-collection')).toBeNull();
  await render({focusCollection:true,requestedTask:'T'});
  expect(host.querySelector('.erp-task-details')).toBeNull();
  expect(button('获取商品档案').getAttribute('aria-expanded')).toBe('false');
});
