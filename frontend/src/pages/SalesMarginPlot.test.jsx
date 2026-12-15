// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { marginChartMonths, salesBarMetric, salesScale, salesGroupedScale, salesOverviewMonths } from '../domain/salesChartModel';
import { SalesMonthChart, SalesGroupedMonthChart } from './SalesMonthChart';

let root, container;
const metric = 'marginExact';
const bar = salesBarMetric(metric);
const month = (period, amounts) => {
  const segments = amounts.map((profit, index) => ({
    key:String(20+index), store:String(20+index), revenueExact:'100', profitExact:String(profit),
  }));
  return { period, ledgerId:period, coverage:'complete', monthlySegments:segments,
    monthTotalsExact:{revenueExact:String(amounts.length*100),profitExact:String(amounts.reduce((s,p)=>s+p,0))},
    daily:[],
  };
};
const one = selector => container.querySelector(selector);
const all = selector => [...container.querySelectorAll(selector)];
const click = el => act(async()=>el.click());

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

it('pairs one daily product amount with each computable rate and pins extremes without opening details', async () => {
  const source = month('2026-10',[20]);
  const entries = [
    {revenueExact:'100',profitExact:'304',salesProfitExact:'4',dispatchAmountExact:'300'},
    {revenueExact:'200',profitExact:'30'},
    {revenueExact:'0',profitExact:'-3'},
    {revenueExact:'40',profitExact:null},
    {revenueExact:'50',profitExact:'0'},
    {revenueExact:'60',profitExact:'-12'},
  ];
  source.daily = entries.map((entry,i)=>({...entry,status:'data',date:source.period+'-0'+(i+1),segments:[]}));
  const months = marginChartMonths([source],true);
  const props = { months, metric, scale:salesScale(months,bar), onPin:vi.fn(), onSelect:vi.fn() };
  const render = pinnedDate => act(async()=>root.render(<SalesMonthChart {...props} pinnedDate={pinnedDate}/>));
  await render();
  const slots = all('.sales-daily-bar');
  expect(slots).toHaveLength(6);
  expect(slots.map(el=>!!el.querySelector('.sales-margin-point'))).toEqual([true,true,false,false,true,true]);
  expect(slots.map(el=>!!el.querySelector('.sales-stack-segment'))).toEqual([true,true,true,false,true,true]);
  expect(slots[0].getAttribute('aria-label')).toContain('商品利润率 4.00% · 商品利润 ¥4.00');
  expect(one('.sales-margin-curve path').getAttribute('d').match(/[ML]/g)).toEqual(['M','L','M','L']);
  await act(async()=>Simulate.mouseEnter(slots[0]));
  expect(one('.sales-tooltip-compact-summary').textContent).toBe('商品利润率 4.00% · 商品利润 ¥4.00 · 销售原额 ¥100.00');
  await act(async()=>Simulate.mouseLeave(slots[0]));
  const [high,low] = all('.sales-margin-extremes button');
  expect(high.textContent).toContain('15.00%');
  expect(low.textContent).toContain('-20.00%');
  await click(high);
  expect(props.onPin).toHaveBeenLastCalledWith('2026-10-02');
  await render('2026-10-02');
  expect(high.getAttribute('aria-pressed')).toBe('true');
  expect(one('.sales-pin-value').textContent).toContain('15.00%');
  await click(high);
  expect(props.onPin).toHaveBeenLastCalledWith(null);
  await click(low);
  expect(props.onPin).toHaveBeenLastCalledWith('2026-10-06');
  expect(props.onSelect).not.toHaveBeenCalled();
  await click(slots[1]);
  expect(props.onSelect).toHaveBeenCalledWith('2026-10-02');
});

