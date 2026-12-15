// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import SalesAnalytics from './SalesAnalytics';
import { buildSalesMonth } from '../domain/salesChartModel';
import { aggregatePeriodSalesDetails } from '../domain/salesPeriodDetails';
import { buildSalesProfitAnalysis } from '../domain/salesProfitAnalysis';
import { buildSalesDispatch } from '../domain/salesDispatchContribution';
import { groupReportSales } from '../domain/profitReports';

const mocks = vi.hoisted(() => ({ month: vi.fn(), months: vi.fn(), detail: vi.fn(), profit: vi.fn() }));
vi.mock('../data/repositories/salesProfitAnalysisRepository', () => ({ readSalesProfitAnalysis: mocks.profit }));
vi.mock('../data/repositories/salesAnalyticsRepository', () => ({
  readLedgerSalesAnalytics: mocks.month, readWorkspaceSalesMonths: mocks.months, readLedgerPeriodSalesDetails: mocks.detail,
}));
vi.mock('dexie-react-hooks', async () => {
  const { useState, useEffect } = await import('react');
  return { useLiveQuery: (callback, deps) => {
    const [value, setValue] = useState();
    useEffect(() => { let active = true; Promise.resolve().then(callback).then(result => { if (active) setValue(result); }); return () => { active = false; }; }, deps);
    return value;
  } };
});
const source = (period, store = '甲') => [
  ...Array.from({ length: 14 }, (_, index) => ({ store, platformSkc: `SKC-${String(index).padStart(2, '0')}`, platformSku: `SKU-${index}`, quantityExact: String(index < 3 ? 20 : index), amountExact: String(100 - index), sourceAddedDate: `${period}-01` })),
  { store, platformSkc: '', platformSku: 'MISSING-A', quantityExact: '999', amountExact: '1', sourceAddedDate: `${period}-01` },
  { store, platformSkc: '', platformSku: 'MISSING-B', quantityExact: '998', amountExact: '1', sourceAddedDate: `${period}-01` },
  { store: '乙', platformSkc: 'OTHER', platformSku: 'OTHER', quantityExact: '4', amountExact: '20', sourceAddedDate: `${period}-02` },
];
let container, root;
const button = text => [...container.querySelectorAll('button')].find(node => node.textContent === text);
const click = async node => act(async () => node.click());
const change = async (node, value) => act(async () => node.matches('[role="group"]')
  ? node.querySelector('button[value="'+value+'"]').click() : Simulate.change(node, {target:{value}}));
const props = { workspaceId: 'W', ledgerId: 'L' };
const byLabel = label => container.querySelector(`[aria-label="${label}"]`);
const openDay = async (index = 0) => {
  const bar = container.querySelectorAll('.sales-daily-bar')[index];
  if (bar.getAttribute('aria-pressed') !== 'true') await click(bar);
  await click(button('查看明细'));
};
const history = [{ id: 'P', period:'2026-07' }, { id: 'L', period:'2026-08' }];
const withHistory = async (ledgers = history) => act(async () => root.render(<SalesAnalytics {...props} ledgers={ledgers} />));
beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  mocks.month.mockImplementation(async () => ({ period: '2026-08', sourceRows: source('2026-08') }));
  mocks.months.mockImplementation(async () => ['2026-07', '2026-08'].map((period, index) => ({
    ...buildSalesMonth({ period, sourceRows: source(period, index ? '甲' : '乙') }, { today: '2026-09-18' }), ledgerId: index ? 'L' : 'P',
  })));
  mocks.detail.mockImplementation(async scope => {
    const period = scope.ledgerId === 'P' ? '2026-07' : '2026-08';
    return aggregatePeriodSalesDetails(source(period, scope.ledgerId === 'L' ? '甲' : '乙'), { period, date: scope.date ?? null });
  });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<SalesAnalytics {...props} />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

it('starts profit with sales and waits for both before showing the first home chart', async () => {
  let finishSales, finishProfit;
  mocks.month.mockImplementationOnce(() => new Promise(resolve => { finishSales = resolve; }));
  mocks.profit.mockClear().mockImplementationOnce(() => new Promise(resolve => { finishProfit = resolve; }));
  const ready = vi.fn();
  await act(async () => root.render(<SalesAnalytics {...props} ledgers={history} historyEntry="opening" onInitialTrend={ready} />));
  expect(mocks.profit.mock.calls[0][0]).toMatchObject({ ledgerId: 'L', workspaceId: 'W', daily: true });
  const sales = ['27', '20'].map(store => source('2026-08', store)[0]);
  await act(async () => finishSales({ period: '2026-08', sourceRows: sales }));
  expect(container.querySelector('.sales-daily-bar')).toBeNull();
  expect(ready).not.toHaveBeenCalled();
  await act(async () => finishProfit(undefined));
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
  expect([...container.querySelectorAll('.sales-store-legend [aria-pressed="true"]')].map(node => node.textContent)).toEqual(['20', '27']);
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
});

const openStore = async (name = '甲') => {
  const entry = [...container.querySelectorAll('.sales-store-entry')].find(node => node.textContent.includes(name));
  await click(entry);
  await click(entry);
};
const monthBar = period => [...container.querySelectorAll('.sales-month-group')].find(node => node.getAttribute('aria-label').startsWith(period));

const openMonth = period => click(monthBar(period).querySelector('.sales-month-open'));

it('pins a date locally, then loads each side of the boundary from its own ledger', async () => {
  await withHistory();
  await showAll();
  const day = date => container.querySelector('[data-date="' + date + '"]');
  await click(day('2026-07-31'));
  expect(day('2026-07-31').getAttribute('aria-pressed')).toBe('true');
  expect(mocks.detail).not.toHaveBeenCalled();
  await click(button('查看明细'));
  expect(mocks.detail).toHaveBeenLastCalledWith({workspaceId:'W', ledgerId:'P', store:'all', date:'2026-07-31'});
  await change(byLabel('选择日期'), '2026-08-01');
  expect(mocks.detail).toHaveBeenLastCalledWith({workspaceId:'W', ledgerId:'L', store:'all', date:'2026-08-01'});
  await click(button('返回趋势'));
  expect(day('2026-08-01').getAttribute('aria-pressed')).toBe('true');
  expect(byLabel('截止月份')).toBeNull();
  expect(mocks.profit.mock.calls.map(([request]) => request)).toContainEqual({workspaceId:'W', ledgerId:'P', store:'all', daily:true});
  await change(byLabel('趋势周期'), 'monthly');
  await showAll();
  expect(monthBar('2026-07')).toBeTruthy();
  expect(monthBar('2026-08')).toBeTruthy();
});

it('scopes amounts and the weighted sales margin, profit availability and drilldown to the selected ledgers', async () => {
  const row = (period,qty,amount) => ({store:'27',platformSku:'S',platformSkc:'K',supplierNumber:'SUP',
    sourceAddedDate:period+'-01',quantityExact:qty,amountExact:amount});
  const rows = {L:[row('2026-08','3','48')],P:[row('2026-07','2','20')]};
  const profit = (id,period) => buildSalesProfitAnalysis({
    ledger:{id,workspaceId:'scoped',period,accountingMode:'weighted',warehouseRate:1},
    rows:rows[id],identities:rows[id],groups:groupReportSales(rows[id]),approvals:[],
    costs:id==='L' ? [{...rows.L[0],unitCost:4,checkedPeriod:period,withinPeriod:true,resolutionStatus:'resolved',currency:'CNY'}] : [],
  });
  mocks.month.mockResolvedValue({period:'2026-08',sourceRows:rows.L});
  mocks.months.mockResolvedValue([{...buildSalesMonth({period:'2026-07',sourceRows:rows.P}),ledgerId:'P'}]);
  mocks.profit.mockImplementation(async ({ledgerId})=>profit(ledgerId,ledgerId==='L'?'2026-08':'2026-07'));
  mocks.detail.mockResolvedValue(aggregatePeriodSalesDetails(rows.P,{period:'2026-07'}));
  mocks.profit.mockClear();
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="scoped" ledgers={history} />));
  const values = () => [...container.querySelectorAll('.sales-metric-choices b')].map(node=>node.textContent);
  expect(byLabel('趋势月份').value).toBe('2026-08');
  expect(values()).toEqual(['¥33.00','¥48.00','3 件','68.75%']);
  expect(mocks.profit.mock.calls.map(([read])=>read.ledgerId)).toEqual(['L']);
  await change(byLabel('趋势月份'),'2026-07');
  expect(values()).toEqual(['待核','¥20.00','2 件','待核']);
  await change(byLabel('趋势周期'),'monthly');
  expect(byLabel('趋势月份').value).toBe('2026-07');
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(1);
  await click(monthBar('2026-07').querySelector('button[data-chart-store]'));
  await click(button('查看明细'));
  expect([...byLabel('选择月份').options].map(option=>option.value)).toEqual(['2026-07']);
  await click(button('返回趋势'));
  expect(byLabel('趋势月份').value).toBe('2026-07');
  await change(byLabel('趋势月份'),'all');
  expect(values()).toEqual(['待核','¥68.00','5 件','待核']);
  expect(byLabel('趋势指标').querySelector('[aria-pressed=true]').value).toBe('amount');
  await change(byLabel('趋势周期'),'daily');
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(62);
  await change(byLabel('趋势月份'),'2026-08');
  expect(values()).toEqual(['¥33.00','¥48.00','3 件','68.75%']);
});

