import 'fake-indexeddb/auto';
import { liveQuery } from 'dexie';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { db } from './db/clientDatabase';
import { derivedCacheDb, cachedDerived, clearDerivedMemory, sourceRevision, StaleDerivedResultError, invalidateDerivedCache, derivedValueBytes, observeSourceRevision } from './db/derivedCache';
import { setActiveMemberContext } from './repositories/selectionRepository';
import { readLedgerSalesAnalytics } from './repositories/salesAnalyticsRepository';
import { readLedgerSalesRows } from './repositories/ledgerReadCache';
import { readPageSaleChunks } from './repositories/ledgerPageSalesRepository';
import { readCostSaleIdentities } from './repositories/costActionSources';
import { readActionCostRows } from './repositories/profitCostIndex';
import { readProfitPageSales, warmImportedProfitSales } from './repositories/profitPageSalesRepository';
import { getLedgerSnapshot } from './repositories/profitRepository';
import { withCurrentLedgerResults } from './repositories/ledgerOverviewRepository';
import { readTopCostProducts } from './repositories/workspaceCostObservation';
import * as pageSales from './repositories/profitPageSalesRepository';
import { toggleAccountingMode, accountingRateKey } from './repositories/inventoryAccountingRepository';
import { readCachedReportProducts } from './repositories/derivedComputationService';
import { buildReportProducts } from '../domain/profitReports';
import { readMonthlyReportState } from './repositories/profitReportRepository';
import * as computation from './repositories/derivedComputationService';

function firstLiveResult(querier) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { subscription.unsubscribe(); reject(new Error('live query timed out')); }, 3000);
    const subscription = liveQuery(querier).subscribe({
      next(value) { clearTimeout(timeout); subscription.unsubscribe(); resolve(value); },
      error(error) { clearTimeout(timeout); subscription.unsubscribe(); reject(error); },
    });
  });
}

beforeEach(async () => {
  const values = new Map();
  vi.stubGlobal('localStorage', { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) });
  clearDerivedMemory();
  await derivedCacheDb.delete(); await derivedCacheDb.open();
  await db.delete(); await db.open();
  await setActiveMemberContext({ workspaceId: 'W', memberId: 'M' });
  await db.ledgers.put({ id: 'L', workspaceId: 'W', period: '2026-08', warehouseRate: '0' });
  await db.salesRows.add({ workspaceId: 'W', ledgerId: 'L', store: '甲', platformSku: 'A', quantity: 1, amount: 0.009, amountExact: '0.009', sourceAddedDate: '2026-08-01' });
});
afterEach(async () => { await db.delete(); await derivedCacheDb.delete(); vi.unstubAllGlobals(); });

it('reuses a compact list after memory eviction, without sharing mutable totals or exposing another workspace', async () => {
  await db.salesRows.toCollection().modify({platformSkc:'SC'});
  const read = () => withCurrentLedgerResults([{ id:'L' }, null, { id:'L' }]);
  const first = await read();
  expect(first).toHaveLength(1);
  expect(first[0].summary.revenueExact).toBe('0.009');
  first[0].summary.revenueExact = '999';
  first[0].currentResult.state = 'current';
  clearDerivedMemory();
  const fetch = vi.spyOn(db.costApprovals, 'where');
  try {
    const [again] = await firstLiveResult(read);
    expect(again.summary.revenueExact).toBe('0.009');
    expect(again.currentResult.state).toBe('pending');
    expect(fetch).not.toHaveBeenCalled();
    await setActiveMemberContext({ workspaceId:'other', memberId:'M' });
    expect(await read()).toEqual([]);
    await setActiveMemberContext({ workspaceId:'W', memberId:'M' });
    expect((await read())[0].summary.revenueExact).toBe('0.009');
  } finally { fetch.mockRestore(); }
});

it('preserves old totals without inferring profit from absent details, then uses the restored rows', async () => {
  const summary = { revenue:31.2, revenueExact:'31.208', quantity:7, sourceRowCount:1 };
  const archived = { id:'ARCH', workspaceId:'W', period:'2026-05', summary };
  await db.ledgers.add(archived);
  const read = async () => (await withCurrentLedgerResults([archived]))[0];
  const stored = await read();
  expect(stored.summary).toMatchObject({ revenueExact:'31.208', quantityExact:'7' });
  expect(stored.currentResult).toMatchObject({ state:'summary_only', profit:null, deductionStatus:null, needsAttention:true });
  await db.salesRows.add({workspaceId:'W', ledgerId:'ARCH', store:'乙', platformSku:'B', platformSkc:'SC', quantity:3, amount:12});
  expect((await read()).summary).toMatchObject({ revenueExact:'12', quantityExact:'3' });
  expect((await db.ledgers.get('ARCH')).summary).toEqual(summary);
});

