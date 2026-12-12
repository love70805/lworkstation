// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ProfitViewsContent } from './ProfitPanel';
import { productProfitHref } from '../lib/trendNavigation';
import { ToastProvider } from '../components/UI';
const state=vi.hoisted(()=>({snapshot:{ledger:{id:'L',workspaceId:'W',period:'2026-08',status:'draft',warehouseRate:0.7},rows:[{store:'甲',supplierNumber:'货号A',platformSku:'A',platformSkc:'S',quantity:2,amount:10,sourceAddedDate:'2026-08-01'},{store:'乙',supplierNumber:'货号B',platformSku:'B',platformSkc:'T',quantity:3,amount:30,sourceAddedDate:'2026-08-01'}],costs:[],approvals:[],profitLines:[]}}));
vi.mock('../hooks/useLatestSalesImport',()=>({useLatestSalesImport:()=>state.snapshot}));
vi.mock('../hooks/useErpCollectionTasks',()=>({useErpCollectionTasks:()=>({tasks:[
  {workspaceId:'other',ledgerId:'L',ledgerPeriod:'2026-08',status:'running',batches:[],summary:{total:999,delivered:888}},
  {workspaceId:'W',ledgerId:'L',ledgerPeriod:'2026-08',status:'running',batches:[],summary:{total:90,delivered:51}},
]})}));
vi.mock('./MonthlyReportManager',()=>({default:({onOpenCosts})=><button onClick={onOpenCosts}>补齐本月成本</button>}));
vi.mock('./CostMatching',()=>({CostMatchingContent:({validatedContext,suppliedSnapshot,reviewTarget})=>{state.costSnapshot=suppliedSnapshot;state.reviewTarget=reviewTarget;return <div data-testid="cost-scope">{validatedContext.store}</div>;}}));
let root,container;
it('shows a procurement share inside all four filtered totals and preserves missing costs for a shared shop SKU',async()=>{
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;localStorage.clear();
 const original=state.snapshot;
 state.snapshot={...original,rows:[...original.rows,{...original.rows[0],sourceKind:'store_procurement',quantity:1,amount:3}]};
 try {
  container=document.createElement('div');document.body.append(container);root=createRoot(container);
  await act(async()=>root.render(<MemoryRouter initialEntries={['/profit?ledger=L&store=甲']}><ToastProvider><ProfitViewsContent/></ToastProvider></MemoryRouter>));
  const cards=()=>[...container.querySelectorAll('.profit-summary-products .profit-summary-item')];
  const shares=()=>cards().map(card=>[...card.querySelectorAll('small')].find(node=>node.textContent.startsWith('其中代采'))?.textContent);
  expect(cards()[0].querySelector('strong').textContent).toBe('¥13.00');
  expect(cards()[1].querySelector('strong').textContent).toBe('待补成本');
  expect(shares()).toEqual(['其中代采 ¥3.00 · 1 件','其中代采 待补成本','其中代采 ¥0.70','其中代采 待确认成本']);
  const search=container.querySelector('[aria-label="在当前范围搜索 SKC、SKU"]');
  await act(async()=>Simulate.change(search,{target:{value:'不存在的规格'}}));
  expect(shares().filter(Boolean)).toEqual([]);
  await act(async()=>Simulate.change(search,{target:{value:''}}));
  await act(async()=>Simulate.change(container.querySelector('.profit-workspace-controls select'),{target:{value:'乙'}}));
  expect(cards()[0].querySelector('strong').textContent).toBe('¥30.00');
  expect(shares().filter(Boolean)).toEqual([]);
 } finally { state.snapshot=original; }
});
it('allows navigation and shows the selected ledger task before the amounts are available',async()=>{
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const original=state.snapshot;state.snapshot=undefined;
 try {
  container=document.createElement('div');document.body.append(container);root=createRoot(container);
  await act(async()=>root.render(<MemoryRouter initialEntries={['/profit?ledger=L']}><ToastProvider>
    <ProfitViewsContent selectedLedger={original.ledger} monthControl={<select aria-label="核算月份"><option>2026-08</option></select>} />
  </ToastProvider></MemoryRouter>));
  expect(container.querySelector('[aria-label="核算月份"]').disabled).toBe(false);
  expect(container.textContent).toContain('已送达 51 / 90 个 SKC');
  expect(container.textContent).not.toContain('888');
  expect(container.querySelector('.profit-summary-products')).toBeNull();
  expect(container.querySelector('[data-testid="cost-scope"]')).toBeNull();
  expect([...container.querySelectorAll('button')].some(b=>b.textContent==='月度账本'&&!b.disabled)).toBe(true);
 } finally {state.snapshot=original;}
});
afterEach(async()=>{await act(async()=>root.unmount());container.remove();vi.restoreAllMocks();});
it('replaces profit scope through all → 甲 → 乙 and never renders sales analytics',async()=>{
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;localStorage.clear();
 const errors=vi.spyOn(console,'error').mockImplementation(()=>{});
 container=document.createElement('div');document.body.append(container);root=createRoot(container);
 await act(async()=>root.render(<MemoryRouter initialEntries={['/profit?ledger=L&view=detail&store=all&missing=0']}><ToastProvider><ProfitViewsContent/></ToastProvider></MemoryRouter>));
 for(const [store,revenue] of [['all','40'],['甲','10'],['乙','30']]){
  if(store!=='all')await act(async()=>Simulate.change(container.querySelector('.profit-workspace-controls select'),{target:{value:store}}));
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,30));});
  const controls=container.querySelector('.profit-workspace-controls');
  expect(controls.textContent).toContain('月度账本');
  expect(controls.textContent).not.toMatch(/精简汇总|展开汇总/);
  expect(container.querySelectorAll('.profit-summary-products .profit-summary-item')).toHaveLength(4);
  expect(container.querySelectorAll('.profit-summary-monthly .profit-summary-item')).toHaveLength(3);
  expect(container.querySelectorAll('.sales-analytics')).toHaveLength(0);
  expect(container.querySelector('.profit-summary-products .profit-summary-item strong').textContent).toBe(`¥${revenue}.00`);
  expect(container.querySelector('.profit-workspace-controls select').value).toBe(store);
  expect(container.querySelector('[aria-label="每日销售店铺"]')).toBeNull();
 }
 expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
});

