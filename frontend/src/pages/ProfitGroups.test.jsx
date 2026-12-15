// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProfitGroups from './ProfitGroups';
import { indexProfitRowsBySkc } from '../lib/profit';
import { clearProfitViewState } from '../lib/profitViewState';

const columns = [{ accessorKey: 'id', header: '平台 SKU', cell: ({ getValue }) => getValue() },
  ...['qty','revenue','unitCost','purchaseCost','warehouseCost','profit','costStatus'].map(id => ({ id, header:id, cell:() => null }))];
function makeGroup(index, count = 1) {
  const rows = Array.from({ length: count }, (_, variant) => ({
    groupKey: String(index), store: '甲', platformSkc: `SKC${index}`, groupSkc: `SKC${index}`,
    id: `SKU${index}-${variant + 1}`, platformSku: `SKU${index}-${String(variant + 1).padStart(3, '0')}`, qty: 1, finalizable: false,
  }));
  return indexProfitRowsBySkc(rows)[0];
}

let root, host;
beforeEach(() => {
  clearProfitViewState();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

const click = element => act(async () => element.click());
const render = props => act(async () => root.render(<ProfitGroups columns={columns} skcCount={props.groups.length}
  storeSkuCount={props.groups.reduce((count, group) => count + group.variants.length, 0)} {...props} />));
const pageToggle = () => host.querySelector('.profit-table-heading button');

it('reflects individually opening and closing the entire result set and jumps to later groups', async () => {
  const groups = [makeGroup(1), makeGroup(2)];
  await render({ groups });
  for (const toggle of host.querySelectorAll('.profit-group-toggle')) await click(toggle);
  expect(pageToggle().textContent).toBe('收起全部明细');
  expect(pageToggle().getAttribute('aria-expanded')).toBe('true');
  await click(pageToggle());
  expect(host.querySelector('.profit-variant-row')).toBeNull();
  await click(pageToggle());
  for (const toggle of host.querySelectorAll('.profit-group-toggle')) await click(toggle);
  expect(pageToggle().textContent).toBe('展开全部明细');
  await render({ groups: Array.from({ length: 38 }, (_, index) => makeGroup(index)) });
  const jump = host.querySelector('[aria-label="利润分组页码"]');
  await act(async () => { jump.value = '3'; jump.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.querySelector('.profit-group-toggle').textContent).toContain('SKC36');
  expect(host.querySelector('.profit-groups-pagination').textContent).toContain('4 / 4 页');
});

it('shows the original ratio for a repeating unit and keeps a real zero distinct', async () => {
  const groups = indexProfitRowsBySkc([{store:'甲', groupSkc:'A', platformSku:'SKU', qty:3, finalizable:true,
    unitCost:1/3, unitCostExact:'0.' + '3'.repeat(80), unitCostFraction:['1','3'], purchaseCostExact:'1', profitExact:'0'}]);
  await render({groups});
  const button = host.querySelector('button.precise-amount');
  expect(button.textContent).toBe('¥0.33');
  await act(async () => button.click());
  expect(document.querySelector('.amount-details').textContent).toContain('1 ÷ 3');
  expect(host.querySelector('.profit-positive').textContent).toBe('¥0.00');
});

it('displays grouped costs to cents and keeps the original amount accessible', async () => {
  const groups = indexProfitRowsBySkc([{store: '甲', groupSkc: 'A', platformSku: 'SKU1', qty: 1400,
    revenueExact: '23456.7891', warehouseCostExact:'123.4567', purchaseCostExact:'24567.8924', finalizable: true, profitExact: '-1234.56'}]);
  await render({ groups });
  const row = host.querySelector('.profit-group-summary');
  expect([...row.cells].slice(1).map(cell => cell.textContent)).toEqual(['1,400','¥23,456.7891','—','¥24,567.89','¥123.4567','¥-1,234.56','成本已齐']);
  expect(row.querySelector('.profit-negative').textContent).toBe('¥-1,234.56');
  await act(async () => row.querySelector('button.precise-amount').click());
  expect(document.querySelector('.amount-details').textContent).toContain('24567.8924');
  expect(row.querySelector('.profit-group-toggle').getAttribute('aria-expanded')).toBe('false');
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(document.querySelector('.amount-details')).toBeNull();
});

it('summarizes only visible groups, then refreshes the active page when a row changes', async () => {
  const readRevenue = vi.fn(() => '0.0099999999999999999');
  const rows = Array.from({ length: 13 }, (_, i) => ({ store: '甲', groupSkc: `SKC${i}`, platformSku: `SKU${i}`,
    qty: 1, revenueExact: '12.34', finalizable: true, profitExact: '1.25' }));
  Object.defineProperty(rows[12], 'revenueExact', { get: readRevenue });
  const groupCache = new WeakMap();
  const show = () => render({ groups: indexProfitRowsBySkc(rows), groupCache });
  await show();
  expect(readRevenue).not.toHaveBeenCalled();
  await click(host.querySelector('.profit-groups-pagination button:last-child'));
  expect(readRevenue).toHaveBeenCalledOnce();
  expect(host.querySelector('.profit-group-summary').cells[2].textContent).toBe('¥0.0099999999999999999');
  await show();
  expect(readRevenue).toHaveBeenCalledOnce();
  rows[12] = { ...rows[12], revenueExact: '2.58', finalizable: false };
  await show();
  const updated = host.querySelector('.profit-group-summary');
  expect(updated.cells[2].textContent).toBe('¥2.58');
  expect(updated.cells[4].textContent).toBe('待核对');
  expect(updated.cells[6].textContent).toBe('待核对');
  await click(updated.cells[6]);
  expect(host.querySelector('.profit-variant-row').cells).toHaveLength(columns.length);
});

it('shares a header across groups, keeps collapsed rows unmounted and restores the first page for a missing-cost request', async () => {
  const groups = Array.from({ length: 30 }, (_, index) => makeGroup(index));
  await render({ groups });
  expect(host.querySelectorAll('thead')).toHaveLength(1);
  expect(host.querySelectorAll('tbody')).toHaveLength(12);
  expect(host.querySelector('.profit-variant-row')).toBeNull();

  const groupButton = host.querySelector('.profit-group-toggle');
  expect(groupButton.tagName).toBe('BUTTON');
  expect(groupButton.getAttribute('aria-expanded')).toBe('false');
  await click(groupButton);
  expect(groupButton.getAttribute('aria-expanded')).toBe('true');
  expect(host.querySelector('.profit-variant-row').textContent).toBe('SKU0-1');
  const list = host.querySelector('.profit-groups-list');
  list.scrollIntoView = vi.fn();
  const area = list.querySelector('.table-wrap');
  area.scrollLeft = 60;
  const pages = host.querySelector('.profit-groups-pagination');
  expect(pages.textContent).toContain('共 30 个分组');
  await click(pages.querySelector('button:last-child'));
  expect(list.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'start', behavior: 'auto' });
  expect(area.scrollLeft).toBe(60);
  expect(host.querySelector('.profit-group-toggle').textContent).toContain('SKC12');
  expect(host.querySelector('.profit-variant-row')).toBeNull();

  await render({ groups, expandRequest: 1 });
  expect(host.querySelector('.profit-group-toggle').textContent).toContain('SKC0');
  expect(host.querySelectorAll('.profit-variant-row')).toHaveLength(12);
  expect(host.querySelectorAll('table')).toHaveLength(1);
  await click(host.querySelector('.profit-group-toggle'));
  expect(host.querySelectorAll('.profit-variant-row')).toHaveLength(11);
  await render({ groups, expandRequest: 2 });
  expect(host.querySelectorAll('.profit-variant-row')).toHaveLength(12);
});

it('pages large groups separately and uses the same column layout for every visible detail', async () => {
  const groups = [makeGroup(1, 43), makeGroup(2, 3)];
  groups[0].supplierNumber = '供方-1';
  groups[1].platformSkc = '';
  groups[1].supplierNumber = '供方-2';
  const detailColumns = [columns[0], { id: 'store', header: '店铺', cell: () => '甲' }];
  await render({ groups, columns: detailColumns });
  await click(pageToggle());
  const [first, second] = host.querySelectorAll('tbody');
  expect(host.querySelectorAll('thead th')).toHaveLength(2);
  expect(first.querySelector('th[scope="rowgroup"]').parentElement.cells).toHaveLength(2);
  expect(first.querySelectorAll('.profit-variant-row')).toHaveLength(20);
  expect(second.querySelectorAll('.profit-variant-row')).toHaveLength(3);
  expect(second.querySelector('.profit-group-toggle strong').textContent).toContain('供方货号 供方-2');
  expect(first.querySelector('.profit-group-toggle strong').textContent).toContain('供方货号 供方-1');
  expect(first.querySelector('.profit-variant-row').cells).toHaveLength(2);

  const page = first.querySelector('select');
  first.scrollIntoView = vi.fn();
  await act(async () => { page.value = '2'; page.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(first.querySelectorAll('.profit-variant-row')).toHaveLength(3);
  expect(first.querySelector('.profit-variant-row').cells[0].textContent).toBe('SKU1-41');
  expect(first.textContent).toContain('SKU1-43');
  expect(second.textContent).toContain('SKU2-1');
  expect(first.scrollIntoView).toHaveBeenCalledOnce();

  await click(pageToggle());
  expect(host.querySelectorAll('thead th')).toHaveLength(2);
  expect(host.querySelectorAll('.profit-variant-row')).toHaveLength(0);
});

it('keeps the bulk expansion across pages and remembers individual exceptions when returning', async () => {
  const props = { groups: Array.from({ length: 14 }, (_, index) => makeGroup(index)), stateKey: 'ledger-and-filter' };
  await render(props);
  const pages = host.querySelector('.profit-groups-pagination');
  const visibleRows = () => host.querySelectorAll('.profit-variant-row').length;
  await click(host.querySelector('.profit-group-toggle'));
  expect(pageToggle().textContent).toBe('展开全部明细');
  await click(pageToggle());
  expect(visibleRows()).toBe(12);
  expect(pageToggle().textContent).toBe('收起全部明细');
  await click(pages.querySelector('button:last-child'));
  expect(visibleRows()).toBe(2);
  await click(host.querySelector('.profit-group-toggle'));
  expect(visibleRows()).toBe(1);
  await click(pages.querySelector('button:first-of-type'));
  expect(visibleRows()).toBe(12);
  await click(pages.querySelector('button:last-child'));
  await act(async () => root.render(null));
  await render(props);
  expect(host.querySelector('.profit-group-toggle').textContent).toContain('SKC12');
  expect(visibleRows()).toBe(1);
  await click(pageToggle());
  await click(host.querySelector('.profit-groups-pagination button:first-of-type'));
  expect(visibleRows()).toBe(0);
});
