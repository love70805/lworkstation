// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AppShell from './AppShell';
import { ToastProvider } from './UI';
import { buildProfitQuery, filterProfitRowsByScope, readProfitFilter } from '../lib/profitFilter';
import { readAccountingMode } from '../data/repositories/inventoryAccountingRepository';
import { db as localDb } from '../data/db/clientDatabase';
const mocks=vi.hoisted(()=>({member:vi.fn(),ledger:vi.fn(),create:vi.fn(),record:vi.fn(),save:vi.fn()}));
vi.mock('../data/database',()=>({db:{ledgers:{get:mocks.ledger}},getActiveMemberContext:mocks.member,getWorkspaceOperationalSummary:vi.fn(),createWorkspaceBackupPayload:mocks.create,recordWorkspaceBackupExport:mocks.record}));
vi.mock('../hooks/useSystemSnapshot',()=>({useSystemSnapshot:()=>({status:'error',data:null,error:'只读检查样例',refresh:async()=>({status:'error',error:'只读检查样例'})})}));
vi.mock('../hooks/useCloudAuth',()=>({useCloudAuth:()=>({user:null})}));
vi.mock('./CloudAuthDialog',()=>({default:()=>null}));
vi.mock('./ErpBackgroundNotice',()=>({default:()=>null}));
let host,root;
const button=text=>[...host.querySelectorAll('button')].find(node=>node.textContent===text||node.getAttribute('aria-label')===text);
async function waitFor(assertion){await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});await vi.waitFor(assertion);}
beforeEach(async()=>{
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;vi.resetAllMocks();localStorage.clear();
 mocks.member.mockRejectedValue(new Error('月份读取失败样例'));
 mocks.ledger.mockResolvedValue({id:'L',workspaceId:'W'});
 mocks.create.mockResolvedValue({generatedAt:'2026-10-14T00:00:00Z',recordCount:2,tables:{}});
 window.shopeersDesktopRuntime={desktop:true,saveBackup:mocks.save};
 host=document.createElement('div');document.body.append(host);root=createRoot(host);
 await act(async()=>root.render(<MemoryRouter initialEntries={['/diagnostics?ledger=L&store=A']}><ToastProvider><AppShell><p>系统检查可继续使用</p></AppShell></ToastProvider></MemoryRouter>));
});

function CurrentScope({ rows }) {
 const location=useLocation();
 const filter=readProfitFilter(new URLSearchParams(location.search),'L',{workspaceId:'W'});
 return <output>{JSON.stringify(filterProfitRowsByScope(rows,filter).map(row=>row.platformSku))}</output>;
}
it.each(['per-store','large','empty'])('preserves the %s supplier selection after clicking the profit sidebar',async kind=>{
 mocks.member.mockResolvedValue({workspaceId:'W'});
 const rows=[{store:'甲店',supplierNumber:'DEMO-X',platformSku:'EXCLUDED'},{store:'乙店',supplierNumber:'DEMO-X',platformSku:'INCLUDED'},
  ...Array.from({length:100},(_,index)=>({store:'乙店',supplierNumber:`DEMO-${index}`,platformSku:`SKU-${index}`}))];
 const filter=kind==='per-store'?{supplierSelection:['DEMO-X'],supplierStoreSelection:[rows[1]]}:kind==='large'?{supplierSelection:rows.slice(2).map(row=>row.supplierNumber)}:{supplierSelection:[],supplierStoreSelection:[]};
 const query=buildProfitQuery({ledgerId:'L',workspaceId:'W',...filter});query.set('store','all');query.set('missing','0');
 const expected=JSON.stringify(filterProfitRowsByScope(rows,filter).map(row=>row.platformSku));
 await act(async()=>root.render(<MemoryRouter key={kind} initialEntries={['/profit?'+query]}><ToastProvider><AppShell><CurrentScope rows={rows}/></AppShell></ToastProvider></MemoryRouter>));
 await waitFor(()=>expect(host.querySelector('a[href*="supplier_scope="]')).not.toBeNull());
 expect(host.querySelector('output').textContent).toBe(expected);
 const link=[...host.querySelectorAll('a')].find(node=>node.textContent.includes('利润核算'));
 await act(async()=>link.click());
 expect(host.querySelector('output').textContent).toBe(expected);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();delete window.shopeersDesktopRuntime;delete globalThis.IS_REACT_ACT_ENVIRONMENT;});
