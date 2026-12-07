// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server';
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
    ['27 主店','63.10%','58.10%'],['27代采','64.86%','64.86%'],['27 店合计','64.29%','62.68%']]);
  expect(show(rows).at(-1)).toContain('扣款待齐');
});
it('shows pending costs and a dash when a denominator is zero',()=>{
  const view=show([product('27','0','-2'),product('27','4',null,true)]);
  expect(view.map(row=>row[3])).toEqual(['—','—','—']);
  expect(view.slice(1).map(row=>row[2])).toEqual(['待补成本','待补成本']);
});