it('compares weighted store margins and drills to each product using sales profit before dispatch savings', async () => {
  const period = '2026-08', date = period + '-31';
  const sale = (store,sku,amount) => ({store,platformSku:sku,platformSkc:'SKC-'+sku,supplierNumber:'SUP',
    sourceAddedDate:date,quantityExact:'1',amountExact:String(amount)});
  const rows = [sale('20','OK',100), sale('27','LOW',100), sale('27','HIGH',200)];
  const ledger = {id:'L',workspaceId:'margin',period,accountingMode:'weighted',warehouseRate:1};
  const costs = rows.map((row,i) => ({...row,unitCost:[24,109,139][i],checkedPeriod:period,withinPeriod:true,resolutionStatus:'resolved',currency:'CNY'}));
  const analysis = buildSalesProfitAnalysis({ledger,identities:rows,rows,groups:groupReportSales(rows),approvals:[],costs});
  analysis.dispatch = buildSalesDispatch({id:'D',adoptedQuantityExact:'20'},[
    {workspaceId:'margin',ledgerId:'L',batchId:'D',kind:'dispatch',store:'27',platformSkc:'SKC-LOW',quantityExact:'20',dispatchDate:date},
  ],ledger);
  mocks.month.mockResolvedValue({period,sourceRows:rows});
  mocks.profit.mockResolvedValue(analysis);
  mocks.detail.mockImplementation(async scope => aggregatePeriodSalesDetails(rows,{period,date:scope.date}));
  await act(async () => root.render(<SalesAnalytics {...props} workspaceId="margin" ledgers={[ledger]}/>));
  const rateButton = () => container.querySelector('.sales-metric-choices [value="margin"]');
  expect(rateButton().textContent).toContain('31.25%');
  await click(rateButton());
  expect(container.querySelector('.sales-margin-total').textContent).toBe('所选合计31.25%');
  expect(container.querySelector('.sales-margin-toggle')).toBeNull();
  await click(byLabel('店铺 27 综合，16.67%'));
  await click(byLabel('2026-08-31 店铺 27 综合商品明细，16.67%'));
  expect(container.querySelector('.sales-details-heading').textContent).toContain('27店商品明细');
  const rates = () => [...container.querySelectorAll('.sales-day-table tbody .sales-margin-col')].map(el=>el.textContent);
  expect(rates()).toEqual(['-10.00%','30.00%']);
  await change(byLabel('排序'),'marginHigh');
  expect(rates()).toEqual(['30.00%','-10.00%']);
  await click(button('返回趋势'));
  const shop20 = [...container.querySelectorAll('.sales-store-legend button')].find(el=>el.textContent==='20');
  await click(shop20);
  expect(rateButton().textContent).toContain('16.67%');
  await change(byLabel('趋势周期'),'monthly');
  expect(container.querySelector('.sales-margin-table thead').textContent).toBe('月份销售原额商品利润利润率');
  expect(container.querySelector('.sales-margin-total')).toBeNull();
  expect(container.querySelector('.sales-margin-table tbody tr:last-child button').textContent).toBe('16.67%');
  await click(button('店铺汇总'));
  expect(container.querySelector('.sales-margin-table thead').textContent).toBe('店铺商品利润率');
  expect(byLabel('店铺 20 综合，75.00%')).toBeNull();
});

it('opens the selected source for the same SKU and restores its period list on return',async()=>{
  const period='2026-08',date=period+'-31', ledger={id:'L',workspaceId:'sources',period,accountingMode:'weighted',warehouseRate:1};
  const base={store:'27',platformSku:'SHARED',platformSkc:'ONE',supplierNumber:'SUP',quantityExact:'1',sourceAddedDate:date};
  const rows=[{...base,amountExact:'100'},{...base,amountExact:'40',sourceKind:'store_procurement'}];
  const costs=[{...base,unitCost:9,checkedPeriod:period,withinPeriod:true,resolutionStatus:'resolved',currency:'CNY'}];
  mocks.month.mockResolvedValue({period,sourceRows:rows});
  mocks.profit.mockImplementation(async opts=>buildSalesProfitAnalysis({ledger,identities:rows,rows,groups:groupReportSales(rows),approvals:[],costs,saleSource:opts.saleSource}));
  mocks.detail.mockImplementation(async scope=>aggregatePeriodSalesDetails(rows,{...scope,period}));
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="sources" ledgers={[ledger]}/>));
  await click(container.querySelector('.sales-metric-choices [value=margin]'));
  expect(byLabel('店铺 27 综合，85.71%')).toBeTruthy();
  expect(byLabel('店铺 27 主店，90.00%')).toBeNull();
  const totalToggle = byLabel('所选合计的主店与代采');
  const shopToggle = byLabel('店铺 27的主店与代采');
  expect(shopToggle.getAttribute('aria-expanded')).toBe('false');
  await click(totalToggle);
  expect(byLabel('所选合计 代采，75.00%')).toBeTruthy();
  expect(byLabel('店铺 27 代采，75.00%')).toBeNull();
  await click(totalToggle);
  expect(byLabel('所选合计 代采，75.00%')).toBeNull();
  await click(shopToggle);
  expect(shopToggle.getAttribute('aria-expanded')).toBe('true');
  expect(byLabel('店铺 27 主店，90.00%')).toBeTruthy();
  await click(byLabel('店铺 27 代采，75.00%'));
  expect(container.querySelector('.sales-margin-total').textContent).toContain('¥40.00¥30.0075.00%');
  await click(byLabel(date+' 店铺 27 代采商品明细，75.00%'));
  expect(container.querySelector('.sales-details-heading').textContent).toContain('代采');
  expect(container.querySelector('tbody .sales-margin-col').textContent).toBe('75.00%');
  expect(mocks.detail).toHaveBeenCalledWith(expect.objectContaining({store:'27',saleSource:'procurement'}));
  await click(button('返回趋势'));
  expect(container.querySelector('.sales-margin-heading').textContent).toContain('代采');
  await click(button('店铺汇总'));
  expect(document.activeElement).toBe(byLabel('店铺 27 代采，75.00%'));
  await click(byLabel('店铺 27的主店与代采'));
  expect(byLabel('店铺 27 代采，75.00%')).toBeNull();
});


it('keeps an explicit shop selection for all four year-month comparisons when only that shop exists in view', async()=>{
  const rows= (period,stores)=>stores.map((store)=>({store,batchId:store,platformSku:'SKU'+store,platformSkc:'SKC'+store,supplierNumber:'SUP', sourceAddedDate:period+'-04',quantityExact:store==='甲'?'1':'2',amountExact:store==='甲'?'100':'200'}));
  const sales = {L:rows('2026-09',['甲']),P:rows('2026-08',['甲','乙'])};
  const build = (id,period)=>({...buildSalesMonth({period,sourceRows:sales[id]},{today:'2026-09-13',fullBatches:sales[id].map(({store})=>({id:store,storeKey:store,count:1}))}),ledgerId:id});
  const price = (id,period) => buildSalesProfitAnalysis({
    ledger:{id,workspaceId:'auditCheck',period,accountingMode:'weighted',warehouseRate:1},
    rows:sales[id],identities:sales[id],groups:groupReportSales(sales[id]),approvals:[],
    costs:sales[id].map(row=>({...row,unitCost:row.store==='甲'?59:89,checkedPeriod:period,withinPeriod:true,resolutionStatus:'resolved',currency:'CNY'})),
  });
  mocks.month.mockResolvedValue({period:'2026-09',chartMonth:build('L','2026-09')});
  mocks.months.mockResolvedValue([build('P','2026-08')]);
  mocks.profit.mockImplementation(async ({ledgerId})=>price(ledgerId,ledgerId==='L'?'2026-09':'2026-08'));
  mocks.detail.mockResolvedValue(aggregatePeriodSalesDetails(sales.L,{period:'2026-09',date:'2026-09-04'}));
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="auditCheck" ledgers={[{id:'L',period:'2026-09'},{id:'P',period:'2026-08'}]}/>));
  const read=()=>[...container.querySelectorAll('.sales-date-comparison .sales-change:nth-child(2)')].map(n=>n.textContent).join(',');
  const pick=async()=>{const b=container.querySelector('[data-date="2026-09-04"]'); if(b.getAttribute('aria-pressed')!=='true')await click(b);};
  await change(byLabel('趋势月份'),'all');
  await click(button('清空店铺'));await click(button('甲'));await pick();
  const initial={};
  for (const metric of ['amount','units','revenue','margin']) {
    await change(byLabel('趋势指标'),metric);initial[metric]=read();
  }
  await change(byLabel('趋势月份'),'2026-09');await pick();
  for(const metric of ['amount','units','revenue','margin']){
    await change(byLabel('趋势指标'),metric);
    const onChart=read();
    await click(button('查看明细'));
    const detail=read();
    expect(onChart).toBe(initial[metric]);
    expect(detail).toBe(initial[metric]);expect(detail).toContain('持平');
    await click(button('返回趋势'));
  }
});

it('uses the visible shop cutoff, coverage and prior matching days for a single selected month',async()=>{
  const row = (store,batchId,date,amount) => ({store,batchId,sourceAddedDate:date,amountExact:String(amount),quantityExact:'1'});
  const current = [row('甲','A','2026-09-04',25),row('乙','B',null,30),row('乙','B','2026-09-12',2)];
  const prior = [row('甲','A','2026-08-01',10),row('甲','A','2026-08-22',90),row('乙','B','2026-08-02',4)];
  const options = count => ({today:'2026-09-14',fullBatches:[{id:'A',storeKey:'甲',count}]});
  const chartMonth = buildSalesMonth({period:'2026-09',sourceRows:current},options(1));
  mocks.month.mockResolvedValue({period:'2026-09',chartMonth});
  mocks.months.mockResolvedValue([{...buildSalesMonth({period:'2026-08',sourceRows:prior},options(2)),ledgerId:'P'}]);
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="scope-cutoff" ledgers={[{id:'L',period:'2026-09'},{id:'P',period:'2026-08'}]}/>));
  expect(container.textContent).toContain('2026-09-12');
  await click(button('乙'));
  expect(container.textContent).not.toContain('缺少有效月内添加日期');
  expect(container.querySelector('[data-date="2026-09-02"]').getAttribute('aria-label')).toContain('¥0');
  expect(container.querySelector('[data-date="2026-09-06"]').getAttribute('aria-label')).toContain('未统计');
  await change(byLabel('趋势月份'),'2026-09');
  await change(byLabel('趋势周期'),'monthly');
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(1);
  expect(container.querySelector('.sales-overview-totals').textContent).toContain('统计截止 2026-09-04');
  expect(container.textContent).toContain('较上月同期（1–4日） +15 元');
});