it('keeps the page available when navigation reads fail and restores scoped links after retry',async()=>{
 await waitFor(()=>expect(host.querySelector('.system-check-error')?.textContent).toContain('月份读取失败样例'));
 expect(host.textContent).toContain('系统检查可继续使用');expect(host.querySelector('a[href="/profit"]')).not.toBeNull();
 mocks.member.mockResolvedValue({workspaceId:'W'});
 await act(async()=>button('重试月份导航').click());
 await waitFor(()=>expect(host.querySelector('a[href="/profit?ledger=L&store=A"]')).not.toBeNull());
 expect(host.querySelector('.system-check-error')).toBeNull();
});
it('keeps ledger filters on the ledger page and uses the independent home destination',async()=>{
 mocks.member.mockResolvedValue({workspaceId:'W'});
 await act(async()=>root.render(<MemoryRouter key="ledger" initialEntries={['/workspace?ledger=L&store=A']}><ToastProvider><AppShell /></ToastProvider></MemoryRouter>));
 const links=()=>host.querySelector('nav[aria-label="主导航"]');
 const current=()=>[...links().querySelectorAll('[aria-current="page"]')].map(link=>link.title);
 await waitFor(()=>expect(links().querySelector('a[href="/ledger?ledger=L&store=A"]')).not.toBeNull());
 await act(async()=>links().querySelector('[title="月度账本"]').click());
 expect(current()).toEqual(['月度账本']);
 expect(button('返回上一级')).toBeUndefined();
 await act(async()=>links().querySelector('a[href="/workspace"]').click());
 expect(current()).toEqual(['工作区首页']);
});
it('also contains a failed ledger read and never carries unverified scope into links',async()=>{
 await waitFor(()=>expect(button('重试月份导航')).toBeTruthy());
 mocks.member.mockResolvedValue({workspaceId:'W'});mocks.ledger.mockRejectedValue(new Error('账本读取失败样例'));
 await act(async()=>button('重试月份导航').click());
 await waitFor(()=>expect(host.querySelector('.system-check-error')?.textContent).toContain('账本读取失败样例'));
 expect(host.querySelector('a[href="/profit"]')).not.toBeNull();
});
it('reports a saved settings backup separately from a failed record registration',async()=>{
 mocks.save.mockResolvedValue({status:'saved',fileName:'settings-backup.json',sizeBytes:20});mocks.record.mockRejectedValue(new Error('登记失败样例'));
 await act(async()=>button('打开账户菜单').click());await act(async()=>button('工作区偏好').click());
 const exportButton=[...host.querySelectorAll('button')].find(node=>node.textContent.includes('导出本机备份'));
 await act(async()=>{exportButton.click();exportButton.click();});
 expect(mocks.save).toHaveBeenCalledOnce();
 expect(host.querySelector('.toast-warning').textContent).toContain('备份文件已保存：settings-backup.json');
 expect(host.querySelector('.system-operation-warning').textContent).toContain('备份文件已保存');
  expect(host.textContent).not.toContain('备份导出失败');
});
it('toggles the sidebar immediately on every click and never changes accounting from the sidebar logo',async()=>{
 await localDb.settings.delete('inventory-accounting:W');
 mocks.member.mockResolvedValue({workspaceId:'W'});
 await act(async()=>root.render(<MemoryRouter key="secret-entry" initialEntries={['/workspace']}><ToastProvider><AppShell><p>盘点工作台</p></AppShell></ToastProvider></MemoryRouter>));
 await waitFor(()=>expect(host.querySelector('a[href="/profit"]')).not.toBeNull());
 const logo=host.querySelector('.brand-toggle');
 for(let index=0;index<7;index++){
   const previous=logo.getAttribute('aria-expanded');
   await act(async()=>logo.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1})));
   expect(logo.getAttribute('aria-expanded')).not.toBe(previous);
 }
 expect(await readAccountingMode('W')).toBe('weighted');
 expect(host.querySelector('.avatar-button .avatar').style.transform).toBe('');
 expect(host.textContent).not.toMatch(/最低|开发者|切换核算/);
 await localDb.settings.delete('inventory-accounting:W');
});