it('exposes supplier and SKU scope outside collapsed details and shares it across the unified workspace', async () => {
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;localStorage.clear();
 container=document.createElement('div');document.body.append(container);root=createRoot(container);
 await act(async()=>root.render(<MemoryRouter initialEntries={['/profit?ledger=L&view=detail&store=all&missing=0']}><ToastProvider><ProfitViewsContent/></ToastProvider></MemoryRouter>));
 const scope=container.querySelector('[aria-label="台账查询范围"]');
 expect(scope.closest('details')).toBeNull();
 const supplierTrigger=scope.querySelector('[aria-label="按供方货号筛选"]');
 await act(async()=>supplierTrigger.click());
 await act(async()=>scope.querySelector('[aria-label="选择 货号A"]').click());
 await act(async()=>[...scope.querySelectorAll('button')].find(button=>button.textContent==='完成选择').click());
 const search=scope.querySelector('[aria-label="在当前范围搜索 SKC、SKU"]');
 await act(async()=>Simulate.change(search,{target:{value:'T'}}));
 await act(async()=>new Promise(resolve=>setTimeout(resolve,30)));
 expect(container.querySelector('.profit-summary-products .profit-summary-item strong').textContent).toBe('¥30.00');
 expect(state.snapshot.rows).toHaveLength(2);
 await act(async()=>Simulate.change(container.querySelector('.profit-workspace-controls select'),{target:{value:'乙'}}));
 await act(async()=>supplierTrigger.click());
 expect([...scope.querySelectorAll('.supplier-filter-table tbody code')].map(el=>el.textContent)).toEqual(['货号B']);
 await act(async()=>[...scope.querySelectorAll('button')].find(button=>button.textContent==='完成选择').click());
 expect(container.querySelector('[data-testid="cost-scope"]').textContent).toBe('乙');
 expect(state.costSnapshot).toBe(state.snapshot);
 expect(container.querySelector('[aria-label="在当前范围搜索 SKC、SKU"]').value).toBe('T');
 expect(container.querySelector('[aria-label="按供方货号筛选"]').textContent).toBe('货号B');
});