it('keeps a warm list live for equal-count sales edits, rate corrections, mode changes and moved records', async () => {
  await db.salesRows.toCollection().modify({platformSkc:'SC'});
  const old = { id:'OLD', workspaceId:'W', period:'2026-07', warehouseRate:0.7 };
  await db.ledgers.put(old);
  const id = await db.salesRows.add({workspaceId:'W', ledgerId:old.id, store:'乙', platformSku:'B', platformSkc:'SCB', quantity:1, amount:11, amountExact:'11'});
  const read = () => withCurrentLedgerResults([{ id:'L' }, old]);
  await read();
  let current, failure;
  const sub = liveQuery(read).subscribe({ next:rows=>{current=rows;}, error:error=>{failure=error;} });
  const expectRows = (a,b) => vi.waitFor(()=>{
    expect(failure).toBeUndefined();
    expect(current?.map(row=>row.summary.revenueExact)).toEqual([a,b]);
  });
  try {
    await expectRows('0.009','11');
    await db.salesRows.update(id, {amount:22, amountExact:'22'});
    await expectRows('0.009','22');
    await db.salesRows.update(id, {ledgerId:'L'});
    await expectRows('22.009','0');
    expect(current[1].currentResult).toMatchObject({state:'empty', profit:null, needsAttention:true});
    expect(current[1].status).toBe('draft');
    await db.settings.put({ key:accountingRateKey(old),value:1.25 });
    await vi.waitFor(()=>expect(current[1].warehouseRate).toBe(1.25));
    const mode = await toggleAccountingMode('W');
    await vi.waitFor(()=>expect(current.map(row=>row.accountingMode)).toEqual([mode,mode]));
    await db.ledgers.delete('OLD');
    await vi.waitFor(()=>expect(current.map(row=>row.id)).toEqual(['L']));
    expect(failure).toBeUndefined();
  } finally { sub.unsubscribe(); }
});

it('reuses only a full newest-first ranking and refreshes it for equal-count sales edits or unavailable clocks', async () => {
  await db.salesRows.toCollection().modify({platformSkc:'SC'});
  const months = ['07','06'].map(month => ({ id:month, workspaceId:'W', period:'2026-' + month, warehouseRate:0 }));
  await db.ledgers.bulkAdd(months);
  const sale = {workspaceId:'W', store:'甲', platformSku:'B', platformSkc:'SB', quantity:1, amount:7, amountExact:'7'};
  const saleId = await db.salesRows.add({...sale, ledgerId:'07'});
  await db.salesRows.add({...sale, ledgerId:'06', platformSku:'C', platformSkc:'SC2', amount:10, amountExact:'10'});
  const read = async () => (await readTopCostProducts('W')).map(item=>[item.sku,item.recentRevenue]);
  await withCurrentLedgerResults([{id:'L'},months[0]]);
  expect(await read()).toEqual([['C','10'],['B','7'],['A','0.009']]);
  // Change all rows so that the next full list visits each month's sales.
  await db.salesRows.toCollection().modify({attribute:'蓝色'});
  await withCurrentLedgerResults([{id:'L'},...months]);
  clearDerivedMemory();
  const get = vi.spyOn(pageSales, 'readProfitPageSales');
  try {
    expect(await read()).toEqual([['C','10'],['B','7'],['A','0.009']]);
    expect(get.mock.calls.filter(([,options])=>options?.overviewOnly)).toHaveLength(0);
    await db.salesRows.update(saleId,{amount:18,amountExact:'18'});
    expect((await read())[0]).toEqual(['B','18']);
  } finally { get.mockRestore(); }
  const write = vi.spyOn(localStorage,'setItem').mockImplementation(()=>{ throw new Error('quota'); });
  try {
    await db.salesRows.update(saleId,{amount:2,amountExact:'2'});
    expect(await read()).toEqual([['C','10'],['B','2'],['A','0.009']]);
  } finally { write.mockRestore(); }
});

it('drops stale summaries if clocks cannot be written or a sales edit is rolled back', async () => {
  await db.salesRows.toCollection().modify({platformSkc:'SC'});
  const read = async () => (await withCurrentLedgerResults([{id:'L'}, {id:'absent'}]))[0].summary.revenueExact;
  expect(await read()).toBe('0.009');
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('storage full'); });
  try {
    await db.salesRows.toCollection().modify({amount:9,amountExact:'9'});
    expect(await read()).toBe('9');
  } finally { write.mockRestore(); }
  await expect(db.transaction('rw',db.salesRows,async()=>{
    await db.salesRows.toCollection().modify({amount:33,amountExact:'33'});
    throw new Error('test rollback');
  })).rejects.toThrow('test rollback');
  expect(await read()).toBe('9');
});
it('prepares imported profit sales at idle and the next page reuses the same calculation', async () => {
  const ledger = await db.ledgers.get('L');
  const idle = vi.fn();
  vi.stubGlobal('requestIdleCallback',idle);
  const worker = vi.spyOn(computation,'runDerivedComputation');
  try {
    warmImportedProfitSales(ledger.id,ledger.workspaceId);
    expect(idle).toHaveBeenCalledOnce();
    expect(worker).not.toHaveBeenCalled();
    idle.mock.calls[0][0]();
    await vi.waitFor(()=>expect(worker.mock.calls.some(([kind])=>kind === 'profit-page-sales')).toBe(true));
    await readProfitPageSales(ledger);
    expect(worker.mock.calls.filter(([kind])=>kind === 'profit-page-sales')).toHaveLength(1);
  } finally { worker.mockRestore(); }
});
it('keeps the first and final rows in order across paired pages, gaps and a short last page', async () => {
  const sale = await db.salesRows.toCollection().first();
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    ...sale, id: sale.id + i + (i < 1500 ? 1 : 4), platformSku: 'SKU-' + i,
  }));
  await db.salesRows.bulkAdd(rows);
  const ledger = await db.ledgers.get('L');
  const chunks = await readPageSaleChunks('W', 'L');
  expect(chunks).toHaveLength(3);
  const items = await readCostSaleIdentities(ledger, false);
  expect(items.map(item => item.platformSku)).toEqual(['A', ...rows.map(row => row.platformSku)]);
});