it('holds the plot height while switching to month history and releases it when ready', async () => {
  let finish;
  mocks.months.mockImplementationOnce(() => new Promise(resolve => { finish=resolve; }));
  await withHistory();
  const panel = container.querySelector('.sales-analytics');
  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ height:625 });
  await change(byLabel('趋势周期'), 'monthly');
  expect(panel.textContent).toContain('正在读取已导入月份');
  expect(panel.style.minHeight).toBe('625px');
  await act(async () => finish([{...buildSalesMonth({period:'2026-07',sourceRows:source('2026-07')}), ledgerId:'P'}]));
  expect(panel.style.minHeight).toBe('');
  expect(panel.querySelectorAll('.sales-month-group')).toHaveLength(2);
});

it('does not mix late historical summaries with a changed ledger list', async () => {
  let finish;
  mocks.months.mockImplementationOnce(() => new Promise(resolve => { finish=resolve; }));
  await withHistory();
  await change(byLabel('趋势月份'), 'all');
  expect(container.textContent).toContain('正在读取已导入月份');
  await withHistory([history[1]]);
  await act(async () => finish([{...buildSalesMonth({period:'2026-07',sourceRows:source('2026-07')}), ledgerId:'P'}]));
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
  expect(container.querySelector('[data-date="2026-07-31"]')).toBeNull();
});

it('defaults to reconciled profit, locates a losing product beyond page one and keeps the chosen metric', async () => {
  const period = '2026-08';
  const rows = source(period).map(row => ({ ...row, supplierNumber: 'SUP' }));
  const costs = rows.map(row => ({
    platformSku: row.platformSku, platformSkc: row.platformSkc, unitCost: row.platformSku === 'SKU-13' ? 40 : 0.1,
    checkedPeriod: period, withinPeriod: true, resolutionStatus: 'resolved', currency: 'CNY',
  }));
  mocks.profit.mockResolvedValue(buildSalesProfitAnalysis({ ledger: { id: 'L', workspaceId: 'W2', period, accountingMode: 'weighted', warehouseRate: 0 },
    rows, identities: rows, groups: groupReportSales(rows), costs, approvals: [] }));
  await act(async () => root.render(<SalesAnalytics {...props} workspaceId="W2" />));
  expect(byLabel('趋势指标').querySelector('[aria-pressed=true] span').textContent).toBe('商品利润');
  await openDay(); await openStore();
  expect(container.querySelector('.sales-store-pie')).not.toBeNull();
  expect(container.querySelector('.sales-period-composition').textContent).toContain('亏损合计');
  await click(container.querySelector('[aria-label^="亏损最多，"]'));
  expect(container.querySelector('tr[data-highlighted] strong').textContent).toBe('SKC-13');
  expect(container.querySelector('.sales-pagination').textContent).toContain('第 4/4 页');
  const total = container.querySelector('.sales-selected-store-totals').textContent;
  await click(button('返回店铺'));
  await click(container.querySelector('[aria-label^="甲店，查看亏损 SKU"]'));
  expect(container.querySelector('.sales-store-entry[aria-pressed="true"]')).not.toBeNull();
  await click(container.querySelector('[aria-label^="甲店，查看亏损 SKU"]'));
  expect(container.querySelectorAll('tbody tr')).toHaveLength(3);
  expect(container.querySelector('.sales-selected-store-totals').textContent).toBe(total);
  await change(byLabel('趋势指标'), 'units');
  expect(container.querySelector('.sales-store-pie')).not.toBeNull();
  await click(button('趋势'));
  await openDay();
  expect(byLabel('趋势指标').value).toBe('units');
});

async function showStoreProfits(profits) {
  const period = '2026-08', date = period + '-01';
  const rows = ['27', '20'].map(store => ({ store, platformSku: 'SKU' + store, platformSkc: 'SKC' + store,
    supplierNumber: 'SUP', sourceAddedDate: date, quantityExact: '1', amountExact: '100' }));
  const costs = rows.flatMap((row, i) => profits[i] == null ? [] : [{ ...row, unitCost: 100 - profits[i],
    checkedPeriod: period, withinPeriod: true, resolutionStatus: 'resolved', currency: 'CNY' }]);
  mocks.month.mockResolvedValue({ period, sourceRows: rows });
  mocks.detail.mockResolvedValue(aggregatePeriodSalesDetails(rows, { period, date }));
  mocks.profit.mockResolvedValue(buildSalesProfitAnalysis({ ledger: { id: 'L', workspaceId: 'W2', period, accountingMode: 'weighted', warehouseRate: 0 },
    rows, identities: rows, groups: groupReportSales(rows), costs, approvals: [] }));
  await act(async () => root.render(<SalesAnalytics {...props} workspaceId="W2" />));
}

it('shows the same profit columns on days with and without dated dispatch and excludes hidden stores', async () => {
  const period = '2026-08', ledger = { id: 'L', workspaceId: 'tip', period, accountingMode: 'weighted', warehouseRate: '0.7' };
  const items = ['27', '20'].map(store => ({ store, platformSku: 'SKU' + store, platformSkc: 'SKC' + store, supplierNumber: 'SUP', quantityExact: '1', amountExact: '10' }));
  const rows = ['13', '17'].flatMap(day => items.map(item => ({ ...item, sourceAddedDate: period + '-' + day })));
  const costs = items.map(item => ({ ...item, unitCost: 2, checkedPeriod: period, withinPeriod: true, resolutionStatus: 'resolved', currency: 'CNY' }));
  const dispatch = buildSalesDispatch({ id: 'B', adoptedQuantityExact: '15' }, [
    { workspaceId: 'tip', ledgerId: 'L', batchId: 'B', kind: 'dispatch', store: '27', quantityExact: '10', dispatchDate: period + '-13' },
    { workspaceId: 'tip', ledgerId: 'L', batchId: 'B', kind: 'dispatch', store: '27', quantityExact: '5' },
  ], ledger);
  const sales = { period, sourceRows: rows };
  mocks.month.mockResolvedValue(sales);
  mocks.months.mockResolvedValue([{ ...buildSalesMonth(sales), ledgerId: 'L' }]);
  mocks.profit.mockResolvedValue({ ...buildSalesProfitAnalysis({ ledger, rows, identities: items, groups: groupReportSales(rows), costs, approvals: [] }), dispatch });
  await act(async () => root.render(<SalesAnalytics {...props} workspaceId="tip" />));
  const focusDay = day => act(async () => container.querySelector('[data-date="' + period + '-' + day + '"]').focus());
  const headings = () => [...container.querySelectorAll('.sales-tooltip-breakdown thead th')].map(cell => cell.textContent);
  const amounts = () => [...container.querySelectorAll('.sales-tooltip-total td')].slice(0, 3).map(cell => cell.textContent);
  await focusDay('13');
  expect(headings()).toEqual(['店铺', '利润贡献', '销售商品利润', '代发节省', '占比']);
  expect(amounts()).toEqual(['¥21.6', '¥14.6', '¥7']);
  await focusDay('17');
  expect(headings()).toEqual(['店铺', '利润贡献', '销售商品利润', '代发节省', '占比']);
  expect(amounts()).toEqual(['¥14.6', '¥14.6', '¥0']);
  await click(button('27')); await focusDay('13');
  expect(amounts()).toEqual(['¥7.3', '¥7.3', '¥0']);
  expect(container.querySelectorAll('.sales-tooltip-stores tr')).toHaveLength(1);
  await focusDay('18');
  expect(container.querySelector('.sales-hover-summary').textContent).toContain('未覆盖');
  await change(byLabel('趋势周期'), 'monthly');
  await act(async () => container.querySelector('[data-period-key="L"] .sales-month-open').focus());
  expect(amounts()).toEqual(['¥14.6', '¥14.6', '¥0']);
  await click(button('全选店铺'));
  await act(async () => container.querySelector('[data-period-key="L"] .sales-month-open').focus());
  expect(amounts()).toEqual(['¥39.7', '¥29.2', '¥10.5']);
});

it('distinguishes a recorded zero from a missing dispatch month on bars, tooltips and the total',async()=>{
  const analysis = {};
  const make = (id,period) => {
    const rows = [{store:'甲',platformSku:'SKU',platformSkc:'SKC',supplierNumber:'供方',
      sourceAddedDate:period+'-01',quantityExact:'1',amountExact:'10'}];
    const ledger = {id,period,accountingMode:'weighted',warehouseRate:0};
    analysis[id] = buildSalesProfitAnalysis({ledger,rows,identities:rows,groups:groupReportSales(rows),costs:[],approvals:[]});
    return {period,sourceRows:rows};
  };
  const a=make('L','2026-08'), b=make('P','2026-07');
  analysis.L.dispatch=buildSalesDispatch({id:'D',adoptedQuantityExact:'0'},[],{id:'L',period:a.period,warehouseRate:1});
  mocks.month.mockResolvedValue(a);
  mocks.months.mockResolvedValue([{...buildSalesMonth(b),ledgerId:'P'}]);
  mocks.profit.mockImplementation(async({ledgerId})=>analysis[ledgerId]);
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="dispatch-months" ledgers={history}/>));
  await showAll();
  expect(container.textContent).toContain('已录 1/2 个月');
  for (const [period,expected] of [['2026-07','未录入'],['2026-08','¥0']]) {
    const bar = container.querySelector('[data-date="'+period+'-01"]');
    await act(async()=>bar.focus());
    expect(container.querySelector('.sales-tooltip-total td:nth-of-type(3)').textContent).toBe(expected);
    expect(container.querySelector('.sales-tooltip-compact-summary').textContent).toContain(expected);
  }
});

