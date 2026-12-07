// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/UI';
import { PROCUREMENT } from '../domain/procurementIdentity';
import { procurementProfitsByStore } from '../domain/storeProcurement';
import StoreProcurementEditor from './StoreProcurementEditor';

const mock = vi.hoisted(() => ({ read:vi.fn(), preview:vi.fn(), save:vi.fn() }));
vi.mock('../lib/storeProcurementImport', () => ({ readProcurementWorkbook:mock.read }));
vi.mock('../data/repositories/profitRepository', () => ({ previewSalesImports:mock.preview, saveSalesImports:mock.save }));
let root, host;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  vi.clearAllMocks();
});
it('preselects the store, previews the selected goods, then confirms and displays separate priced totals', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const lines = ['甲','乙'].map((store,i) => ({store,sourceKind:PROCUREMENT,canonicalPlatformSku:'SKU',quantityExact:'2',revenueExact:'20',
    unitCostExact:i ? null : '3',purchaseCostExact:i ? null : '6',warehouseCostExact:'1.4',profitExact:i ? null : '12.6'}));
  const state = {ledger:{id:'L',workspaceId:'W',period:'2026-11'},stores:['甲','乙'],procurement:{count:2,
    stores:['甲','乙'].map(store=>({store,count:1,quantity:'2',revenue:'20'}))}};
  const close = vi.fn();
  host = document.createElement('div');document.body.append(host);root = createRoot(host);
  await act(async () => root.render(<ToastProvider><StoreProcurementEditor state={state} profits={procurementProfitsByStore(lines)} defaultStore="乙" onClose={close}/></ToastProvider>));
  expect(host.textContent).toContain('商品成本 ¥6.00 · 代采利润 ¥12.60');
  expect(host.textContent).toContain('1 个 SKU 待补成本');
  mock.read.mockResolvedValue({fileHash:'h',fileName:'source.xlsx',recordCount:3,records:['A','B','C'].map((supplierNumber,i)=>({
    supplierNumber,sourceAddedDate:i===2?'2026-10-31':'2026-11-01',sourceRow:i+2,orderId:'bill',platformSku:'sku',
    platformSkc:'skc',quantityExact:'1',amountExact:'9'}))});
  const plan={items:[{itemId:'h',storeName:'乙',fileName:'source.xlsx',addedGroupCount:0,replacedGroupCount:1}],requiresOverwrite:true,targetSignature:'target'};
  mock.preview.mockResolvedValue(plan);
  mock.save.mockResolvedValue({items:[{status:'completed'}]});
  const button = name => [...host.querySelectorAll('button')].find(node=>node.textContent===name);
  await act(async()=>Simulate.change(host.querySelector('input[type=file]'),{target:{files:[{name:'source.xlsx'}]}}));
  expect(host.querySelector('input[list]').value).toBe('乙');
  expect(button('预览代采导入').disabled).toBe(true);
  await act(async()=>Simulate.change(host.querySelector('input[type=search]'),{target:{value:'A'}}));
  expect(host.textContent).toContain('1 行 · 1 件 · 货款 ¥9.00');
  await act(async()=>button('预览代采导入').click());
  expect(mock.preview).toHaveBeenCalledWith(expect.objectContaining({period:'2026-11',targetLedgerId:'L',items:[expect.objectContaining({storeName:'乙',rows:[expect.objectContaining({supplierNumber:'A'})]})]}));
  expect(mock.save).not.toHaveBeenCalled();
  await act(async()=>button('确认更新代采明细').click());
  expect(mock.save).toHaveBeenCalledWith(expect.objectContaining({preview:plan,overwriteSignature:'target'}));
  expect(close).toHaveBeenCalledOnce();
});