it('keeps recent month summaries through sales shard churn and retires them on source edits', async () => {
  const calculate = vi.fn(async () => (await db.salesRows.toCollection().first()).amount);
  const summary = index => cachedDerived({ scope: ['W', index], formula: 'summary', sharedInput: 'summary',
    persist: false, compute: calculate });
  for (let index = 0; index < 8; index++) await summary(index);
  await summary(0); // Revisiting the comparison protects it when a ninth input arrives.
  await summary(8);
  for (let index = 0; index < 32; index++) {
    await cachedDerived({ scope: ['W', index], formula: 'columns', sharedInput: true, persist: false, compute: () => index });
  }
  expect(await summary(0)).toBe(0.009);
  expect(await summary(8)).toBe(0.009);
  expect(calculate).toHaveBeenCalledTimes(9);
  await summary(1);
  expect(calculate).toHaveBeenCalledTimes(10);
  await db.salesRows.toCollection().modify({ amount: 5 });
  expect(await summary(0)).toBe(5);
  expect(calculate).toHaveBeenCalledTimes(11);
  expect(await derivedCacheDb.entries.count()).toBe(0);
});

it('keeps the sales shard just reused for comparison ahead of untouched background reads', async () => {
  const compute = vi.fn(index => index);
  const shard = index => cachedDerived({ scope:['W', index], formula:'sales-shard', persist:false,
    sharedInput:true, compute:()=>compute(index) });
  for (let i=0; i<12; i++) await shard(i);
  await shard(0);
  await shard(12);
  for (let i=0; i<12; i++) await cachedDerived({scope:[i],formula:'detail',persist:false,compute:()=>i});
  expect(await shard(0)).toBe(0);
  expect(compute).toHaveBeenCalledTimes(13);
  await shard(1);
  expect(compute).toHaveBeenCalledTimes(14);
});

it('keeps two pairs of movement results across a six-month chart and evicts comparison results after a source edit', async () => {
  const compute = vi.fn(async()=> (await db.salesRows.toCollection().first()).amount);
  const side = i=>cachedDerived({scope:['W', i], formula:'side',sharedInput:'comparison',persist:false,compute});
  for (let i=0;i<4;i++) await side(i);
  for (let i=0;i<36;i++) await cachedDerived({scope:['W', i],formula:'graph',sharedInput:i%6===0?'summary':true,persist:false,compute:()=>i});
  for (let i=0;i<4;i++) expect(await side(i)).toEqual(0.009);
  expect(compute).toHaveBeenCalledTimes(4);
  await db.salesRows.toCollection().modify({amount:7});
  expect(await side(0)).toBe(7);
  expect(compute).toHaveBeenCalledTimes(5);
});

it('shares the existing byte allowance between monthly summaries and sales columns', async () => {
  const calculate = vi.fn(index => index);
  const read = (index, summary) => cachedDerived({ scope: ['W', index], formula: 'shared-byte-budget',
    sharedInput: summary ? 'summary' : true, persist: false, measure: () => (summary ? 1 : 2) * 1024 * 1024, compute: () => calculate(index) });
  for (let i = 0; i < 6; i++) await read(i, true);
  for (let i = 6; i < 18; i++) await read(i, false);
  for (let i = 0; i < 28; i++) await cachedDerived({ scope: [i], formula: 'ordinary', persist: false, compute: () => i });
  for (let i = 2; i < 6; i++) await read(i, true);
  for (let i = 14; i < 18; i++) await read(i, false);
  expect(calculate).toHaveBeenCalledTimes(18);
  await read(1, true);
  await read(13, false);
  expect(calculate).toHaveBeenCalledTimes(20);
});

it('reuses monthly sales columns after summary churn but not after a sale edit or rollback', async () => {
  const sale = await db.salesRows.toCollection().first();
  const columns = () => readPageSaleChunks('W', 'L').then(([part]) => part.columns.find(([key]) => key === 'platformSku')[1]);
  expect(await columns()).toEqual(['A']);
  for (let i = 0; i < 32; i++) await cachedDerived({ scope: ['W', i], formula: 'month-status', compute: () => i, persist: false });
  const reads = vi.spyOn(db.salesRows, 'bulkGet');
  try {
    expect(await columns()).toEqual(['A']);
    expect(reads).not.toHaveBeenCalled();
    await expect(readPageSaleChunks('W2', 'L')).rejects.toThrow('账本不属于当前工作区');
    await db.salesRows.update(sale.id, { platformSku: 'B' });
    expect(await columns()).toEqual(['B']);
    expect(reads).toHaveBeenCalledOnce();
    await expect(db.transaction('rw', db.salesRows, db.ledgers, async () => {
      await db.salesRows.update(sale.id, { platformSku: 'C' });
      expect(await columns()).toEqual(['C']);
      throw new Error('abort edit');
    })).rejects.toThrow('abort edit');
    expect(await columns()).toEqual(['B']);
    clearDerivedMemory();
    expect(await columns()).toEqual(['B']);
  } finally { reads.mockRestore(); }
});