it('retains session navigation when saving the sidebar preference fails',async()=>{
 const storage = vi.fn(() => { throw new Error('unavailable'); });
 vi.stubGlobal('localStorage', { getItem:()=>null, setItem:storage });
 try {
  const toggle = host.querySelector('.brand-toggle');
  const expanded = toggle.getAttribute('aria-expanded');
  await act(async()=>toggle.click());
  expect(toggle.getAttribute('aria-expanded')).not.toBe(expanded);
  expect(storage).toHaveBeenCalledWith('shopeers-sidebar-collapsed',expanded);
 } finally { vi.unstubAllGlobals(); }
});
it('restores focus and scroll position at the top of a long page',async()=>{
 const scroll = vi.spyOn(window,'scrollTo').mockImplementation(()=>{});
 const y = vi.spyOn(window,'scrollY','get').mockReturnValue(480);
 try {
  await act(async()=>window.dispatchEvent(new Event('scroll')));
  await act(async()=>button('返回顶部').click());
  expect(document.activeElement).toBe(host.querySelector('#main-content'));
  expect(scroll).toHaveBeenCalledWith({top:0,behavior:'auto'});
  y.mockReturnValue(0);
  await act(async()=>window.dispatchEvent(new Event('scroll')));
  expect(button('返回顶部')).toBeUndefined();
 } finally { y.mockRestore(); scroll.mockRestore(); }
});
it('keeps a manual sidebar choice across compact-width navigation, resizing and remounting',async()=>{
 const listeners=new Set();
 const media={matches:true,addEventListener:(_event,listener)=>listeners.add(listener),removeEventListener:(_event,listener)=>listeners.delete(listener)};
 const original=window.matchMedia.bind(window);
 const spy=vi.spyOn(window,'matchMedia').mockImplementation(query=>query==='(max-width: 1200px)'?media:original(query));
 const mount=key=>act(async()=>root.render(<MemoryRouter key={key} initialEntries={['/workspace']}><ToastProvider><AppShell><p>导航验收</p></AppShell></ToastProvider></MemoryRouter>));
 try {
  await mount('compact-default');
  expect([...host.querySelectorAll('[aria-label="展开导航"]')]).toEqual([host.querySelector('.brand-toggle')]);
  expect(host.querySelector('.brand-toggle svg')).toBeNull();
  expect(localStorage.getItem('shopeers-sidebar-collapsed')).toBeNull();
  await act(async()=>button('展开导航').click());
  expect(localStorage.getItem('shopeers-sidebar-collapsed')).toBe('false');
  await act(async()=>host.querySelector('a[href="/products"]').click());
  expect(button('折叠导航')?.getAttribute('aria-expanded')).toBe('true');
  await mount('remember-expanded');
  expect(button('折叠导航')).toBeTruthy();
  await act(async()=>{media.matches=false;listeners.forEach(listener=>listener());});
  await act(async()=>button('折叠导航').click());
  await act(async()=>{media.matches=true;listeners.forEach(listener=>listener());});
  await mount('remember-collapsed');
  expect(button('展开导航')?.getAttribute('aria-expanded')).toBe('false');
  expect(localStorage.getItem('shopeers-sidebar-collapsed')).toBe('true');
 } finally { spy.mockRestore(); }
});

it('uses window width only until the user chooses a sidebar state',async()=>{
 const listeners=new Set();
 const media={matches:false,addEventListener:(_event,listener)=>listeners.add(listener),removeEventListener:(_event,listener)=>listeners.delete(listener)};
 const original=window.matchMedia.bind(window);
 const spy=vi.spyOn(window,'matchMedia').mockImplementation(query=>query==='(max-width: 1200px)'?media:original(query));
 try {
  await act(async()=>root.render(<MemoryRouter key="auto-sidebar"><ToastProvider><AppShell><p>自动导航</p></AppShell></ToastProvider></MemoryRouter>));
  expect(button('折叠导航')).toBeTruthy();
  await act(async()=>{media.matches=true;listeners.forEach(listener=>listener());});
  expect(button('展开导航')).toBeTruthy();
  await act(async()=>{media.matches=false;listeners.forEach(listener=>listener());});
  expect(button('折叠导航')).toBeTruthy();
  expect(localStorage.getItem('shopeers-sidebar-collapsed')).toBeNull();
 } finally { spy.mockRestore(); }
});