it('refreshes the text, point and bar when the same date is filtered or its cost changes', async () => {
  const render = async (store, profitExact) => {
    const source = month('2026-10',[20]);
    const value = { revenueExact:'100', profitExact };
    source.daily = [{...value, date:'2026-10-01', status:'data', segments:[{...value, store, key:store}]}];
    const months = marginChartMonths([source],true);
    await act(async()=>root.render(<SalesMonthChart months={months} metric={metric} scale={salesScale(months,bar)}/>));
    return one('.sales-daily-bar').getAttribute('aria-label');
  };
  expect(await render('A','71')).toContain('A 商品利润率 71.00%');
  expect(await render('B','-9')).toContain('B 商品利润率 -9.00%');
  expect(one('.sales-stack-segment.is-negative')).not.toBeNull();
  expect(await render('B',null)).toContain('B 商品利润率 待核');
  expect(one('.sales-margin-point')).toBeNull();
  expect(one('.sales-stack-segment')).toBeNull();
  expect(await render('B','0')).toContain('B 商品利润率 0.00%');
  expect(one('.sales-margin-point')).not.toBeNull();
  expect(one('.sales-zero-tick')).not.toBeNull();
});

it('does not imply a trend for unavailable, isolated or indistinguishable values', async () => {
  for (const values of [[null,null],[null,'0'],['1.001','1.002']]) {
    const source = month('2026-10',[20]);
    source.daily = values.map((profitExact,i)=>({profitExact,revenueExact:'100',status:'data',date:'2026-10-0'+(i+1),segments:[]}));
    const months = marginChartMonths([source],true);
    await act(async()=>root.render(<SalesMonthChart months={months} metric={metric} scale={salesScale(months,bar)} onPin={vi.fn()}/>));
    expect(one('.sales-margin-extremes')).toBeNull();
    expect(Boolean(one('.sales-combo-empty'))).toBe(values.every(x=>x==null));
    if (values[0] == null) expect(one('.sales-margin-curve')).toBeNull();
  }
});

it('joins months for the same scope only, keeps single-month actions and never joins unrelated stores', async () => {
  const onSelect = vi.fn(), onPin = vi.fn();
  const render = (source,mode='comparison',monthPin=null) => {
    const months = marginChartMonths(mode==='overview' ? salesOverviewMonths(source) : source,false);
    const props = {months,mode,metric,onSelect,onPin,monthPin,scale:salesGroupedScale(months,bar,{monthly:true})};
    return act(async()=>root.render(<SalesGroupedMonthChart {...props}/>));
  };
  const aug = month('2026-08',[30,50]), sep = month('2026-09',[-10,0]);
  await render([aug,sep]);
  expect(all('.sales-margin-point')).toHaveLength(4);
  expect(one('.sales-margin-curve')).toBeNull();
  await click(one('[data-chart-store="21"] .sales-margin-point'));
  expect(onSelect).not.toHaveBeenCalled();
  expect(onPin).toHaveBeenLastCalledWith({ledgerId:aug.ledgerId,shop:'21'});
  await render([aug,sep],'comparison',onPin.mock.calls.at(-1)[0]);
  expect(one('.sales-shop-pin strong').textContent).toBe('50.00%');
  await click(one('.sales-open-pinned'));
  expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({period:aug.period}),'21');
  await render([aug,sep],'overview');
  expect(all('.sales-margin-column-value').map(el=>el.textContent)).toEqual(['40.00%','-5.00%']);
  expect(one('.sales-margin-curve')).not.toBeNull();
  await render([aug],'overview');
  expect(one('.sales-single-margin').textContent).toContain('40.00%');
  expect(one('[data-chart-store]')).toBeNull();
  await click(one('.sales-single-actions button'));
  expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({period:aug.period}));
  await render([month('2026-09',[-10])]);
  expect(one('.sales-single-margin').textContent).toContain('-10.00%');
  await click(one('[data-chart-store]'));
  expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({period:sep.period}),'20');
  await render([month('2026-09',[-10]),month('2026-10',[15])]);
  expect(one('.sales-margin-curve')).not.toBeNull();
});