it('changes the store table from profit breakdown to the chosen metric and preserves an explicit sort', async()=>{
  const period = '2026-08', date=period+'-01';
  const rows = ['27','20'].map((store,index)=>({store,platformSku:'S'+store,platformSkc:'K'+store,
    sourceAddedDate:date,quantityExact:String(index+1),amountExact:index?'40':'100'}));
  const costs=rows.map((row,i)=>({...row,unitCost:i?1:93,checkedPeriod:period,withinPeriod:true,resolutionStatus:'resolved',currency:'CNY'}));
  mocks.month.mockResolvedValue({period,sourceRows:rows});
  mocks.profit.mockResolvedValue(buildSalesProfitAnalysis({ledger:{period,accountingMode:'weighted',warehouseRate:0},rows,identities:rows,groups:groupReportSales(rows),costs,approvals:[]}));
  mocks.detail.mockResolvedValue(aggregatePeriodSalesDetails(rows,{period,date}));
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="rank-metrics"/>));
  await openDay();
  const first = () => container.querySelector('.sales-store-entry').textContent;
  expect(first()).toContain('20');
  await change(byLabel('趋势指标'),'revenue');
  expect(first()).toContain('27');
  expect(byLabel('排序').value).toBe('revenueExact');
  expect(container.querySelector('thead').textContent).not.toContain('亏损 SKU');
  await change(byLabel('排序'),'revenueExact');
  await change(byLabel('趋势指标'),'units');
  expect(first()).toContain('27');
  expect(byLabel('排序').value).toBe('revenueExact');
});

it.each([
  [[20, 60], '利润构成', ['25%', '75%']],
  [[20, -60], '盈利构成', ['100%']],
  [[-20, -60], '亏损构成', ['25%', '75%']],
  [[0, 0], '利润构成', []],
])('uses signed amounts for profit pies at %j', async (profits, heading, shares) => {
  await showStoreProfits(profits);
  expect([...byLabel('趋势指标').querySelectorAll('button span')].map(node => node.textContent)).toEqual(['商品利润','销售原额','销量','商品利润率']);
  await openDay();
  expect(container.querySelector('.sales-period-composition h3').textContent).toBe(heading);
  expect(container.querySelector('.sales-period-composition .sales-chart-note')).toBeNull();
  expect(container.querySelector('.sales-composition-links')).toBeNull();
  const slices = [...container.querySelectorAll('.sales-store-pie [role="button"]')];
  expect(slices.map(item => item.getAttribute('aria-label').split(' ').at(-1)).sort()).toEqual(shares);
  if (profits[1] < 0) expect(container.querySelector('.sales-composition-notes').textContent).toContain('亏损店铺合计');
  if (!shares.length) expect(container.textContent).toContain('商品利润为 0');
  if (slices.length) {
    await act(async () => Simulate.keyDown(slices[0], { key: 'Enter' }));
    expect(container.querySelector('.sales-store-preview').textContent).toContain(slices[0].getAttribute('aria-label').split('，')[1]);
    expect(container.querySelector('.sales-store-entry')).not.toBeNull();
    await act(async () => Simulate.keyDown(slices[0], { key: 'Enter', repeat: true }));
    expect(container.querySelector('.sales-product-entry')).toBeNull();
    await act(async () => Simulate.keyDown(slices[0], { key: ' ' }));
    await click(container.querySelector('tbody td:last-child'));
    expect(container.querySelector('.sales-store-pie [aria-pressed="true"]')).not.toBeNull();
  }
});

it('shares store selection across pie, table rows and SKU links', async () => {
  await showStoreProfits([20, 60]);
  await openDay();
  const sector = store => container.querySelector('.sales-store-pie [aria-label^="' + store + ' "]');
  const preview = () => container.querySelector('.sales-store-preview [role="status"]').textContent;
  await click(container.querySelector('[data-store-key="27"]').closest('tr').lastElementChild);
  expect(preview()).toBe('27店¥20.00 · 占利润 25%');
  expect(sector('27').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('tr[data-highlighted] .sales-store-entry').dataset.storeKey).toBe('27');
  await act(async () => Simulate.click(sector('20')));
  expect(preview()).toBe('20店¥60.00 · 占利润 75%');
  expect(sector('27').getAttribute('aria-pressed')).toBe('false');
  expect(container.querySelector('tr[data-highlighted] .sales-store-entry').dataset.storeKey).toBe('20');
  await click(button('查看商品明细'));
  expect(container.querySelector('.sales-details-heading h3').textContent).toContain('20店商品明细');
  await click(button('返回店铺'));
  expect(container.querySelector('.sales-store-preview')).toBeNull();
  await click(container.querySelector('[aria-label^="27店，查看盈利 SKU"]'));
  expect(preview()).toContain('27店');
  await act(async () => Simulate.click(sector('27')));
  expect(container.querySelector('.sales-details-heading h3').textContent).toContain('27店商品明细');
  await click(button('返回店铺'));
  await act(async () => Simulate.click(sector('20')));
  await click(container.querySelector('[aria-label^="20店，查看盈利 SKU"]'));
  expect(container.querySelector('.sales-list-heading h3').textContent).toBe('20店 · 盈利 SKU');
});

it('previews and opens a losing store from its row even when the pie shows only profitable stores', async () => {
  await showStoreProfits([20, -60]); await openDay();
  const entry = container.querySelector('.sales-store-entry[data-store-key="20"]');
  await click(entry);
  expect(entry.getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('.sales-store-preview [role="status"]').textContent).toBe('20店¥-60.00');
  expect(container.querySelector('.sales-store-pie [aria-pressed="true"]')).toBeNull();
  await click(entry);
  expect(container.querySelector('.sales-details-heading h3').textContent).toContain('20店商品明细');
});

it('reveals the selected store row when it is on another page or outside the search', async () => {
  const rows = Array.from({ length: 9 }, (_, i) => ({
    store: '店' + i, platformSkc: 'S' + i, platformSku: 'sku' + i, sourceAddedDate: '2026-08-01',
    quantityExact: '1', amountExact: String(10 - i),
  }));
  mocks.detail.mockResolvedValue(aggregatePeriodSalesDetails(rows, { period: '2026-08', date: '2026-08-01' }));
  await openDay();
  const choose = store => act(async () => Simulate.click(container.querySelector('.sales-store-pie [aria-label^="' + store + ' "]')));
  await choose('店8');
  expect(container.querySelector('tr[data-highlighted] button').textContent).toContain('店8');
  expect(container.querySelector('.sales-pagination').textContent).toContain('第 2/2 页');
  await change(container.querySelector('.sales-detail-search input'), '店8');
  await choose('店0');
  expect(container.querySelector('.sales-detail-search input').value).toBe('');
  expect(container.querySelector('tr[data-highlighted] button').textContent).toContain('店0');
});

it('selects the store on the first pending-cost click and opens its pending SKU list on the second', async () => {
  await showStoreProfits([20, null]); await openDay();
  const pending = byLabel('20店，查看待核 SKU');
  await click(pending);
  expect(container.querySelector('tr[data-highlighted] .sales-store-entry').dataset.storeKey).toBe('20');
  await click(pending);
  expect(container.querySelector('.sales-list-heading h3').textContent).toBe('20店 · 成本待核 SKU');
});

it('enables profit for a fully costed store and keeps sales and quantity independently selectable', async () => {
  await showStoreProfits([20, null]);
  const available = () => [...byLabel('趋势指标').querySelectorAll('button:not(:disabled),option:not(:disabled)')].map(node=>node.value);
  expect(available()).toEqual(['amount','revenue','units','margin']);
  await openDay();
  expect(available()).toEqual(['amount','revenue','units','margin']);
  await openStore('27');
  expect(available()).toEqual(['amount','revenue','units','margin']);
  await change(byLabel('趋势指标'), 'units');
  await click(button('返回店铺')); await openStore('20');
  expect(available()).toEqual(['amount','revenue','units','margin']);
  expect(byLabel('趋势指标').value).toBe('units');
  await click(button('趋势')); await click(button('20'));
  expect(available()).toEqual(['amount','revenue','units','margin']);
  await change(byLabel('趋势指标'), 'revenue');
  expect(container.querySelector('.sales-daily-bar').getAttribute('aria-label')).toContain('销售原额 ¥100');
  await change(byLabel('趋势指标'), 'amount');
  expect(container.querySelector('.sales-summary-scope').textContent).toContain('所选店铺合计');
  expect(byLabel('趋势指标').querySelector('[aria-pressed=true] b').textContent).toBe('¥20.00');
  expect(container.querySelector('.sales-daily-bar').getAttribute('aria-label')).toContain('商品利润 ¥20');
});

