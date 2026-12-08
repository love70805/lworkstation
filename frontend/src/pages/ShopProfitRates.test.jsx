// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { expect, it } from 'vitest';
import ShopProfitRates from './ShopProfitRates';

const ledger={id:'L',workspaceId:'W',period:'2026-11'};
const state={ledgerId:'L',workspaceId:'W',data:{ledger,deduction:{coveredStores:['27']},adoptedRows:[{kind:'deduction',store:'27',signedAmountExact:'1'}]}};
const product=(store,revenueExact,profitExact,procurement=false)=>({store,platformSku:'SKU',revenueExact,profitExact,quantityExact:'1',
  ...(procurement ? {sourceKind:'store_procurement'} : {})});
function show(rows,store='all') {
  const host=document.createElement('div');
  host.innerHTML=renderToStaticMarkup(<ShopProfitRates rows={rows} store={store} state={state} ledger={ledger}/>);
  return [...host.querySelectorAll('tbody tr')].map(row=>[...row.cells].map(cell=>cell.textContent));
}
it('uses separate and combined revenue denominators and deducts once for the actual shop',()=>{
  const rows=[product('27','20','12.62'),product('27','42','27.24',true),product('627','5','2')];
  const view=show(rows,'27');
  expect(view.map(row=>[row[0],row[3],row[5]])).toEqual([
    ['27 店合计','64.29%','62.68%'],['27 主店','63.10%','58.10%'],['27代采','64.86%','64.86%']]);
  expect(show(rows).at(-1)).toContain('扣款待齐');
});
it('shows pending costs and a dash when a denominator is zero',()=>{
  const view=show([product('27','0','-2'),product('27','4',null,true)]);
  expect(view.map(row=>row[3])).toEqual(['—','—','—']);
  expect([view[0][2],view[2][2]]).toEqual(['待补成本','待补成本']);
});

it('expands each actual shop independently while keeping its combined rate visible',async()=>{
  const host=document.createElement('div');
  const root=createRoot(host);
  const prior=globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const rows=[product('27','20','10'),product('27','10','8',true),product('627','12','3',true),product('20','5','2')];
  try {
    await act(async()=>root.render(<ShopProfitRates rows={rows} store="all" state={state} ledger={ledger}/>));
    const toggles=[...host.querySelectorAll('tbody button')];
    expect(toggles.map(button=>button.textContent)).toEqual(['27 店合计','627 店合计']);
    const details=button=>host.querySelector('[id="'+button.getAttribute('aria-controls')+'"]');
    const shown=()=>[...host.querySelectorAll('tbody:not([hidden]) th')].map(cell=>cell.textContent);
    expect(shown()).toEqual(['20','27 店合计','627 店合计']);
    expect(toggles[0].closest('tr').textContent).toContain('60.00%');
    await act(async()=>toggles[0].click());
    expect(toggles[0].getAttribute('aria-expanded')).toBe('true');
    expect(shown()).toEqual(['20','27 店合计','27 主店','27代采','627 店合计']);
    await act(async()=>toggles[1].click());
    await act(async()=>toggles[0].click());
    expect(details(toggles[0]).hidden).toBe(true);
    expect(details(toggles[1]).hidden).toBe(false);
    expect(shown()).toEqual(['20','27 店合计','627 店合计','627代采']);
  } finally {
    await act(async()=>root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT=prior;
  }
});
