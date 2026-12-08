// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { Simulate } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import SalesAnalytics from './SalesAnalytics';
import { aggregateDailySales } from '../domain/salesAnalytics';
import { buildSalesMonth } from '../domain/salesChartModel';
import { aggregatePeriodSalesDetails as aggregateDailySalesDetails } from '../domain/salesPeriodDetails';
const mocks=vi.hoisted(()=>({month:vi.fn(),day:vi.fn()}));
vi.mock('../data/repositories/salesAnalyticsRepository',()=>({readLedgerSalesAnalytics:mocks.month,readLedgerPeriodSalesDetails:mocks.day,readWorkspaceSalesMonths:vi.fn(async()=>[])}));
let container,root;
const period='2026-08',date='2026-08-01';
const rows=Array.from({length:15},(_,i)=>({store:'甲',platformSku:`SKU-${String(i).padStart(2,'0')}`,platformSkc:`skc-${String(i).padStart(2,'0')}`,quantity:i+1,amount:15-i,sourceAddedDate:date,attribute:'红色',activityStatus:'known',activityRaw:'客单创建时间:2026-08-01 04:58:49, 参与活动:【shein全球大促】2026年「返校季」常规活动, 活动时间范围:2026-07-27 00:00:00~2026-08-10 23:59:59, 结算价格:13.25'}));
rows.push({store:'甲',platformSku:'OTHER-DAY',quantity:-0.5,amount:-0.009,sourceAddedDate:'2026-08-02'});
const props={workspaceId:'W',ledgerId:'L',stores:['甲','乙']};
const button=text=>[...container.querySelectorAll('button')].find(node=>node.textContent===text);
async function openDay(index=0){
 const bar=container.querySelectorAll('.sales-daily-bar')[index];
 if(bar.getAttribute('aria-pressed')!=='true')await click(bar);
 await click(button('查看明细'));
}
async function settle(){await act(async()=>{await new Promise(resolve=>setTimeout(resolve,25));});}
async function render(extra={}){await act(async()=>root.render(<SalesAnalytics {...props} {...extra}/>));await settle();}
async function click(node){await act(async()=>node.click());await settle();}
beforeEach(async()=>{
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;vi.resetAllMocks();
 mocks.month.mockImplementation(async()=>{
   const sourceRows = [...rows,{store:'乙',platformSku:'OTHER-STORE',amount:0,quantity:0,sourceAddedDate:'2026-08-02'}].map(row=>({...row,batchId:row.store}));
   const fullBatches = [{id:'甲',storeKey:'甲',count:rows.length},{id:'乙',storeKey:'乙',count:1}];
   return {...aggregateDailySales(sourceRows,{period,includeSkuStats:false}),chartMonth:buildSalesMonth({period,sourceRows},{fullBatches})};
 });
 mocks.day.mockImplementation(async scope=>aggregateDailySalesDetails(rows,{period,date:scope.date}));
 container=document.createElement('div');document.body.append(container);root=createRoot(container);await render();
});
afterEach(async()=>{await act(async()=>root.unmount());container.remove();});
it('hover/focus reads both exact values without database work; toggling/reopening does not recalculate month',async()=>{
 expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
 const bars = [...container.querySelectorAll('.sales-daily-bar')];
 expect(bars.map(bar => bar.textContent)).toEqual(bars.map(bar => bar.dataset.date.slice(8)));
 await act(async () => bars[0].focus());
 expect(container.querySelector('.sales-hover-summary').textContent).toContain('销售原额 ¥120');
 await act(async()=>Simulate.mouseEnter(container.querySelectorAll('.sales-daily-bar')[1]));
 await act(async()=>Simulate.mouseMove(bars[1], { movementX: 14 }));
 expect(container.querySelector('.sales-hover-summary').textContent).toContain('¥-0.009 · 销量 -0.5 件');
 expect(mocks.day).not.toHaveBeenCalled();
 const negative=container.querySelector('.is-negative');expect(negative.style.top).toBe(container.querySelector('.sales-zero-line').style.top);
 await openDay();expect(container.querySelector('.sales-day-details').textContent).not.toContain('OTHER-DAY');
 await act(async()=>Simulate.change(container.querySelector('[aria-label="趋势指标"]'),{target:{value:'units'}}));expect(mocks.day).toHaveBeenCalledTimes(1);expect(mocks.month).toHaveBeenCalledTimes(1);
 await click(button('返回趋势'));await openDay();expect(mocks.month).toHaveBeenCalledTimes(1);
 await act(async()=>Simulate.keyDown(container.querySelector('.sales-day-details'),{key:'Escape'}));expect(container.querySelector('.sales-day-details')).toBeNull();
});
it('paginates selected-period SKCs and searches without changing totals',async()=>{
 await openDay();await click(container.querySelector('.sales-store-entry'));await click(button('查看商品明细'));expect(container.querySelectorAll('tbody tr')).toHaveLength(5);
 expect(container.querySelector('tbody tr').textContent).toContain('skc-00');
 expect(container.querySelector('.sales-activities')).toBeNull();
 expect(container.querySelector('tbody tr strong').textContent).toBe('skc-00');
 await click(button('下一页'));expect(container.querySelectorAll('tbody tr')).toHaveLength(5);
 const sort=container.querySelector('.sales-details-controls select');await act(async()=>Simulate.change(sort,{target:{value:'quantityExact'}}));
 expect(container.querySelector('tbody tr').textContent).toContain('skc-14');
 const before=container.querySelector('.sales-details-heading p').textContent;
 await act(async()=>Simulate.change(container.querySelector('.sales-details-controls input'),{target:{value:'SKC-03'}}));
 expect(container.querySelectorAll('tbody tr')).toHaveLength(1);expect(container.querySelector('.sales-details-heading p').textContent).toBe(before);
 expect(container.querySelector('.sales-result-count').textContent).toBe('匹配 1/15 款商品');
});
it.each([{store:'乙'},{ledgerId:'new-month'},{workspaceId:'other-workspace'}])('discards a late day response after scope changes %j',async next=>{
 let finish;mocks.day.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 await openDay();expect(container.textContent).toContain('正在读取 2026-08-01');
 await render(next);expect(container.querySelector('.sales-day-details')).toBeNull();
 await act(async()=>finish(aggregateDailySalesDetails(rows,{period,date})));await settle();
 expect(container.querySelector('.sales-day-details')).toBeNull();expect(container.querySelector('[aria-pressed=true].sales-daily-bar')).toBeNull();
});
it('keeps store parent-controlled, displays async wait/failure and clears selection on change request',async()=>{
 let fail;const change=vi.fn(()=>new Promise((_,reject)=>{fail=reject;}));await render({onStoreChange:change});await openDay();
 const select=container.querySelector('[aria-label="每日销售店铺"]');await act(async()=>Simulate.change(select,{target:{value:'乙'}}));
 expect(change).toHaveBeenCalledWith('乙');expect(select.value).toBe('all');expect(select.disabled).toBe(true);expect(container.querySelector('.sales-day-details')).toBeNull();
 await act(async()=>fail(new Error('切换失败')));expect(container.textContent).toContain('切换失败');expect(select.disabled).toBe(false);
 await render({store:'乙',onStoreChange:()=>{}});expect(container.textContent).not.toContain('切换失败');
});
it('distinguishes a known zero day from an unlocated unknown day',async()=>{
 await openDay(2);expect(container.textContent).toContain('当天已知销售额与销量为 0');
 await click(button('返回趋势'));mocks.day.mockResolvedValueOnce(aggregateDailySalesDetails([],{period,date}));
 await openDay();expect(container.querySelector('.sales-day-details').textContent).toContain('销售原额 待查 · 销量 待查');
});
it('uses the period read contract for date clicks and refreshes it when the scope reloads',async()=>{
 mocks.month.mockImplementation(async()=>({...aggregateDailySales(rows,{period,includeSkuStats:false}),sourceRows:rows}));
 await render({ledgerId:'cached'});
 await openDay();
 expect(container.querySelector('tbody tr strong').textContent).toBe('skc-00');
 await click(button('返回趋势'));
 await openDay(1);
 expect(container.querySelector('.sales-details-heading p').textContent).toContain('¥-0.009');
 expect(mocks.day).toHaveBeenCalledTimes(2);
 mocks.month.mockImplementation(async()=>({...aggregateDailySales([],{period,includeSkuStats:false}),sourceRows:[]}));
 await render({ledgerId:'empty'});await openDay();
 expect(container.querySelector('.sales-day-details').textContent).toContain('待查');
 expect(container.querySelector('tbody')).toBeNull();
});