it('shows the complete imported span when all months are selected', async () => {
  expect(mocks.months).not.toHaveBeenCalled();
  await withHistory();
  await showAll();
  expect(byLabel('趋势月份').value).toBe('all');
  expect(byLabel('趋势月份').closest('.sales-heading-controls')).toBe(byLabel('趋势周期').parentElement);
  expect(container.querySelector('.sales-range-coverage').textContent).not.toContain('全部店铺');
  const totals = container.querySelector('.sales-month-totals').textContent;
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(62);
  await change(byLabel('趋势周期'), 'monthly');
  await showAll();
  expect(mocks.months).toHaveBeenCalledWith({ workspaceId: 'W', store: 'all', ledgerIds:['P'] }, expect.any(Function));
  const isCurrent = mocks.months.mock.calls.at(-1)[1];
  expect(isCurrent()).toBe(true);
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(2);
  expect(container.querySelectorAll('.sales-month-group:not([data-missing])')).toHaveLength(2);
  expect(monthBar('2026-08').querySelectorAll('.sales-grouped-segment')).toHaveLength(2);
  expect(monthBar('2026-08').querySelector('.sales-month-columns').textContent).toBe('');
  expect(monthBar('2026-06')).toBeUndefined();
  expect(container.querySelector('.sales-range-coverage').textContent).toContain('已导入 2 个月');
  expect(container.querySelector('.sales-month-totals').textContent).toBe(totals);
  await openMonth('2026-08');
  expect(mocks.detail).toHaveBeenLastCalledWith({ workspaceId: 'W', ledgerId: 'L', store: 'all' });
  expect(container.querySelector('.sales-details-heading h3').textContent).toBe('2026年8月 · 店铺明细');
  expect(container.querySelector('.sales-store-pie')).not.toBeNull();
  expect(container.querySelectorAll('.sales-store-entry')).toHaveLength(2);
  expect(container.querySelectorAll('tbody strong')).toHaveLength(0);
  expect([...byLabel('选择月份').options].at(-1).value).toBe('2026-08');
});

it('shows all products in five-row pages and searches beyond the old top five including missing SKCs', async () => {
  await openDay();
  const total = container.querySelector('.sales-details-heading p').textContent;
  await act(async () => Simulate.keyDown(container.querySelector('.sales-store-pie [role="button"]'), { key: 'Enter' }));
  await click(button('查看商品明细'));
  expect(container.querySelectorAll('tbody tr')).toHaveLength(5);
  expect(container.querySelector('[aria-label="SKC 构成"] .sales-store-pie')).not.toBeNull();
  expect(container.querySelector('.sales-selected-store-totals').textContent).toContain('销量 2145 件');
  expect(container.querySelector('.sales-details-heading p').textContent).toBe(total.replace('当日全部店铺合计', '店铺合计'));
  expect(container.textContent).not.toContain('Top 5');
  await change(container.querySelector('input'), 'SKC-03');
  expect(container.querySelector('tbody strong').textContent).toBe('SKC-03');
  await change(container.querySelector('input'), 'MISSING');
  expect([...container.querySelectorAll('tbody strong')].map(node => node.textContent)).toEqual(['SKC 待补充', 'SKC 待补充']);
  await click(byLabel('清空搜索'));
  expect(document.activeElement).toBe(container.querySelector('.sales-detail-search input'));
  expect(container.querySelector('.sales-result-count').textContent).toBe('共 16 款商品');
  await change(container.querySelector('.sales-details-controls select'), 'quantityExact');
  expect(container.querySelector('tbody strong').textContent).toBe('SKC 待补充');
  expect(mocks.detail).toHaveBeenCalledTimes(1);
});

it('keeps the store across adjacent days and does not invent a zero for an absent store', async () => {
  await openDay(); await openStore();
  await change(byLabel('选择日期'), '2026-08-02');
  expect(container.textContent).toContain('甲店 · 商品明细');
  expect(container.textContent).toContain('该日期未覆盖');
  expect(container.querySelectorAll('tbody tr')).toHaveLength(0);
  expect(container.querySelector('.sales-selected-store-totals').textContent).toContain('待查');
  await change(byLabel('选择日期'), '2026-08-01');
  expect(container.querySelectorAll('tbody tr')).toHaveLength(5);
});

it('returns directly to the filtered chart after changing dates, including while details are loading', async () => {
  await click(button('乙'));
  await openDay();
  expect(container.querySelector('.sales-details-heading h3').textContent).toBe('2026年8月1日 · 甲店商品明细');
  let finish;
  mocks.detail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const nextDay = byLabel('选择日期');
  nextDay.focus();
  await change(nextDay, '2026-08-02');
  expect(byLabel('选择日期')).toBe(nextDay);
  expect(document.activeElement).toBe(nextDay);
  expect(container.querySelector('.sales-details-heading h3').textContent).toBe('2026年8月2日 · 甲店商品明细');
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  await act(async () => Simulate.keyDown(container.querySelector('.sales-day-details'), { key: 'Escape' }));
  await act(async () => finish(aggregatePeriodSalesDetails(source('2026-08'), { period: '2026-08', date: '2026-08-02' })));
  expect(container.querySelector('.sales-day-details')).toBeNull();
  expect(button('甲').getAttribute('aria-pressed')).toBe('true');
  expect(button('乙').getAttribute('aria-pressed')).toBe('false');
  await openDay(1);
  expect(container.textContent).toContain('该日期未覆盖');
  expect(container.querySelector('.sales-selected-store-totals').textContent).toContain('待查');
  await click(button('返回趋势'));
  await click(button('清空店铺'));
  expect(container.querySelector('.sales-daily-bar')).toBeNull();
  expect(container.querySelector('.sales-empty-chart').textContent).toBe('暂无数据');
  await click(button('全选店铺')); await openDay();
  expect(container.querySelector('.sales-store-entry').textContent).toContain('甲');
});

it('selects a product from any table cell or slice and keeps its search, page and share', async () => {
  await openDay();
  await click(container.querySelector('tbody tr td:last-child'));
  await click(container.querySelector('tbody tr[data-highlighted] td:last-child'));
  await change(container.querySelector('.sales-details-controls input'), 'SKC-');
  await click(button('下一页'));
  const row = container.querySelectorAll('tbody tr')[2];
  const skc = row.querySelector('strong').textContent;
  await click(row.querySelector('td:last-child'));
  expect(row.getAttribute('data-highlighted')).toBe('true');
  expect(row.querySelector('button').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('.sales-period-composition .sales-chart-note').textContent).toContain('选中商品占销售额');
  expect(container.querySelector('.sales-store-pie [aria-pressed="true"]').getAttribute('aria-label')).toMatch(skc);
  expect(container.querySelector('.sales-details-controls input').value).toBe('SKC-');
  expect(container.querySelector('.sales-pagination').textContent).toContain('第 2/3 页');
  const first = container.querySelector('tbody strong').textContent;
  const slice = [...container.querySelectorAll('.sales-store-pie [role="button"]')].find(item => item.getAttribute('aria-label').startsWith(first + ' '));
  await act(async () => Simulate.click(slice));
  expect(container.querySelector('tbody tr:first-child button').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('.sales-details-controls input').value).toBe('SKC-');
  expect(mocks.detail).toHaveBeenCalledTimes(1);
});

it('direct month selection keeps the store and has independent list context for each month', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly'); await openMonth('2026-08'); await openStore();
  await change(container.querySelector('input'), 'SKC-');
  await click(button('下一页'));
  const before = container.querySelector('tbody').textContent;
  await change(byLabel('选择月份'), '2026-07');
  expect(container.textContent).toContain('甲店 · 商品明细');
  expect(container.querySelector('input').value).toBe('');
  await change(byLabel('选择月份'), '2026-08');
  expect(container.querySelector('input').value).toBe('SKC-');
  expect(container.querySelector('.sales-pagination').textContent).toContain('第 2/3 页');
  expect(container.querySelector('tbody').textContent).toBe(before);
  await change(byLabel('趋势指标'), 'units');
  expect(byLabel('排序').value).toBe('quantityExact');
  expect(container.querySelector('tbody').textContent).not.toBe(before);
  expect(container.querySelector('input').value).toBe('SKC-');
});

it('restores store and product queries separately and table scroll on reopening', async () => {
  await openDay();
  await change(container.querySelector('input'), '甲');
  await openStore();
  await change(container.querySelector('input'), 'SKC-');
  await change(container.querySelector('.sales-details-controls select'), 'quantityExact');
  await click(button('下一页'));
  const before = container.querySelector('tbody').textContent;
  const table = container.querySelector('.sales-day-table'); table.scrollLeft = 42;
  await act(async () => Simulate.scroll(table));
  await click(button('返回店铺'));
  expect(container.querySelector('input').value).toBe('甲');
  await openStore();
  expect(container.querySelector('input').value).toBe('SKC-');
  expect(container.querySelector('.sales-details-controls select').value).toBe('quantityExact');
  expect(container.querySelector('tbody').textContent).toBe(before);
  expect(container.querySelector('.sales-day-table').scrollLeft).toBe(42);
  await click(button('趋势')); await openDay();
  expect(container.querySelector('input').value).toBe('甲');
});

it.each(['unknown', 'future', 'unobserved'])('honors %s availability even when detail returns records', async status => {
  const chartMonth = buildSalesMonth({ period: '2026-08', sourceRows: source('2026-08') }, { today: '2026-09-18' });
  chartMonth.daily[0] = { ...chartMonth.daily[0], status, revenueExact: null, quantityExact: null };
  mocks.month.mockResolvedValue({ period: '2026-08', chartMonth });
  await act(async () => root.render(<SalesAnalytics {...props} ledgerId="RELOAD" />));
  await openDay();
  expect(container.querySelector('.sales-store-pie')).toBeNull();
  expect(container.querySelector('tbody')).toBeNull();
  expect(container.querySelector('.sales-details-heading p').textContent).toContain('销售原额 待查 · 销量 待查');
});

