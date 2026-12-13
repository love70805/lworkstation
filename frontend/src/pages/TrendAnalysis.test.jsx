// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveTrendCheckpoint, readTrendCheckpoint } from '../lib/trendNavigation';
import { saleFacts } from '../domain/profitDrivers';
import TrendAnalysis from './TrendAnalysis';

const api = vi.hoisted(()=>({ read:vi.fn(), context:null }));
vi.mock('../lib/useWorkspaceLedgerScope',()=>({useWorkspaceLedgerScope:()=>({ready:true,context:api.context})}));
vi.mock('../components/AppShell',()=>({ default:({children})=>children }));
vi.mock('./SalesAnalytics',()=>({ default:()=> <p>原趋势图</p> }));
vi.mock('../data/repositories/profitMovementRepository',()=>({
  readProfitMovement:api.read,readProductHistory:async()=>[{period:'2025-10',gap:'未见记录'}],
}));
vi.mock('../data/repositories/selectionRepository',()=>({
  readSalesCatalogLinks:async()=>new Map([
    ['SKC-A',{id:'a',name:'抽屉分隔盒',variants:new Map([['S','蓝色'],['L','灰色']])}],
    ['SKC-B',{id:'b',name:'棉麻收纳袋',variants:new Map([['B','棕色']])}],
  ]),
}));
vi.mock('dexie-react-hooks',async()=>{
  const {useEffect,useState}=await import('react');
  return {useLiveQuery:(read,deps)=>{
    const [value,setValue]=useState();
    useEffect(()=>{let active=true;read().then(result=>{if(active)setValue(result);});return ()=>{active=false;};},deps);
    return value;
  }};
});

const ledgers = [{id:'2',period:'2025-11'},{id:'1',period:'2025-10'}];
const scope = JSON.stringify(['ws','2','all']);
const button = title => [...document.querySelectorAll('button')].find(el=>el.textContent===title);
const el = selector => document.querySelector(selector);
const click = node => act(async()=>node.click());
let root,host,entry;
function side(current) {
  const {id,period}=ledgers[current?0:1];
  const row=(platformSku,quantityExact,revenueExact,unit)=>saleFacts({
    platformSkc:platformSku==='B'?'SKC-B':'SKC-A',platformSku,key:'k',store:'27',quantityExact,revenueExact,
  },{unitCosts:{k:unit},warehouseRate:1});
  const sales=current ? [row('S',3,15,3),row('L',4,20,2)] : [row('S',1,8,1),row('L',4,20,2),row('B',2,20,3)];
  const totals={profitExact:current?'11':'26',revenueExact:current?'35':'48',quantityExact:'7'};
  return {value:period,ledgerId:id,period,sales,dispatch:[],month:{
    monthlySegments:[{store:'27',...totals}],monthTotalsExact:totals,coverage:'complete',daily:[],
  }};
}
async function mount(snapshot,state={}) {
  if(snapshot)saveTrendCheckpoint(entry,scope,snapshot);
  await act(async()=>root.render(<MemoryRouter initialEntries={[{pathname:'/trends',key:entry,state}]}>
    <TrendAnalysis/>
  </MemoryRouter>));
}
beforeEach(()=>{
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  entry=crypto.randomUUID();
  api.context={ledgers,workspaceId:'ws',selected:ledgers[0],stores:[],store:'all'};
  api.read.mockReset().mockImplementation(async()=>({current:side(true),prior:side(false)}));
  host=document.createElement('div');document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});

it('starts with exact changes, follows archive-level cohorts and returns to the same matching variant',async()=>{
  await mount();
  expect(el('.mv-headline .mv-change').textContent).toBe('−¥15.00');
  await click(el('.mv-cohorts button'));
  expect(el('.mv-track-table tbody').textContent).toContain('棉麻收纳袋');
  expect(el('.mv-track-table tbody').textContent).not.toContain('抽屉分隔盒');
  await click(button('利润变动'));
  await click(el('[aria-label="查看采购单价影响的明细"]'));
  expect(el('.mv-product-name strong').textContent).toBe('抽屉分隔盒');
  await click(el('.mv-example'));
  expect(el('.mv-evidence h3').textContent).toContain('蓝色');
  expect(el('.mv-reasons').textContent).toContain('−¥6.00');
  await click(el('.mv-lines tr:nth-child(2) button'));
  const saved=readTrendCheckpoint(entry,scope).movement;
  expect(saved.focusLine).toContain('"L"');
  expect(saved.factor).toBe('cost');
  await click(button('返回分析'));
  expect(el('.mv-dialog')).toBeNull();
  expect(api.read).toHaveBeenCalledTimes(1);
});

it('locates an exact SKU or attribute search in the product without losing manual selection', async()=>{
  await mount({movement:{view:'products', target:'2025-11', mode:'previous', query:'ｌ'}});
  await click(el('.mv-product-name'));
  expect(el('.mv-evidence h3').textContent).toContain('灰色');
  await click(el('.mv-lines tr:nth-child(1) button'));
  expect(el('.mv-evidence h3').textContent).toContain('蓝色');
  await click(button('返回分析'));
  const input = el('.mv-search input');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'灰色');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await click(el('.mv-product-name'));
  expect(el('.mv-evidence h3').textContent).toContain('灰色');
});

it('opens the matching product by archive identity and preserves missing months',async()=>{
  await mount(null,{fromProduct:{id:'a',skc:'skc-a',workspaceId:'ws'}});
  expect(el('.mv-track-table tbody').textContent).toContain('抽屉分隔盒');
  expect(el('.mv-dialog').textContent).toContain('抽屉分隔盒');
  expect(el('.mv-history').textContent).toContain('未见记录');
});

