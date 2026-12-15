// @vitest-environment happy-dom
import { act } from 'react';
import 'fake-indexeddb/auto';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MonthlyCostDetails from './MonthlyCostDetails';
import { readWorkspaceCostObservation, readObservationEvidence } from '../data/repositories/workspaceCostObservation';
vi.mock('../data/repositories/workspaceCostObservation', () => ({ readWorkspaceCostObservation: vi.fn(), readObservationEvidence:vi.fn() }));
let root, host;
const ledger = {id:'L/1',period:'2030-01', accountingMode:'weighted'};
const scope = {workspaceId:'W',selected:ledger,store:'all'};
const product = {platformSku:'SKU',platformSkc:'SKC',store:'01',costSource:'manual_override',unitCostExact:'0.00123',quantityExact:'2',purchaseCostExact:'0.00246',revenueExact:'10',warehouseCostExact:'1.4',profitExact:'8.59754'};
const rows=[product,{...product,store:'02',unitCostExact:null,purchaseCostExact:null,profitExact:null}];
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
  readWorkspaceCostObservation.mockResolvedValue({ rows, ledger });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); delete globalThis.IS_REACT_ACT_ENVIRONMENT; });

it('reads the selected month lazily, distinguishes missing from zero and opens the matching store and SKU', async () => {
  const navigate = vi.fn();
  await act(async () => root.render(<MonthlyCostDetails scope={scope} refresh={0} navigate={navigate} />));
  expect(readWorkspaceCostObservation).not.toHaveBeenCalled();
  expect(host.querySelector('details').open).toBe(false);
  await open(true);
  await waitFor('.cost-check-row');
  expect(readWorkspaceCostObservation).toHaveBeenCalledWith({workspaceId:'W',ledgerId:'L/1',store:'all'});
  expect(readObservationEvidence).not.toHaveBeenCalled();
  const items=host.querySelectorAll('.cost-check-row');
  expect(items).toHaveLength(2);
  expect(items[0].textContent).toContain('¥0.00');
  expect(items[1].textContent).toContain('待核');
  readObservationEvidence.mockResolvedValue({raw:'0.00123',reason:'实价'});
  await act(async () => host.querySelector('.cost-check-row').click());
  await vi.waitFor(() => expect(host.textContent).toContain('采用单价 ¥0.00123'));
  expect(host.textContent).toContain('按原值核算');
  expect(host.textContent).toContain('计入利润的采购成本');
  await act(async () => host.querySelector('.cost-source-detail button').click());
  const params = new URLSearchParams(navigate.mock.calls[0][0].split('?')[1]);
  expect(params.get('ledger')).toBe('L/1');
  expect(params.get('focusSku')).toBe('SKU');
  expect(params.get('store')).toBe('01');
  await open(false); expect(host.querySelector('.cost-check-row')).toBeNull();
  const calls = readWorkspaceCostObservation.mock.calls.length;
  await act(async () => root.render(<MonthlyCostDetails scope={scope} refresh={1} navigate={navigate} />));
  expect(readWorkspaceCostObservation).toHaveBeenCalledTimes(calls);
});

it('shows loading and a retryable error without blocking overview rendering', async () => {
  let reject;
  readWorkspaceCostObservation.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  await act(async () => root.render(<MonthlyCostDetails scope={scope} refresh={0} navigate={vi.fn()} />));
  await open(true);
  expect(host.querySelector('[role=status]').textContent).toContain('正在核对');
  await vi.waitFor(() => expect(typeof reject).toBe('function'));
  await act(async () => reject(Error('隔离测试读取失败')));
  await waitFor('[role=alert]');
  await act(async () => host.querySelector('[role=alert] button').click());
  await waitFor('.cost-check-row');
});

it('opens only the chosen sales source when a shop sells the same SKU directly and through procurement', async () => {
  const navigate = vi.fn();
  const main = {...product, unitCostExact:null};
  readWorkspaceCostObservation.mockResolvedValue({ledger, rows:[main, {...main, sourceKind:'store_procurement'}]});
  await act(async () => root.render(<MonthlyCostDetails scope={scope} refresh={0} navigate={navigate} />));
  await open(true);
  await waitFor('.cost-check-row');
  const buttons = host.querySelectorAll('.cost-check-row th button');
  for (const [index, label, source] of [[0, '主店', 'main'], [1, '代采', 'procurement']]) {
    expect(buttons[index].closest('tr').textContent).toContain(label);
    await act(async () => buttons[index].click());
    expect(buttons[index].getAttribute('aria-expanded')).toBe('true');
    expect(buttons[1-index].getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelectorAll('.cost-source-detail')).toHaveLength(1);
    await act(async () => host.querySelector('.cost-source-detail button').click());
    const query = new URL(navigate.mock.lastCall[0], 'http://localhost').searchParams;
    expect(query.get('saleSource')).toBe(source);
    expect(query.get('store')).toBe(main.store);
    expect(query.get('focusSku')).toBe(main.platformSku);
  }
});