it.each([['10', '-2'], ['0', '0'], ['-1', '-2']])('does not plot signed/nonpositive values %s/%s as a pie', async (a, b) => {
  mocks.detail.mockResolvedValue({
    period: '2026-08', date: '2026-08-01', status: 'data', unlocatedCount: 0,
    totalsExact: { revenueExact: String(Number(a) + Number(b)), quantityExact: '2' },
    stores: [{ key: 'a', store: '甲', revenueExact: a, quantityExact: '1' }, { key: 'b', store: '乙', revenueExact: b, quantityExact: '1' }], rows: [],
  });
  await openDay();
  expect(container.querySelector('.sales-store-pie')).toBeNull();
  expect(container.textContent).toContain('不绘制扇形占比');
  await change(byLabel('趋势指标'), 'units');
  expect(container.querySelectorAll('.sales-store-pie [role="button"]')).toHaveLength(2);
});

it('opens absent months as unknown without sending synthetic ledger IDs to the repository', async () => {
  mocks.months.mockResolvedValue([{ ...buildSalesMonth({ period:'2026-05', sourceRows:source('2026-05') }), ledgerId:'P' }]);
  await withHistory([{id:'P', period:'2026-05'}]);
  await change(byLabel('趋势月份'), 'all');
  expect(button('最近一个月')).toBeUndefined();
  expect(container.querySelector('.sales-month-labels').textContent).toContain('前有缺月');
  expect(container.textContent).toContain('期间有 2 个月未导入');
  await change(byLabel('趋势周期'), 'monthly');
  await showAll(); await openMonth('2026-06');
  expect(mocks.detail).not.toHaveBeenCalled();
  expect(container.textContent).toContain('期间数据待查');
  expect(container.querySelector('.sales-details-heading p').textContent).toContain('待查');
});

it('preserves all comparison store selections across modes and ledger list changes', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly'); await change(byLabel('月度模式'), 'comparison');
  await showAll();
  expect(monthBar('2026-08').querySelector('.sales-month-columns').textContent).toBe('');
  expect(container.querySelectorAll('.sales-store-legend button[aria-pressed="true"]')).toHaveLength(2);
  await click(button('清空店铺'));
  expect(container.querySelectorAll('.sales-store-legend button[aria-pressed="true"]')).toHaveLength(0);
  expect(container.querySelectorAll('.sales-grouped-segment')).toHaveLength(0);
  await change(byLabel('月度模式'), 'overview');
  expect(container.querySelectorAll('.sales-grouped-segment')).toHaveLength(0);
  expect(container.querySelector('.sales-empty-chart').textContent).toBe('暂无数据');
  await change(byLabel('月度模式'), 'comparison');
  expect(container.querySelectorAll('.sales-store-legend button[aria-pressed="true"]')).toHaveLength(0);
  await click(button('全选店铺'));
  await withHistory([history[1]]);
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(1);
  expect(container.querySelectorAll('.sales-store-legend button[aria-pressed="true"]')).toHaveLength(2);
});

it('keeps an empty selection across months and repopulates the chart when a shop is chosen', async () => {
  await withHistory();
  const panel=container.querySelector('.sales-analytics');
  panel.getBoundingClientRect=()=>({height:610});
  await click(button('甲'));
  await click(button('乙'));
  expect(panel.style.minHeight).toBe('610px');
  expect(panel.querySelector('.sales-store-legend')).toBeTruthy();
  expect(panel.querySelector('.sales-empty-chart').textContent).toBe('暂无数据');
  await change(byLabel('趋势月份'),'2026-07');
  expect(panel.querySelector('.sales-empty-chart')).toBeTruthy();
  expect(panel.querySelectorAll('.sales-metric-choices button:disabled')).toHaveLength(4);
  await click(button('乙'));
  expect(panel.querySelector('.sales-empty-chart')).toBeNull();
  expect(panel.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
  expect(panel.querySelector('.sales-gesture-hint')).toBeNull();
  expect(panel.querySelector('.sales-pin-line')).toBeNull();
  await click(panel.querySelector('.sales-daily-bar'));
  expect(button('查看明细')).toBeTruthy();
});

it('shows read errors and returns to the trend', async () => {
  mocks.detail.mockRejectedValueOnce(new Error('明细读取失败'));
  await openDay();
  expect(container.querySelector('[role="alert"]').textContent).toBe('明细读取失败');
  await click(button('返回趋势'));
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
});

it('includes newer imports even when the active ledger stays on an earlier month', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly');
  const before = container.querySelector('.sales-month-totals').textContent;
  const next = { ...buildSalesMonth({period:'2026-09', sourceRows:source('2026-09')}),ledgerId:'N' };
  mocks.months.mockResolvedValue([next, { ...buildSalesMonth({period:'2026-07', sourceRows:source('2026-07','乙')}),ledgerId:'P' }]);
  await withHistory([{id:'N',period:'2026-09'}, ...history]);
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(3);
  expect(monthBar('2026-09')).toBeTruthy();
  expect(container.querySelectorAll('.sales-month-group:not([data-missing])')).toHaveLength(3);
  expect(monthBar('2026-08')).toBeTruthy();
  expect(monthBar('2026-09')).toBeTruthy();
  expect(container.querySelector('.sales-month-totals').textContent).not.toBe(before);
  expect(container.querySelector('.sales-summary-scope').textContent).toContain('2026-07 至 2026-09');
  await change(byLabel('趋势周期'), 'daily');
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(30);
  expect(container.querySelector('[data-date="2026-09-30"]')).toBeTruthy();
});

it('shows more than a full year in both charts and keeps the whole total when zoomed', async () => {
  const previous = Array.from({ length: 12 }, (_, index) => {
    const period = new Date(Date.UTC(2025, 7 + index, 1)).toISOString().slice(0, 7);
    return { id: period, period };
  });
  mocks.months.mockImplementation(async ({ ledgerIds }) => ledgerIds.map(period => ({
    ...buildSalesMonth({ period, sourceRows: source(period) }, { today: '2026-09-18' }), ledgerId: period,
  })));
  await withHistory([...previous, history[1]]);
  await showAll();
  const bars = () => container.querySelectorAll('.sales-daily-bar');
  const totals = () => container.querySelector('.sales-month-totals').textContent;
  const all = totals();
  expect(bars()).toHaveLength(396);
  expect(bars()[0].dataset.date).toBe('2025-08-01');
  expect(byLabel('日期显示范围')).toBeNull();
  expect(container.querySelector('.sales-range-coverage').textContent).toContain('13 个月');
  expect(button('放大查看')).toBeUndefined();
  await click(bars()[20]);
  const plot = container.querySelector('.sales-chart-plot');
  plot.getBoundingClientRect = () => ({ left:0, width:720 });
  await wheel(plot, {clientX:40});
  expect(container.querySelector('[data-date="2025-08-21"][aria-pressed=true]')).toBeTruthy();
  expect(bars().length).toBeLessThan(396);
  expect(totals()).toBe(all);
  expect(container.querySelector('.sales-window input')).toBeTruthy();
  await pressReset();
  expect(bars()).toHaveLength(396);
  expect(byLabel('日期显示范围')).toBeNull();
  expect(totals()).toBe(all);
  await change(byLabel('趋势周期'), 'monthly');
  await showAll();
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(13);
  expect(totals()).toBe(all);
});

function wheelEvent(options = {}) {
  const init = { deltaY:-100, ctrlKey:true, bubbles:true, cancelable:true, ...options };
  const event = new WheelEvent('wheel', init);
  // This version of happy-dom omits MouseEvent's fields from WheelEvent.
  if (!('ctrlKey' in event)) Object.assign(event, { ctrlKey:init.ctrlKey, clientX:init.clientX });
  return event;
}
const showAll = async () => {
  if (byLabel('趋势月份').value !== 'all') await change(byLabel('趋势月份'), 'all');
  container.querySelector('.sales-chart-panel').focus();
  await pressReset();
};
const pressReset = () => act(async () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
  key:'0', ctrlKey:true, bubbles:true, cancelable:true,
})));
const wheel = async (target, options) => {
  const event = wheelEvent(options);
  await act(async () => target.dispatchEvent(event));
  return event.defaultPrevented;
};

it('changes only the day width around the pointer, keeping an off-screen pin and totals', async () => {
  await withHistory();
  await showAll();
  const bars = () => [...container.querySelectorAll('.sales-daily-bar')];
  const plot = container.querySelector('.sales-chart-plot');
  plot.getBoundingClientRect = () => ({ left:100, width:600 });
  const totals = container.querySelector('.sales-month-totals').textContent;
  const ceiling = container.querySelector('.sales-chart-axis').textContent;
  const calls = mocks.profit.mock.calls.length;
  await click(bars()[0]);
  expect(await wheel(plot, { ctrlKey:false })).toBe(false);
  expect(await wheel(plot, { deltaY:0, deltaX:50 })).toBe(false);
  expect(await wheel(container)).toBe(false);
  expect(bars()).toHaveLength(62);
  const atPointer = () => bars()[Math.floor(bars().length * 0.75)].dataset.date;
  const date = atPointer();
  expect(await wheel(plot, { clientX:550 })).toBe(true);
  expect(bars().length).toBeLessThan(62);
  expect(byLabel('日期显示范围')).toBeTruthy();
  expect(button('最近一个月')).toBeUndefined();
  expect(button('显示全段')).toBeUndefined();
  expect(atPointer()).toBe(date);
  expect(container.querySelector('.sales-pin-line').textContent).toContain('2026-07-01（已固定，图外）');
  expect(container.querySelector('.sales-month-totals').textContent).toBe(totals);
  expect(container.querySelector('.sales-chart-axis').textContent).toBe(ceiling);
  expect(mocks.profit).toHaveBeenCalledTimes(calls);
  await wheel(plot, { deltaY:100, clientX:550 });
  expect(bars()).toHaveLength(62);
  expect(bars()[0].getAttribute('aria-pressed')).toBe('true');
});