it('honours the home period, selected shops and metric without writing back to the home state',async()=>{
  const initial={view:'daily',preferredMetric:'revenue',pinnedDate:'2025-11-12',includedStores:['27']};
  await mount(initial);
  expect(api.read).toHaveBeenCalledWith(expect.objectContaining({target:'2025-11-12',autoDay:false}));
  expect(el('.mv-track-table')).toBeTruthy();
  const saved=readTrendCheckpoint(entry,scope).movement;
  expect(saved.keys).toEqual(['27']);
  expect(saved.sort).toBe('income');
  await click(button('趋势图表'));
  expect(host.textContent).toContain('原趋势图');
  expect(readTrendCheckpoint(entry+':charts',scope).pinnedDate).toBe('2025-11-12');
});

it('resumes the saved chart only for an unscoped sidebar visit and keeps a selected product across tabs',async()=>{
  const saved = {view:'daily',monthFilter:'2025-10',pinnedDate:'2025-10-15',platformSkc:'SKC-A',preferredMetric:'margin',includedStores:['27']};
  saveTrendCheckpoint('home-trend:' + scope,scope,saved);
  await mount();
  await click(button('趋势图表'));
  expect(readTrendCheckpoint(entry+':charts',scope)).toMatchObject(saved);
  await click(button('商品追踪'));
  expect(readTrendCheckpoint(entry,scope).movement).toMatchObject({target:'2025-10-15',keys:['27'],query:'SKC-A'});
  await click(button('趋势图表'));
  expect(readTrendCheckpoint(entry+':charts',scope)).toMatchObject(saved);
});

it('offers recovery after a read failure and does not show comparisons for a missing month',async()=>{
  api.read.mockRejectedValueOnce(new Error('来源已变更')).mockResolvedValueOnce({
    current:side(true),prior:{value:'2025-10',unavailable:'未导入账本'},
  });
  await mount();
  expect(el('[role="alert"]').textContent).toContain('来源已变更');
  await click(button('重新读取'));
  expect(el('.mv-notice').textContent).toContain('未导入账本');
  expect(el('.mv-headline')).toBeNull();
  expect(el('.mv-impact-table').textContent).not.toContain('+¥');
});

it('does not let an automatic day override a later month choice', async()=>{
  await mount();
  function day() {
    const current = {...side(true),value:'2025-11-19'};
    const prior = {...side(false),value:'2025-11-18'};
    return {current,prior};
  }
  let resolve;
  api.read.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
  await click(button('按日'));
  await click(button('按月'));
  await act(async()=>resolve(day()));
  expect(el('.mv-date select').value).toBe('2025-11');
  for(let i=0;i<3;i++) {
    api.read.mockResolvedValueOnce(day());
    const observer=new MutationObserver(()=>{
      if(el('.mv-date input')?.value==='2025-11-19' && el('.mv-headline')) {
        observer.disconnect();
        button('按月').click();
      }
    });
    observer.observe(host,{subtree:true,childList:true,attributes:true});
    try {await click(button('按日'));} finally {observer.disconnect();}
    expect(readTrendCheckpoint(entry,scope).movement.target).toBe('2025-11');
    expect(el('.mv-date select').value).toBe('2025-11');
  }
});


it('preserves custom reference, search and filter on returning from charts',async()=>{
  api.context.ledgers=[...ledgers,{id:'0',period:'2025-09'}];
  await mount({movement:{view:'products',mode:'custom',custom:'2025-09',target:'2025-11',query:'棉麻收纳袋',sort:'drag',filter:'stopped',keys:['27']}});
  const state=()=>({mode:el('[aria-label="对比方式"]').value,reference:el('.mv-reference')?.querySelector('time')?.textContent||el('[aria-label="对比期间"]')?.value,query:el('.mv-search input').value,filter:el('.mv-activity button[aria-pressed="true"]').textContent});
  const original=state();
  await click(button('趋势图表'));await click(button('商品追踪'));
  expect(state()).toEqual(original);
});

it('shows deduplicated alerts, margin points and searchable counts with the same detail amounts',async()=>{
  await mount();
  await click(button('商品追踪'));
  const filter = name=>[...document.querySelectorAll('.mv-alerts button')].find(el=>el.textContent.startsWith(name));
  expect(filter('全部异常').textContent).toBe('全部异常1');
  expect(filter('采购涨价').textContent).toBe('采购涨价1');
  expect(filter('量增利降').textContent).toBe('量增利降1');
  await click(filter('利润率下降'));
  expect(el('.mv-margin small').textContent).toBe('50.00% → 31.43%');
  expect(el('.mv-margin strong').textContent).toBe('−18.57 个百分点');
  await click(el('.mv-product-name'));
  expect(el('.mv-detail-totals').textContent).toContain('−18.57 个百分点');
  await click(button('商品利润率'));
  expect(el('.mv-history').textContent).toContain('未见记录');
  await click(button('返回分析'));
  const input = el('.mv-search input');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'棉麻');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  expect(filter('全部异常').textContent).toBe('全部异常0');
  expect(el('.mv-empty').textContent).toContain('没有匹配');
});

it('ignores archive links from another workspace',async()=>{
  await mount(null,{fromProduct:{id:'a',skc:'skc-a',workspaceId:'another'}});
  expect(el('.mv-impact-table')).toBeTruthy();
  expect(el('.mv-dialog')).toBeNull();
});
