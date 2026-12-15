// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import VariantDiscovery from './VariantDiscovery';
import { db, createOrGetMonthlyLedger, saveProductCatalogRecord } from '../data/database';
import { receiveErpCatalogInboxEnvelope } from '../data/repositories/erpCatalogRepository';
import { buildErpCatalogInboxEnvelope } from '../domain/erpCatalogRequest';
import * as transport from '../lib/erpInboxTransport';

const store = vi.hoisted(()=>({tasks:[],refresh:vi.fn()}));
vi.mock('../hooks/useErpCollectionTasks',()=>({useErpCollectionTasks:()=>store}));
const platformSkc='PARENT';
let host, root, runtime, request, workspaceId, groups;
const button = label => [...document.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
const checkbox = id => document.querySelector('[aria-label="加入 '+id+'"]');
const render = ()=>act(async()=>root.render(<VariantDiscovery workspaceId={workspaceId} groups={groups}/>));
async function settle(check) {
  for (let i=0; i<80 && !check(); i++) await act(async()=>new Promise(r=>setTimeout(r,10)));
  expect(Boolean(check()),document.body.textContent).toBe(true);
}
const click = async label=>act(async()=>button(label).click());
beforeEach(async()=>{
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  store.tasks=[];
  request=null;
  await db.delete();
  await db.open();
  await createOrGetMonthlyLedger({period:'2026-11'});
  const {product}=await saveProductCatalogRecord({status:'draft',draft:{prestorage:true,platformSkc,
    store:'SHOP',name:'示例商品',variants:[{platformSku:'BASE',attribute:'原规格',warehouseSku:'COMMON'}]}});
  workspaceId=product.workspaceId;
  groups=[{platformSkc,productId:product.id}];
  vi.spyOn(transport,'registerErpBridgeRequest').mockImplementation(async input=>{
    request=input.request;
    return {accepted:true};
  });
  runtime=window.shopeersDesktopRuntime={startErpCollection:vi.fn(async()=>({ok:true,taskId:'T'})),openErpLogin:vi.fn()};
  host=document.createElement('div');
  document.body.append(host);
  root=createRoot(host);
  await render();
  await click('查找同款规格');
  await settle(()=>button('开始查询 · 1 款'));
  await click('开始查询 · 1 款');
  await settle(()=>request && runtime.startErpCollection.mock.calls.length);
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  host.remove();
  delete window.shopeersDesktopRuntime;
  vi.restoreAllMocks();
  db.close();
  await db.delete();
});

async function receive(complete=true) {
  const row=(platformSku,warehouseSku,attribute)=>({platformSku,warehouseSku,attribute,platformSkc,platform:'SHEIN',storeName:'SHOP'});
  const rows=[row('BASE','COMMON','原规格'),row('TRAFFIC','COMMON','引流'),row('NORMAL','ANOTHER','大号'),row('BLOCK','WH','小号')];
  const envelope=buildErpCatalogInboxEnvelope({deliveryId:'D',catalog:{workspaceId,requestId:request.id,ledgerId:null,
    ledgerPeriod:request.ledgerPeriod,generatedAt:new Date().toISOString(),batchId:'B',platformScopePolicy:'ledger_platform_pair',
    query:{unit:'platform_skc',platformSkcs:[platformSkc]},rows:[],warehouseEvidence:[],
    discovery:[{platformSkc,directoryComplete:true,complete,conflicts:['BLOCK'],rows}]}},{request});
  await act(async()=>{await receiveErpCatalogInboxEnvelope({envelope});});
  await settle(()=>checkbox('NORMAL'));
}

it('opens recent results after cancel, and confirms only explicitly selected new identities once',async()=>{
  await receive();
  expect(checkbox('NORMAL').checked).toBe(true);
  expect(checkbox('TRAFFIC').checked).toBe(false);
  expect(checkbox('TRAFFIC').closest('details').open).toBeFalsy();
  expect(checkbox('BASE').disabled).toBe(true);
  expect(checkbox('BLOCK').disabled).toBe(true);
  expect(document.body.textContent).toContain('平台 SKU 4 个');
  expect(document.body.textContent).toContain('仓库 SKU 3 个');
  await click('关闭');
  expect(await db.platformSkus.count()).toBe(1);
  await click('查找同款规格');
  await settle(()=>checkbox('NORMAL'));
  await act(async()=>checkbox('NORMAL').click());
  expect(button('加入 0 个规格').disabled).toBe(true);
  await act(async()=>checkbox('TRAFFIC').click());
  await act(async()=>{const save=button('加入 1 个规格');save.click();save.click();});
  await settle(()=>button('补取新增规格资料'));
  expect((await db.platformSkus.toArray()).map(r=>r.platformSku).sort()).toEqual(['BASE','TRAFFIC']);
  await click('补取新增规格资料');
  await settle(()=>runtime.startErpCollection.mock.calls.length===2);
  expect(request.discoveryTargets).toBeUndefined();
  expect(request.confirmedSkus).toEqual([{platformSkc,platformSku:'TRAFFIC'}]);
});
it('keeps a partial receipt read-only until a targeted retry',async()=>{
  await receive(false);
  expect(checkbox('NORMAL').disabled).toBe(true);
  expect(button('加入 0 个规格').disabled).toBe(true);
  const original=request;
  await click('重查此款');
  await settle(()=>request.id!==original.id);
  expect(request.discoveryTargets.map(t=>t.platformSkc)).toEqual([platformSkc]);
  expect(await db.platformSkus.count()).toBe(1);
});
it('finds a pending desktop task after reopening and offers login without a second launch',async()=>{
  await click('关闭');
  store.tasks=[{workspaceId,requestId:request.id,discoverVariants:true,catalogOnly:true,taskId:'T',status:'ready',
    executionProtocol:2,executionTarget:'desktop',desktopStatus:'waiting_login',runMode:'catalog',batches:[{platformSkcs:[platformSkc]}]}];
  await render();
  await click('查找同款规格');
  await settle(()=>button('登录 ERP'));
  expect(button('开始查询 · 1 款').disabled).toBe(true);
  await click('登录 ERP');
  expect(runtime.openErpLogin).toHaveBeenCalledOnce();
  expect(runtime.startErpCollection).toHaveBeenCalledOnce();
});