it('supports rapid steps, limits and keyboard reset, including a single month of days', async () => {
  const plot = container.querySelector('.sales-chart-plot');
  plot.getBoundingClientRect = () => ({ left:0, width:600 });
  await act(async () => {
    for (let i=0; i<20; i++) plot.dispatchEvent(wheelEvent({ clientX:600 }));
  });
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(7);
  expect(container.querySelector('.sales-daily-bar').dataset.date).toBe('2026-08-25');
  const key = key => act(async () => plot.dispatchEvent(new KeyboardEvent('keydown', {
    ctrlKey:true, bubbles:true, cancelable:true, key,
  })));
  await key('-');
  expect(container.querySelectorAll('.sales-daily-bar').length).toBeGreaterThan(7);
  await key('=');
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(7);
  await key('0');
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
  expect(byLabel('日期显示范围')).toBeNull();
  // No stale listener on the old chart when switching the reporting interval.
  await change(byLabel('趋势周期'), 'monthly');
  expect(await wheel(plot)).toBe(false);
});

it('zooms monthly comparison without losing gaps, filters or the return location', async () => {
  mocks.months.mockResolvedValue([{ ...buildSalesMonth({ period:'2026-03',sourceRows:source('2026-03','乙') }), ledgerId:'P' }]);
  await withHistory([{id:'P',period:'2026-03'}, history[1]]);
  await change(byLabel('趋势周期'), 'monthly');
  await change(byLabel('月度模式'), 'comparison');
  await showAll();
  await click(container.querySelector('.sales-store-legend button'));
  const totals = container.querySelector('.sales-month-totals').textContent;
  const plot = container.querySelector('.sales-chart-plot');
  plot.getBoundingClientRect = () => ({ left:0, width:600 });
  await wheel(plot, { clientX:600 });
  const columns = () => container.querySelectorAll('.sales-month-group').length;
  const n = columns();
  expect(n).toBeLessThan(6);
  expect(byLabel('月份显示范围')).toBeTruthy();
  expect(monthBar('2026-06').textContent).toContain('未导入');
  await openMonth('2026-08');
  await change(byLabel('选择月份'), '2026-03');
  await click(button('返回趋势'));
  expect(columns()).toBe(n);
  expect(monthBar('2026-03')).toBeTruthy();
  expect(container.querySelector('.sales-month-totals').textContent).toBe(totals);
  expect(container.querySelectorAll('.sales-store-legend button[aria-pressed="true"]')).toHaveLength(1);
  expect(button('查看全段')).toBeUndefined();
  container.querySelector('.sales-chart-panel').focus();
  await pressReset();
  expect(columns()).toBe(6);
});

const nextFrame = () => act(async () => new Promise(resolve => requestAnimationFrame(resolve)));

it('accumulates small pinch deltas, pans sideways and leaves vertical gestures alone', async () => {
  await withHistory();
  await showAll();
  const plot = container.querySelector('.sales-chart-plot');
  plot.getBoundingClientRect = () => ({ left:0, width:600 });
  const bars = () => [...container.querySelectorAll('.sales-daily-bar')];
  const totals = () => container.querySelector('.sales-month-totals').textContent;
  const amount = totals(), initial = bars().length;
  await click(bars()[0]);
  for(let i=0; i<10; i++) await wheel(plot, { clientX:300, deltaY:-0.9 });
  await nextFrame();
  const reduced = bars().length;
  expect(reduced).toBe(Math.round(initial * Math.exp(-0.09)));
  expect(button('查看全段')).toBeUndefined();
  const first = bars()[0].dataset.date;
  expect(await wheel(plot, { ctrlKey:false, deltaX:1, deltaY:15 })).toBe(false);
  expect(await wheel(plot, { ctrlKey:false, deltaX:25, deltaY:1 })).toBe(true);
  await nextFrame();
  expect(bars()[0].dataset.date > first).toBe(true);
  expect(bars()).toHaveLength(reduced);
  await wheel(plot, { ctrlKey:false, deltaX:-3000, deltaY:0 });
  await nextFrame();
  expect(bars()[0].getAttribute('aria-pressed')).toBe('true');
  expect(totals()).toBe(amount);
  await pressReset();
  expect(bars()).toHaveLength(initial);
  expect(await wheel(plot, { ctrlKey:false, deltaX:30, deltaY:0 })).toBe(false);
});

it('cancels pending pinch events on reset and on switching a range with the same available dates', async () => {
  await withHistory();
  const plot = container.querySelector('.sales-chart-plot');
  await act(async () => {
    plot.dispatchEvent(wheelEvent({deltaY:-16}));
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey:true, key:'0', bubbles:true }));
  });
  await nextFrame();
  expect(byLabel('日期显示范围')).toBeNull();
  await act(async () => {
    plot.dispatchEvent(wheelEvent({deltaY:-16}));
    byLabel('趋势周期').querySelector('[value="monthly"]').click();
  });
  await nextFrame();
  expect(byLabel('日期显示范围')).toBeNull();
  expect(container.querySelectorAll('.sales-month-group')).toHaveLength(2);
});

it('ignores late period results after rapid month changes', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly'); await openMonth('2026-08');
  let finish;
  mocks.detail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await change(byLabel('选择月份'), '2026-07');
  expect(container.textContent).toContain('正在读取 2026-07');
  await change(byLabel('选择月份'), '2026-08');
  await act(async () => finish(aggregatePeriodSalesDetails(source('2026-07'), { period: '2026-07' })));
  expect(container.querySelector('.sales-details-heading h3').textContent).toContain('2026年8月');
});

it('applies the selected comparison stores to month details and never treats empty selection as all stores', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly'); await change(byLabel('月度模式'), 'comparison');
  await showAll();
  await click(button('清空店铺'));
  expect(monthBar('2026-08')).toBeUndefined();
  expect(container.querySelectorAll('.sales-store-entry')).toHaveLength(0);
  expect(container.querySelector('.sales-empty-chart').textContent).toBe('暂无数据');
  expect([...container.querySelectorAll('.sales-metric-choices b')].map(node=>node.textContent)).toEqual(['—','—','—','—']);
  await click(button('乙'));
  await openMonth('2026-08');
  expect(container.querySelectorAll('.sales-store-entry')).toHaveLength(1);
  expect(container.querySelector('.sales-store-entry').textContent).toContain('乙');
  await change(byLabel('选择月份'), '2026-07');
  expect(container.querySelectorAll('.sales-store-entry')).toHaveLength(1);
});

it('pins a shop until the explicit details button is used, then restores that shop on return', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly');
  expect(byLabel('月度模式').value).toBe('comparison');
  const group = monthBar('2026-08');
  const column = [...group.querySelectorAll('button[data-chart-store]')].find(node=>node.getAttribute('aria-label').includes(' · 甲 · '));
  await act(async()=>column.focus());
  expect(document.querySelector('.sales-hover-summary strong').textContent).toBe('2026-08 · 甲');
  await click(column.querySelector('.sales-grouped-segment'));
  expect(column.getAttribute('aria-pressed')).toBe('true');
  const pinned = () => container.querySelector('.sales-shop-pin');
  expect(pinned().textContent).toContain('2026-08 · 甲 店');
  await click(column);
  await click(group);
  await click(group.querySelector('.sales-month-columns'));
  expect(mocks.detail).not.toHaveBeenCalled();
  expect(container.querySelector('.sales-details-heading')).toBeNull();
  expect(pinned().textContent).toContain('甲 店');
  await click(button('查看明细'));
  expect(mocks.detail).toHaveBeenLastCalledWith({workspaceId:'W', ledgerId:'L',store:'all'});
  expect(container.querySelector('.sales-details-heading h3').textContent).toContain('2026年8月 · 甲店商品明细');
  await click(button('返回趋势'));
  expect(monthBar('2026-08').querySelectorAll('button[data-chart-store]')).toHaveLength(2);
  expect(pinned().textContent).toContain('甲 店');
  await click(byLabel('取消固定'));
  expect(pinned()).toBeNull();
});

it('keeps blank plot space inert and switches the pin without fetching other shops', async () => {
  await withHistory();
  await change(byLabel('趋势周期'), 'monthly');
  const group = monthBar('2026-08');
  const pin = () => container.querySelector('.sales-shop-pin');
  await click(group);
  expect(pin()).toBeNull();
  await click(group.querySelector('[data-chart-store="甲"]'));
  await click(group.querySelector('[data-chart-store="乙"]'));
  expect(pin().textContent).toContain('乙 店');
  expect(pin().querySelector('strong').textContent).toBe('¥20.00');
  expect(container.querySelectorAll('.sales-month-column[aria-pressed=true]')).toHaveLength(1);
  await change(byLabel('趋势指标'),'units');
  expect(pin().querySelector('strong').textContent).toBe('4 件');
  await click(button('乙'));
  expect(pin()).toBeNull();
  await click(button('乙'));
  expect(pin()).toBeNull();
  await click(monthBar('2026-08').querySelector('[data-chart-store="乙"]'));
  await change(byLabel('趋势月份'),'2026-07');
  expect(pin()).toBeNull();
  expect(mocks.detail).not.toHaveBeenCalled();
  await openMonth('2026-07');
  expect(container.querySelector('.sales-details-heading h3').textContent).toBe('2026年7月 · 店铺明细');
});

it('uses the pinned ledger and store together, even with another month visible', async () => {
  await withHistory();
  await change(byLabel('趋势周期'),'monthly');
  await change(byLabel('趋势月份'),'all');
  await showAll();
  await click(monthBar('2026-08').querySelector('[data-chart-store="乙"]'));
  await click(monthBar('2026-07').querySelector('[data-chart-store="乙"]'));
  expect(mocks.detail).not.toHaveBeenCalled();
  expect(container.querySelector('.sales-shop-pin').textContent).toContain('2026-07 · 乙 店');
  await click(button('查看明细'));
  expect(mocks.detail).toHaveBeenLastCalledWith({workspaceId:'W',ledgerId:'P',store:'all'});
  expect(container.querySelector('.sales-details-heading h3').textContent).toContain('2026年7月 · 乙店商品明细');
});