it('keeps export above the unified details for a legacy cost URL while preserving the selected store and search', async () => {
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;localStorage.clear();
 container=document.createElement('div');document.body.append(container);root=createRoot(container);
 await act(async()=>root.render(<MemoryRouter initialEntries={['/profit?ledger=L&view=cost&store=乙&missing=0&q=T']}><ToastProvider><ProfitViewsContent/></ToastProvider></MemoryRouter>));
 expect(container.querySelector('[data-testid="cost-scope"]').textContent).toBe('乙');
 expect(container.querySelector('#monthly-report-section')).not.toBeNull();
 expect(container.querySelector('[data-testid="cost-scope"]')).not.toBeNull();
 expect(container.querySelector('.profit-workspace-controls select').value).toBe('乙');
 expect(container.querySelector('[aria-label="在当前范围搜索 SKC、SKU"]').value).toBe('T');
 expect(container.querySelector('#monthly-report-section').compareDocumentPosition(container.querySelector('[data-testid="cost-scope"]')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
 expect(container.querySelector('.profit-sales-disclosure')).toBeNull();
 expect(container.querySelector('.sales-analytics')).toBeNull();
});

it.each(['S',''])('opens the exact monthly SKU and store with parent "%s", including its cost evidence target', async skc => {
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const original=state.snapshot, base=original.rows[0];
 state.snapshot={...original,ledger:{...original.ledger,id:'FOCUS'},rows:[
   {...base,platformSkc:skc,platformSku:'A',store:'甲'},
   {...base,platformSkc:'S-more',platformSku:'A-extra',store:'甲'},
   {...base,platformSkc:'S',platformSku:'A',store:'乙'},
 ]};
 try {
   const href=productProfitHref({ledgerId:'FOCUS',skc:skc.toLowerCase(),sku:'a',stores:['甲']});
   container=document.createElement('div');document.body.append(container);root=createRoot(container);
   await act(async()=>root.render(<MemoryRouter initialEntries={[href]}><ToastProvider><ProfitViewsContent/></ToastProvider></MemoryRouter>));
   await act(async()=>new Promise(resolve=>requestAnimationFrame(resolve)));
   expect(container.querySelectorAll('.profit-variant-row')).toHaveLength(1);
   expect(container.querySelector('.profit-variant-row').textContent).not.toContain('A-extra');
   expect(state.reviewTarget).toMatchObject({ledgerId:'FOCUS',workspaceId:'W',store:'甲',platformSku:'A',mode:'details'});
 } finally { state.snapshot=original; }
});

it('reveals scoped missing rows from the adjacent filter and the whole month from the report action', async () => {
 globalThis.IS_REACT_ACT_ENVIRONMENT=true; localStorage.clear();
 container=document.createElement('div');document.body.append(container);root=createRoot(container);
 await act(async()=>root.render(<MemoryRouter initialEntries={['/profit?ledger=L&store=乙&missing=0&q=T']}><ToastProvider><ProfitViewsContent/></ToastProvider></MemoryRouter>));
 const button = label => [...container.querySelectorAll('button')].find(node => node.textContent === label);
 await act(async()=>button('只看缺成本').click());
 await act(async()=>new Promise(resolve=>requestAnimationFrame(resolve)));
 expect(container.querySelectorAll('.profit-variant-row')).toHaveLength(1);
 expect(button('只看缺成本').getAttribute('aria-pressed')).toBe('true');
 expect(container.querySelector('.profit-workspace-controls select').value).toBe('乙');
 expect(container.querySelector('[aria-label="在当前范围搜索 SKC、SKU"]').value).toBe('T');
 await act(async()=>button('补齐本月成本').click());
 await act(async()=>new Promise(resolve=>requestAnimationFrame(resolve)));
 expect(container.querySelectorAll('.profit-variant-row')).toHaveLength(2);
 expect(container.querySelectorAll('.profit-table thead')).toHaveLength(1);
 expect(document.activeElement).toBe(button('只看缺成本'));
 expect(container.querySelector('.profit-workspace-controls select').value).toBe('all');
 expect(container.querySelector('[aria-label="在当前范围搜索 SKC、SKU"]').value).toBe('');
 await act(async()=>button('全部').click());
 expect(button('全部').getAttribute('aria-pressed')).toBe('true');
});