it('reuses identities from an actual page read and invalidates them after changing a sale in place', async () => {
  const ledger = await db.ledgers.get('L');
  await readPageSaleChunks('W','L');
  const reads = vi.spyOn(IDBObjectStore.prototype, 'getAll');
  expect((await readCostSaleIdentities(ledger,false)).map(row=>row.platformSku)).toEqual(['A']);
  expect(reads.mock.contexts.some(store=>store.name === 'salesRows')).toBe(false);
  const sale = await db.salesRows.toCollection().first();
  await db.salesRows.update(sale.id,{platformSku:'B'});
  expect((await readCostSaleIdentities(ledger,false)).map(row=>row.platformSku)).toEqual(['B']);
  expect(reads.mock.contexts.some(store=>store.name === 'salesRows')).toBe(true);
  reads.mockRestore();
});
it('reuses existing cost facts across a native append and drops them on a remote revision', async () => {
  const ledger = await db.ledgers.get('L');
  const base = {workspaceId:'W', ledgerId:'L', batchId:'B', platformSku:'S', platformSkc:'C', unitCost:2};
  const first = await db.erpCostRows.add({...base});
  const facts = () => db.transaction('r',db.erpCostRows,async () => {
    const result=new Map();
    await readActionCostRows(ledger, item=>result.set(item.header.id,item.coverage.unitCost));
    return result;
  });
  expect((await facts()).get(first)).toBe(2);
  const raw = vi.spyOn(IDBObjectStore.prototype,'getAll');
  const second = await db.erpCostRows.add({...base,platformSku:'T',unitCost:3});
  expect((await facts()).get(second)).toBe(3);
  raw.mockClear();
  await facts();
  expect(raw.mock.contexts.some(store=>store.name === 'erpCostRows')).toBe(false);
  localStorage.setItem('shopeers-table-source-revision-v1:erpCostRows',crypto.randomUUID());
  await facts();
  expect(raw.mock.contexts.some(store=>store.name === 'erpCostRows')).toBe(true);
  raw.mockRestore();
});
it('settles a live summary larger than the cache limit while still observing actual source edits', async () => {
  let runs=0;const values=[];
  const subscription=liveQuery(async()=>{
    runs++;await observeSourceRevision();
    const result=[];
    for(let month=0;month<36;month++)result.push(await cachedDerived({scope:['W',month],formula:'many-months@1',compute:async()=>db.salesRows.count()}));
    return result;
  }).subscribe(value=>values.push(value));
  try {
    await vi.waitFor(()=>expect(values.at(-1)).toEqual(Array(36).fill(1)),{timeout:3000});
    await new Promise(resolve=>setTimeout(resolve,120));
    const settled=runs;
    await new Promise(resolve=>setTimeout(resolve,120));
    expect(runs).toBe(settled);
    await db.salesRows.add({workspaceId:'W',ledgerId:'L',platformSku:'B',quantity:1,amount:2});
    await vi.waitFor(()=>expect(values.at(-1)).toEqual(Array(36).fill(2)),{timeout:3000});
  } finally { subscription.unsubscribe(); }
});
it('keeps durable cache across identical startup identity initialization but invalidates on a real identity change', async () => {
  const compute = vi.fn(async () => 'unchanged-business-result');
  const options = { scope: ['W', 'L'], formula: 'startup-idempotence@1', compute };
  await cachedDerived(options);
  const revision = sourceRevision();
  await Promise.all([setActiveMemberContext({ workspaceId: 'W', memberId: 'M' }), setActiveMemberContext({ workspaceId: 'W', memberId: 'M' })]);
  expect(sourceRevision()).toBe(revision);
  clearDerivedMemory();
  expect(await cachedDerived(options)).toBe('unchanged-business-result');
  expect(compute).toHaveBeenCalledTimes(1);
  await setActiveMemberContext({ workspaceId: 'W', memberId: 'M', role: 'viewer' });
  expect(sourceRevision()).not.toBe(revision);
  await cachedDerived(options);
  expect(compute).toHaveBeenCalledTimes(2);
});

