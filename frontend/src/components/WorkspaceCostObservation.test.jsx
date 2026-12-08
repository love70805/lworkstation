// @vitest-environment happy-dom
import { act } from 'react';
import 'fake-indexeddb/auto';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkspaceCostObservation from './WorkspaceCostObservation';
import { readTopCostProducts } from '../data/repositories/workspaceCostObservation';
vi.mock('../data/repositories/workspaceCostObservation', () => ({ readTopCostProducts: vi.fn() }));
let root, host;
const rows = [{key:'S', sku:'S', skc:'P', stores:['1'], mode:'weighted', period:'2026-08', ledgerId:'L/1', recentRevenue:'100', minUnit:'0', maxUnit:'0', profit:'0'}];
async function open(value) {
  await act(async () => { const details = host.querySelector('details'); details.open = value; details.dispatchEvent(new Event('toggle')); });
}
async function waitFor(selector) {
  await vi.waitFor(async () => {
    await act(async () => new Promise(resolve => setTimeout(resolve, 5)));
    expect(host.querySelector(selector)).toBeTruthy();
  });
}
beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; vi.clearAllMocks();
  readTopCostProducts.mockResolvedValue(rows);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); delete globalThis.IS_REACT_ACT_ENVIRONMENT; });

it('opens on entry, releases the view when closed and preserves navigation and manual toggling', async () => {
  readTopCostProducts.mockResolvedValue([{...rows[0],specifications:['白色 / S','灰色 / M']}]);
  const navigate = vi.fn();
  await act(async () => root.render(<WorkspaceCostObservation workspaceId="W" refresh={0} navigate={navigate} />));
  expect(host.querySelector('details').open).toBe(true);
  await waitFor('.reference-mini-row');
  expect(readTopCostProducts).toHaveBeenCalledWith('W');
  const firstRow=host.querySelector('.reference-mini-row');
  expect(firstRow.querySelector('strong').textContent).toBe('白色 / S、灰色 / M');
  expect(firstRow.querySelector('small.mono').textContent).toBe('S');
  await act(async () => host.querySelector('.reference-mini-row').click());
  const target = new URL(navigate.mock.calls[0][0], 'https://example.test');
  expect(target.pathname).toBe('/products/edit');
  expect(Object.fromEntries(target.searchParams)).toEqual({ledger:'L/1',sku:'S',skc:'P',mode:'weighted',store:'1'});
  await open(false); expect(host.querySelector('.reference-mini-row')).toBeNull();
  const calls = readTopCostProducts.mock.calls.length;
  await act(async () => root.render(<WorkspaceCostObservation workspaceId="W" refresh={1} navigate={navigate} />));
  expect(readTopCostProducts).toHaveBeenCalledTimes(calls);
  await open(true);
  await waitFor('.reference-mini-row');
});

it('shows loading and a retryable error without blocking overview rendering', async () => {
  let reject;
  readTopCostProducts.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  await act(async () => root.render(<WorkspaceCostObservation workspaceId="W" refresh={0} navigate={vi.fn()} />));
  await open(true);
  expect(host.querySelector('[role=status]').textContent).toContain('正在读取');
  await vi.waitFor(() => expect(typeof reject).toBe('function'));
  await act(async () => reject(Error('隔离测试读取失败')));
  await waitFor('[role=alert]');
  await act(async () => host.querySelector('[role=alert] button').click());
  await waitFor('.reference-mini-row');
});

it('shows applied prices and separates real zero and loss from incomplete costs', async () => {
  readTopCostProducts.mockResolvedValue([rows[0],
    {...rows[0],key:'2',minUnit:null,maxUnit:null,profit:null},
    {...rows[0],key:'3',stores:['1','2'],profit:null},
    {...rows[0],key:'4',stores:['1','2'],minUnit:'3.8',maxUnit:'4.02',profit:'-10.022'},
  ]);
  await act(async () => root.render(<WorkspaceCostObservation workspaceId="W" />));
  await open(true);
  await waitFor('.reference-mini-row');
  expect(host.textContent).toContain('2026-08');
  expect(host.querySelector('.reference-mini-row strong').textContent).toBe('S');
  expect(host.textContent).toContain('¥0.00');
  expect(host.textContent).toContain('待核成本');
  expect(host.textContent).toContain('部分待核');
  expect(host.textContent).toContain('¥3.80至 ¥4.02');
  expect(host.querySelector('.danger-text').textContent).toBe('-¥10.022');
});