it('opens crowded product details with every pie sector and keeps the optional top six in sync', async () => {
  const period = '2026-08';
  const rows = Array.from({length:30},(_,i)=>({store:'甲',platformSkc:'SKC-'+i,platformSku:'SKU-'+i,
    quantityExact:'1',amountExact:String(i+1),sourceAddedDate:period+'-01'}));
  mocks.month.mockResolvedValue({period,sourceRows:rows});
  mocks.detail.mockResolvedValue(aggregatePeriodSalesDetails(rows,{period}));
  await act(async()=>root.render(<SalesAnalytics {...props} workspaceId="ranked" />));
  await change(byLabel('趋势周期'),'monthly');
  expect([...container.querySelectorAll('.sales-chart-axis span')].map(node=>node.textContent)).toEqual(['500','400','300','200','100','0']);
  await click(monthBar(period).querySelector('button[data-chart-store]'));
  await click(button('查看明细'));
  const sectors = () => [...container.querySelectorAll('.sales-store-pie [role=button]')];
  expect(sectors()).toHaveLength(30);
  expect(container.querySelector('.sales-contribution-ranks')).toBeNull();
  await act(async () => Simulate.click(sectors().find(node => node.getAttribute('aria-label').startsWith('SKC-2 '))));
  expect(container.querySelector('tr[data-highlighted] strong').textContent).toBe('SKC-2');
  await click(button('查看占比前六'));
  const rankings = container.querySelectorAll('.sales-contribution-ranks button');
  expect(rankings).toHaveLength(6);
  expect(rankings[0].textContent).toBe('SKC-296.5%');
  await click(rankings[5]);
  expect(container.querySelector('tr[data-highlighted] strong').textContent).toBe('SKC-24');
  expect(sectors()).toHaveLength(30);
  expect(container.querySelector('.sales-contribution-ranks [aria-pressed=true]').textContent).toContain('SKC-24');
  expect(sectors().find(node => node.getAttribute('aria-pressed') === 'true').getAttribute('aria-label')).toMatch(/^SKC-24 /);
  await click(button('收起占比前六'));
  expect(container.querySelector('.sales-contribution-ranks')).toBeNull();
  expect(sectors()).toHaveLength(30);
});

it('keeps full SKC composition while searching and jumps to the chosen product page', async () => {
  await openDay(); await openStore();
  const before = container.querySelector('[aria-label="销售额SKC构成"]').innerHTML;
  await change(container.querySelector('.sales-details-controls input'), 'SKC-00');
  expect(container.querySelector('[aria-label="销售额SKC构成"]').innerHTML).toBe(before);
  const slice = [...container.querySelectorAll('.sales-store-pie [role="button"]')].find(node => node.getAttribute('aria-label').startsWith('SKC-12 '));
  await act(async()=>Simulate.click(slice));
  expect(container.querySelector('.sales-details-controls input').value).toBe('');
  expect(container.querySelector('[data-highlighted="true"]').textContent).toContain('SKC-12');
  expect(container.querySelector('.sales-pagination').textContent).toContain('第 3/4 页');
});

it('follows two selected stores from a date to a losing SKU inside a profitable SKC and back', async () => {
  const period = '2026-08';
  const rows = [
    ['27','S','GREEN',70,1], ['27','S','RED',5,1], ['27','S','RED',15,2],
    ['680','B','OTHER',50,1], ['20','EXCLUDE','HIDDEN',900,1],
  ].map(([store, platformSkc, platformSku, amount, quantity]) => ({
    store, platformSkc, platformSku, sourceAddedDate: period + '-01', supplierNumber: 'SUP',
    amountExact: String(amount), quantityExact: String(quantity),
  }));
  rows.push({ ...rows[0], sourceAddedDate: period + '-02' });
  const costs = ['GREEN','RED','OTHER','HIDDEN'].map(platformSku => ({
    platformSku, unitCost: 10, checkedPeriod: period, withinPeriod: true, resolutionStatus: 'resolved', currency: 'CNY',
  }));
  mocks.month.mockResolvedValue({ period, sourceRows: rows });
  mocks.detail.mockImplementation(async ({date}) => aggregatePeriodSalesDetails(rows,{period,date}));
  mocks.profit.mockResolvedValue(buildSalesProfitAnalysis({ ledger: { period, warehouseRate: 0, accountingMode: 'weighted' },
    rows, identities: rows, groups: groupReportSales(rows), costs, approvals: [] }));
  await act(async () => root.render(<SalesAnalytics {...props} workspaceId="comparison" />));
  await click(button('20'));
  expect(container.querySelector('.sales-daily-bar').getAttribute('aria-label')).toContain('商品利润 ¥90');
  await openDay();
  expect([...container.querySelectorAll('.sales-store-entry')].map(node => node.dataset.storeKey).sort()).toEqual(['27','680']);
  expect(container.querySelector('.sales-details-heading p').textContent).toContain('当日所选店铺合计 · 商品利润 ¥90');
  await click(byLabel('27店，查看亏损 SKU，1 个'));
  await click(byLabel('27店，查看亏损 SKU，1 个'));
  expect(container.querySelector('.sales-list-heading h3').textContent).toBe('27店 · 亏损 SKU');
  expect(container.querySelector('tbody strong').textContent).toBe('RED');
  expect(container.querySelector('tbody tr .sales-profit-cell').textContent).toContain('¥-10');
  expect(container.querySelector('tbody tr .sales-margin-col').textContent).toBe('-50.00%');
  expect(container.querySelector('.sales-period-products > .sales-list-scope').textContent).toBe('亏损 SKU 合计 · 销售原额 ¥20.00 · 采购成本 ¥30.00 · 仓储费 ¥0.00 · 商品利润 ¥-10.00');
  await change(byLabel('选择日期'), '2026-08-02');
  expect(container.textContent).toContain('该店本期没有亏损 SKU');
  await change(byLabel('选择日期'), '2026-08-01'); await click(button('返回店铺'));
  expect(container.querySelectorAll('.sales-store-entry')).toHaveLength(2);
  await openStore('27');
  expect(byLabel('查看商品')).toBeFalsy();
  expect(byLabel('排序').value).toBe('profitExact');
  expect(container.querySelector('tbody strong').textContent).toBe('S');
  await click(button('趋势'));
  expect(button('20').getAttribute('aria-pressed')).toBe('false');
});

it('starts on the latest calendar month and drags dates or months without opening a bar', async () => {
  await withHistory();
  const first = () => container.querySelector('[data-trend-index]');
  const plot = () => container.querySelector('.sales-chart-plot');
  const summary = () => container.querySelector('.sales-view-month');
  expect(first().dataset.date).toBe('2026-08-01');
  expect(container.querySelectorAll('.sales-daily-bar')).toHaveLength(31);
  expect(container.querySelector('.sales-summary-scope').textContent).toBe('2026-08 合计');
  await change(byLabel('趋势月份'),'recent3');
  await click(button('最近一个月'));
  const totals = container.querySelector('.sales-month-totals').textContent;
  expect(summary().textContent).toContain('2026-08 月度合计');
  const pointer = (type, clientX, clientY = 10) => act(async () => first().dispatchEvent(new PointerEvent(type, {
    bubbles:true, button:0, pointerId:1, isPrimary:true, clientX, clientY,
  })));
  const press = (target = first()) => act(async () => target.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1})));
  plot().getBoundingClientRect = () => ({left:0,width:620});
  await pointer('pointerdown',100);
  await pointer('pointermove',200);
  expect(plot().dataset.pan).toBe('active');
  await pointer('pointerup',200);
  await press();
  expect(plot().dataset.pan).toBe('ready');
  expect(first().dataset.date).toBe('2026-07-27');
  expect(summary()).toBeNull();
  expect(container.querySelector('.sales-daily-bar[aria-pressed=true]')).toBeNull();
  expect(container.querySelector('.sales-month-totals').textContent).toBe(totals);
  await pointer('pointerdown',100);
  await pointer('pointermove',102);
  await pointer('pointerup',102);
  await press();
  expect(first().getAttribute('aria-pressed')).toBe('true');
  await change(byLabel('趋势周期'),'monthly');
  expect([...container.querySelectorAll('.sales-month-group')].map(el=>el.dataset.periodKey)).toEqual(['P','L']);
  plot().getBoundingClientRect = () => ({left:0,width:620});
  await wheel(plot(),{clientX:620,deltaY:-100});
  expect(first().dataset.periodKey).toBe('L');
  expect(button('显示全段')).toBeTruthy();
  await change(byLabel('趋势月份'), 'all');
  await wheel(plot(), {clientX:620, deltaY:-100});
  expect(byLabel('月份显示范围')).toBeTruthy();
  expect(button('显示全段')).toBeUndefined();
  plot().getBoundingClientRect = () => ({left:0,width:620});
  await pointer('pointerdown',100);
  await pointer('pointermove',180);
  await pointer('pointercancel',180);
  await press(first().querySelector('[data-chart-store]'));
  expect(container.querySelector('.sales-shop-pin')).toBeNull();
  expect(first().dataset.periodKey).toBe('P');
  expect(summary().textContent).toContain('2026-07 月度合计');
  expect(mocks.detail).not.toHaveBeenCalled();
  await pointer('pointerdown',180);
  await pointer('pointerup',180);
  await press();
  expect(mocks.detail).not.toHaveBeenCalled();
  await press(first().querySelector('.sales-month-open'));
  expect(mocks.detail).toHaveBeenCalledWith(expect.objectContaining({ledgerId:'P'}));
});