it('does not reread a live ledger for receipt or audit updates, but observes same-count sales edits', async () => {
  await db.salesRows.where('ledgerId').equals('L').modify({ platformSkc: 'SKC-A' });
  const snapshots = [];
  const subscription = liveQuery(() => getLedgerSnapshot('L')).subscribe(value => snapshots.push(value));
  try {
    await vi.waitFor(() => expect(snapshots.at(-1)?.rows[0].amountExact).toBe('0.009'));
    await new Promise(resolve => setTimeout(resolve, 40));
    const before = snapshots.length, snapshot = snapshots.at(-1);
    const first = await readCachedReportProducts({ snapshot });
    await db.auditEvents.add({ workspaceId: 'W', action: 'receipt_reported' });
    await db.erpCostInbox.put({ id: 'RECEIPT', workspaceId: 'W', ledgerId: 'L', status: 'pending', adoption: { state: 'partial' } });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(snapshots).toHaveLength(before);
    expect(await readCachedReportProducts({ snapshot })).toBe(first);
    await db.salesRows.where('ledgerId').equals('L').modify({ amount: 2, amountExact: '2' });
    await vi.waitFor(() => expect(snapshots.at(-1)?.rows[0].amountExact).toBe('2'));
    expect(snapshots.at(-1).dataVersion).not.toBe(snapshot.dataVersion);
    const sidecarFailure = vi.spyOn(derivedCacheDb.revisions, 'put').mockRejectedValue(new Error('synthetic sidecar notification failure'));
    try {
      await db.salesRows.where('ledgerId').equals('L').modify({ amount: 3, amountExact: '3' });
      await vi.waitFor(() => expect(snapshots.at(-1)?.rows[0].amountExact).toBe('3'));
    } finally { sidecarFailure.mockRestore(); }
    await db.costApprovals.put({ id: 'MANUAL', workspaceId: 'W', ledgerId: 'L', platformSku: 'A', approvedAmount: 0 });
    await vi.waitFor(() => expect(snapshots.at(-1)?.approvals).toHaveLength(1));
    const beforeOtherLedger = snapshots.at(-1).dataVersion;
    await db.erpCostRows.add({ workspaceId: 'W', ledgerId: 'OTHER-MONTH', platformSku: 'OTHER', unitCost: 3 });
    await vi.waitFor(() => expect(snapshots.at(-1).dataVersion).not.toBe(beforeOtherLedger));
    await expect(readCachedReportProducts({ snapshot: snapshots.at(-1) })).resolves.toHaveLength(1);
    await setActiveMemberContext({ workspaceId: 'OTHER', memberId: 'M' });
    await vi.waitFor(() => expect(snapshots.at(-1)).toBeNull());
  } finally { subscription.unsubscribe(); }
});

it('reuses persisted exact results after closing databases and discarding process memory', async () => {
  const compute = vi.fn(async () => ({ exact: '0.00000001' }));
  const options = { scope: ['W', 'L', '甲'], formula: 'test@1', compute };
  await cachedDerived(options);
  db.close(); derivedCacheDb.close(); clearDerivedMemory();
  await db.open(); await derivedCacheDb.open();
  expect(await cachedDerived(options)).toEqual({ exact: '0.00000001' });
  expect(compute).toHaveBeenCalledTimes(1);
  await cachedDerived({ ...options, formula: 'test@2' });
  await cachedDerived({ ...options, scope: ['other', 'L', '甲'] });
  expect(compute).toHaveBeenCalledTimes(3);
});

it('keeps completed daily trends through cache pressure, but refreshes open dates and changed sales', async () => {
  const date = vi.spyOn(Date.prototype, 'toLocaleDateString');
  const worker = vi.spyOn(computation, 'runDerivedComputation');
  const calls = () => worker.mock.calls.filter(([kind]) => kind === 'sales').length;
  const read = async today => {
    date.mockReturnValue(today);
    return readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' });
  };
  try {
    await read('2026-08-01');
    await read('2026-08-02');
    await read('2026-09-01');
    expect(calls()).toBe(3);
    for (let i = 0; i < 30; i++) {
      await cachedDerived({ scope: ['W', 'L', i], formula: 'detail@1', compute: async () => i });
    }
    expect(await derivedCacheDb.entries.count()).toBeLessThanOrEqual(24);
    clearDerivedMemory();
    expect((await read('2026-09-02')).chartMonth.today).toBe('2026-09-02');
    expect(calls()).toBe(3);
    await db.salesRows.add({ workspaceId: 'W', ledgerId: 'L', store: '甲', platformSku: 'B',
      quantity: 1, amount: 1, amountExact: '1', sourceAddedDate: '2026-08-02' });
    expect((await read('2026-09-02')).monthTotalsExact.revenueExact).toBe('1.009');
    expect(calls()).toBe(4);
  } finally { date.mockRestore(); worker.mockRestore(); }
});

it('shares the raw snapshot for detail callers and retains only chart aggregates for navigation', async () => {
  const first = await readLedgerSalesRows('W', 'L');
  expect(await readLedgerSalesRows('W', 'L')).toBe(first);
  expect(await readLedgerSalesRows('foreign', 'L')).toEqual([]);
  const result = await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' });
  expect(result).not.toHaveProperty('sourceRows');
  expect(result.chartMonth.daily[0].revenueExact).toBe('0.009');
  expect(result.monthTotalsExact.revenueExact).toBe('0.009');
  expect(await derivedCacheDb.entries.count()).toBe(1);
  clearDerivedMemory();
  expect((await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).monthTotalsExact.revenueExact).toBe('0.009');
});

it('rejects a persisted result if sources change while measuring its retained size', async () => {
  const options = { scope: ['W', 'L'], formula: 'cooperative-measure@1', compute: async () => ['old'] };
  await cachedDerived(options);
  clearDerivedMemory();
  await expect(cachedDerived({ ...options, measure: async value => {
    await db.salesRows.toCollection().modify({ amountExact: '8' });
    return derivedValueBytes(value);
  } })).rejects.toBeInstanceOf(StaleDerivedResultError);
});

it('reads large interleaved ledgers cooperatively without leaking another ledger or changing source order', async () => {
  await db.salesRows.clear();
  const own = Array.from({ length: 1001 }, (_, index) => ({ id: index * 2 + 1, workspaceId: 'W', ledgerId: 'L', platformSku: 'SKU-' + index, amountExact: '0.00001' }));
  const foreign = own.map(row => ({ ...row, id: row.id + 1, workspaceId: 'OTHER', ledgerId: 'OTHER' }));
  await db.salesRows.bulkAdd([...own, ...foreign]);
  const rows = await readLedgerSalesRows('W', 'L', { strict: true, cooperative: true });
  expect(rows).toEqual(own);
  expect(await readLedgerSalesRows('W', 'L')).toBe(rows);
  await db.salesRows.update(own[500].id, { amountExact: '3' });
  expect((await readLedgerSalesRows('W', 'L', { strict: true, cooperative: true }))[500].amountExact).toBe('3');
});

it('does not reuse an old clock when storage remains readable but rejects revision writes', async () => {
  const first = await readLedgerSalesRows('W', 'L');
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('storage full'); });
  try {
    await db.salesRows.toCollection().modify({ amountExact: '5', amount: 5 });
    const current = await readLedgerSalesRows('W', 'L');
    expect(current).not.toBe(first); expect(current[0].amountExact).toBe('5');
    expect((await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).monthTotalsExact.revenueExact).toBe('5');
  } finally { write.mockRestore(); }
  await db.salesRows.toCollection().modify({ amountExact: '6', amount: 6 });
  expect((await readLedgerSalesRows('W', 'L'))[0].amountExact).toBe('6');
});

it('keeps sales reads and charts warm across cost/status edits while isolating rolled-back sales', async () => {
  const first = await readLedgerSalesRows('W', 'L');
  await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' });
  const compute = vi.spyOn(computation, 'runDerivedComputation');
  await db.costApprovals.put({ id: 'MANUAL-PROBE', workspaceId: 'W', ledgerId: 'L', platformSku: 'A', approvedAmount: 0 });
  await db.ledgers.update('L', { status: 'cost_pending', updatedAt: '2026-10-21T00:00:00Z' });
  expect(await readLedgerSalesRows('W', 'L')).toBe(first);
  expect((await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).monthTotalsExact.revenueExact).toBe('0.009');
  expect(compute).not.toHaveBeenCalled();
  await expect(db.transaction('rw', db.salesRows, async () => {
    await db.salesRows.toCollection().modify({ amountExact: '900' });
    expect((await readLedgerSalesRows('W', 'L'))[0].amountExact).toBe('900');
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  expect((await readLedgerSalesRows('W', 'L'))[0].amountExact).toBe('0.009');
  await db.salesRows.toCollection().modify({ amountExact: '2', amount: 2 });
  expect((await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).monthTotalsExact.revenueExact).toBe('2');
  compute.mockRestore();
});

it('persists real live-query sales results and reuses them without computation after memory clear and restart', async () => {
  const compute = vi.spyOn(computation, 'runDerivedComputation');
  const query = async () => readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' });
  try {
    const first = await firstLiveResult(query);
    expect(first.monthTotalsExact.revenueExact).toBe('0.009');
    expect(await derivedCacheDb.entries.count()).toBe(1);
    expect(compute).toHaveBeenCalledTimes(1);
    compute.mockClear(); clearDerivedMemory();
    expect((await firstLiveResult(query)).monthTotalsExact).toEqual(first.monthTotalsExact);
    expect(compute).not.toHaveBeenCalled();
    db.close(); derivedCacheDb.close(); clearDerivedMemory();
    await db.open(); await derivedCacheDb.open();
    expect((await firstLiveResult(query)).chartMonth).toEqual(first.chartMonth);
    expect(compute).not.toHaveBeenCalled();
    // Deferring optional cache persistence must not relax business writes.
    await expect(firstLiveResult(async () => db.salesRows.add({ workspaceId: 'W', ledgerId: 'L', platformSku: 'FORBIDDEN' }))).rejects.toMatchObject({ name: 'ReadOnlyError' });
    expect(await db.salesRows.count()).toBe(1);
  } finally { compute.mockRestore(); }
});

it('observes same-count and same-value writes after a live-query persistent-cache hit', async () => {
  await firstLiveResult(async () => readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' }));
  clearDerivedMemory();
  const emissions = [], errors = [];
  const subscription = liveQuery(async () => readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).subscribe({ next: value => emissions.push(value.monthTotalsExact.revenueExact), error: error => errors.push(error) });
  try {
    await vi.waitFor(() => expect(emissions.at(-1)).toBe('0.009'));
    await db.salesRows.where('ledgerId').equals('L').modify({ amountExact: '2', amount: 2 });
    await vi.waitFor(() => expect(emissions.at(-1)).toBe('2'));
    const priorCount = emissions.length, priorRevision = sourceRevision();
    await db.salesRows.where('ledgerId').equals('L').modify({ amountExact: '2', amount: 2 });
    await vi.waitFor(() => expect(emissions.length).toBeGreaterThan(priorCount));
    expect(emissions.at(-1)).toBe('2');
    expect(sourceRevision()).not.toBe(priorRevision);
    expect(errors).toEqual([]);
    expect(await db.salesRows.count()).toBe(1);
  } finally { subscription.unsubscribe(); }
});

it('invalidates same-count row replacement, formal costs, approvals, rate and restore clear', async () => {
  const compute = vi.fn(async () => 'value');
  const options = { scope: ['W', 'L'], formula: 'test', compute };
  await cachedDerived(options);
  const mutations = [
    () => db.salesRows.where('ledgerId').equals('L').modify({ amountExact: '2' }),
    () => db.erpCostRows.add({ ledgerId: 'L', platformSku: 'A', unitCost: 0 }),
    () => db.costApprovals.put({ id: 'manual', ledgerId: 'L', status: 'approved' }),
    () => db.costApprovals.update('manual', { status: 'revoked' }),
    () => db.ledgers.update('L', { warehouseRate: '0.12' }),
    () => db.monthlySupplementRows.add({ id: 'supplement', ledgerId: 'L' }),
    () => db.salesRows.clear(),
  ];
  for (const mutate of mutations) {
    const previous = sourceRevision(); await mutate();
    expect(sourceRevision()).not.toBe(previous);
    await cachedDerived(options);
  }
  expect(compute).toHaveBeenCalledTimes(mutations.length + 1);
});

it('rejects an old worker result and a stale profit snapshot after mutation', async () => {
  let finish;
  const result = cachedDerived({ scope: ['W', 'L'], formula: 'race', persist: false, compute: () => new Promise(resolve => { finish = resolve; }) });
  await Promise.resolve();
  const snapshot = await getLedgerSnapshot('L');
  await db.ledgers.update('L', { warehouseRate: 2 });
  finish('old');
  await expect(result).rejects.toBeInstanceOf(StaleDerivedResultError);
  await expect(readCachedReportProducts({ snapshot })).rejects.toBeInstanceOf(StaleDerivedResultError);
  expect(await derivedCacheDb.entries.count()).toBe(0);
});

it('rejects a revision change while sidecar persistence is queued', async () => {
  const result = cachedDerived({ scope: ['W', 'L'], formula: 'queued-race', compute: () => {
    setTimeout(() => invalidateDerivedCache(false), 0);
    return { exact: 'old-result' };
  } });
  await expect(result).rejects.toBeInstanceOf(StaleDerivedResultError);
  expect(await derivedCacheDb.entries.count()).toBe(0);
  expect(await db.salesRows.count()).toBe(1);
});

it('bounds disposable disk entries and preserves source data', async () => {
  const overview = { scope:['W'], formula:'navigation-summary', navigation:true, compute:vi.fn(()=>[1,2]) };
  await cachedDerived(overview);
  for (let index = 0; index < 30; index++) await cachedDerived({ scope: [index], formula: 'bound', compute: () => index });
  expect(await derivedCacheDb.entries.count()).toBe(24);
  clearDerivedMemory();
  expect(await cachedDerived(overview)).toEqual([1,2]);
  expect(overview.compute).toHaveBeenCalledOnce();
  expect(await db.salesRows.count()).toBe(1);
});

it('bounds large evidence on the heap even with a custom revision reader and a single result row', async () => {
  const value = [{ history: 'x'.repeat(9 * 1024 * 1024) }];
  const compute = vi.fn(() => value), revisionReader = () => 'unchanged';
  const options = { scope: ['W'], formula: 'large-custom-reader', revisionReader, compute, persist: false };
  expect(await cachedDerived(options)).toBe(value);
  expect(await cachedDerived(options)).toBe(value);
  expect(compute).toHaveBeenCalledTimes(2);
  expect(await db.salesRows.count()).toBe(1);
});

it('evicts custom-reader results under a shared byte budget and leaves authoritative rows intact', async () => {
  const value = [{ history: 'x'.repeat(5 * 1024 * 1024) }], revisionReader = () => 'unchanged';
  const first = vi.fn(() => value);
  await cachedDerived({ scope: [0], formula: 'heap-budget', revisionReader, compute: first, persist: false });
  for (let index = 1; index < 7; index++) await cachedDerived({ scope: [index], formula: 'heap-budget', revisionReader, compute: () => structuredClone(value), persist: false });
  await cachedDerived({ scope: [0], formula: 'heap-budget', revisionReader, compute: first, persist: false });
  expect(first).toHaveBeenCalledTimes(2);
  expect(await db.salesRows.count()).toBe(1);
});

it('stops size estimation without serializing or visiting the rest of an oversized evidence object', () => {
  const unread = vi.fn(() => { throw Error('the rest must not be traversed'); });
  const large = { history: 'x'.repeat(1024), get remainder() { return unread(); }, toJSON() { throw Error('must not serialize'); } };
  expect(derivedValueBytes(new Map([['evidence', large]]), 512)).toBeGreaterThan(512);
  expect(unread).not.toHaveBeenCalled();
  const shared = { amount: '0.00000001' }; shared.self = shared;
  expect(derivedValueBytes(new Set([shared]))).toBeGreaterThan(0);
});

it('persists consumed profit exact fields and compact provenance across a restart', async () => {
  await db.salesRows.where('ledgerId').equals('L').modify({ platformSkc: 'SKC' });
  const snapshot = await getLedgerSnapshot('L');
  const exact = buildReportProducts({ ledger: snapshot.ledger, salesRows: snapshot.rows, erpCosts: snapshot.costs, approvals: snapshot.approvals, allowMissing: true });
  const cold = await readCachedReportProducts({ snapshot });
  expect(cold).toEqual(exact.map(row => ({ ...row, sourceRowCount: row.sourceRows.length })));
  expect(await derivedCacheDb.entries.count()).toBe(1);
  db.close(); derivedCacheDb.close(); clearDerivedMemory();
  await db.open(); await derivedCacheDb.open();
  expect(await readCachedReportProducts({ snapshot: await getLedgerSnapshot('L') })).toEqual(cold);
});

it('persists report headers without report files while keeping original evidence', async () => {
  await db.profitReports.put({ id: 'R', ledgerId: 'L', workspaceId: 'W', createdAt: '2026-08-01', fileBase64: 'original-evidence' });
  expect((await readMonthlyReportState('L')).reports[0].fileBase64).toBeUndefined();
  clearDerivedMemory();
  const stored = await derivedCacheDb.entries.toArray();
  expect(JSON.stringify(stored)).not.toContain('original-evidence');
  expect((await readMonthlyReportState('L')).reports[0].id).toBe('R');
  expect((await db.profitReports.get('R')).fileBase64).toBe('original-evidence');
});

it('observes same-count value edits for each live query even after a shared memory hit', async () => {
  await readLedgerSalesRows('W', 'L');
  const emissions = [];
  const subscription = liveQuery(() => readLedgerSalesRows('W', 'L')).subscribe(rows => emissions.push(rows[0]?.amountExact));
  try {
    await vi.waitFor(() => expect(emissions.at(-1)).toBe('0.009'));
    await db.salesRows.where('ledgerId').equals('L').modify({ amountExact: '0.0001' });
    await vi.waitFor(() => expect(emissions.at(-1)).toBe('0.0001'));
  } finally { subscription.unsubscribe(); }
});

it('falls back to correct calculation and source reads when optional cache storage fails', async () => {
  const get = vi.spyOn(derivedCacheDb.entries, 'get').mockRejectedValue(new Error('cache unavailable'));
  const revisionGet = vi.spyOn(derivedCacheDb.revisions, 'get').mockRejectedValue(new Error('cache unavailable'));
  try {
    expect(await cachedDerived({ scope: ['W'], formula: 'fallback', compute: () => ({ exact: '0.0001' }) })).toEqual({ exact: '0.0001' });
    expect((await readLedgerSalesRows('W', 'L'))[0].amountExact).toBe('0.009');
  } finally { get.mockRestore(); revisionGet.mockRestore(); }
});

it('returns the correct live-query result if detached sidecar persistence fails', async () => {
  const put = vi.spyOn(derivedCacheDb.entries, 'put').mockRejectedValue(new Error('cache quota exceeded'));
  try {
    const result = await firstLiveResult(async () => readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' }));
    expect(result.monthTotalsExact.revenueExact).toBe('0.009');
    expect(put).toHaveBeenCalled();
    expect(await derivedCacheDb.entries.count()).toBe(0);
    expect(await db.salesRows.count()).toBe(1);
  } finally { put.mockRestore(); }
});

it('caches worker chart output and distinguishes a missing comparison store from known zero', async () => {
  const scope = { workspaceId: 'W', ledgerId: 'L' };
  const data = await readLedgerSalesAnalytics(scope);
  expect(data.chartMonth.daily[0].revenueExact).toBe('0.009');
  const missing = await readLedgerSalesAnalytics({ ...scope, store: 'missing', allowMissingStore: true });
  expect(missing.chartMonth.missingStore).toBe(true);
  expect(missing.chartMonth.daily[0].revenueExact).toBeNull();
  await expect(readLedgerSalesAnalytics({ ...scope, store: 'missing' })).rejects.toThrow('店铺');
  await db.salesRows.add({ workspaceId: 'W', ledgerId: 'L', store: 'ALL', platformSku: 'B', quantity: 0, amountExact: '0', sourceAddedDate: '2026-08-01' });
  expect((await readLedgerSalesAnalytics(scope)).monthTotalsExact.revenueExact).toBe('0.009');
  const zero = await readLedgerSalesAnalytics({ ...scope, store: 'ALL' });
  expect(zero.chartMonth.missingStore).toBe(false);
  expect(zero.monthTotalsExact.revenueExact).toBe('0');
});

it('retries a commit revision change during snapshot and sales reads but bounds continuous changes', async () => {
  const original = db.ledgers.get.bind(db.ledgers);
  const get = vi.spyOn(db.ledgers, 'get');
  try {
    get.mockImplementationOnce(async key => { const ledger = await original(key); invalidateDerivedCache(false); return ledger; });
    expect((await getLedgerSnapshot('L')).ledger.id).toBe('L');
    expect(get).toHaveBeenCalledTimes(2);
    get.mockClear();
    get.mockImplementationOnce(async key => { const ledger = await original(key); invalidateDerivedCache(false); return ledger; });
    expect((await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).monthTotalsExact.revenueExact).toBe('0.009');
    expect(get).toHaveBeenCalledTimes(2);
    get.mockClear();
    get.mockImplementation(async key => { const ledger = await original(key); invalidateDerivedCache(false); return ledger; });
    await expect(getLedgerSnapshot('L')).rejects.toBeInstanceOf(StaleDerivedResultError);
    expect(get).toHaveBeenCalledTimes(3);
  } finally { get.mockRestore(); }
});

it('supports save followed immediately by fresh snapshot and sales reads', async () => {
  for (let index = 0; index < 8; index++) {
    await db.ledgers.update('L', { warehouseRate: String(index) });
    expect((await getLedgerSnapshot('L')).ledger.warehouseRate).toBe(String(index));
    await db.salesRows.where('ledgerId').equals('L').modify({ amountExact: String(index) });
    expect((await readLedgerSalesAnalytics({ workspaceId: 'W', ledgerId: 'L' })).monthTotalsExact.revenueExact).toBe(String(index));
  }
});
