import 'fake-indexeddb/auto';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { db, DEFAULT_WORKSPACE_ID, createOrGetMonthlyLedger, setActiveMemberContext,
  previewSalesImports, saveSalesImports, saveManualCostOverride, updateLedgerWarehouseRate } from './database';
import { previewMonthlySupplement, adoptMonthlySupplement } from './repositories/profitReportRepository';
import { toggleAccountingMode } from './repositories/inventoryAccountingRepository';
import { readProfitMovement, readProductHistory } from './repositories/profitMovementRepository';
import { readSalesCatalogLinks } from './repositories/selectionRepository';
import { createSalesSourceCoverage } from '../domain/selectionSalesLabels';
import { compareProfits, defaultComparison } from '../domain/profitComparison';
import { productActivity, trackedProducts } from '../domain/productMovement';

const workspaceId = DEFAULT_WORKSPACE_ID;
const prior = '2025-10', current = '2025-11';
let ledgers;
const pair = (target = current, extra) => readProfitMovement({ workspaceId, ledgers, target, ...extra });
const sale = (sku, qty, amount, day = '11', parent = sku) => ({
  platformSku: sku, platformSkc: 'K' + parent, supplierNumber: 'F', attribute: '红',
  quantity: qty, quantityExact: String(qty), amount, amountExact: String(amount), day,
});
async function shop(period, store, sales, costs, scope = 'full_month') {
  const ledgerId = ledgers.find(l => l.period === period).id;
  const rows = sales.map(({day, ...row}, i) => ({ ...row, store, sourceRow: i + 2, sourceAddedDate: period + '-' + day }));
  const input = { workspaceId, period, items: [{ itemId:store, storeName:store, fileName:store+'.xlsx', fileHash:store+period,
    mapping:{ platformSku:'SKU', platformSkc:'SKC', quantity:'数量', amount:'金额' },
    summary:{ sourceRowCount: rows.length, errorCount:0 }, sourceCoverage:createSalesSourceCoverage({ period, storeName: store, scope }),
    importMode: scope === 'partial' ? 'append' : 'replace_store_month', rows }] };
  const preview = await previewSalesImports(input);
  await saveSalesImports({ ...input, preview, overwriteSignature:preview.targetSignature });
  for (const [platformSku, unitCost] of Object.entries(costs)) {
    await saveManualCostOverride({ledgerId,store,platformSku,unitCost,reason:'价格核对'});
  }
}
async function supplements(ledger, amount, dispatch) {
  const keys = { workspaceId, period: ledger.period, ledgerId:ledger.id, mode:'manual' };
  for (const input of [
    { ...keys, kind:'dispatch', adoptedQuantityExact:String(dispatch), rows:[] },
    { ...keys, kind:'deduction', rows:[{kind:'deduction', manual:true, store:'甲', signedAmountExact:String(amount), sourceRow:1}] },
  ]) await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
}
beforeEach(async () => {
  await db.delete(); await db.open(); await setActiveMemberContext({workspaceId,memberId:'user',role:'finance'});
  ledgers = [await createOrGetMonthlyLedger({workspaceId,period:prior}), await createOrGetMonthlyLedger({workspaceId,period:current})];
  for (const ledger of ledgers) await updateLedgerWarehouseRate(ledger.id,ledger.period === prior ? 1 : 2);
});
afterEach(async () => db.delete());

it('pairs exact month-to-date values, follows store cutoffs, and keeps whole-month charges separate',async()=>{
  vi.setSystemTime(new Date('2025-11-13T08:00:00Z'));
  try {
    await shop(prior,'甲',[sale('A',1,15,'04'),sale('A',9,135,'20')],{A:4});
    await shop(current,'甲',[sale('A',1,31,'04')],{A:4});
    expect(defaultComparison(current)).toBe('mtd');
    expect(defaultComparison(prior)).toBe('previous');
    expect(compareProfits(await pair()).total.delta.decimal()).toBe('-75');
    const mtd = async keys=>compareProfits(await pair(current,{mode:'mtd',keys}),keys);
    const result=await mtd();
    expect(result.total.delta.decimal()).toBe('15');
    expect(result.prior.range.through).toBe('2025-10-04');
    await supplements(ledgers[0],'7.15',0);
    await supplements(ledgers[1],'2',0);
    expect((await mtd()).net).toBe(false);
    expect((await mtd()).total.delta.decimal()).toBe('15');
    expect(compareProfits(await pair()).net).toBe(true);
    await shop(prior,'乙',[sale('B',1,15,'06')],{B:4});
    await shop(current,'乙',[sale('B',1,42,'08')],{B:4});
    expect((await mtd()).current.range.through).toBe('2025-11-04');
    const second=await mtd(['乙']);
    expect(second.current.range.through).toBe('2025-11-08');
    expect(second.total.delta.decimal()).toBe('26');
    await saveManualCostOverride({ledgerId:ledgers[1].id,store:'乙',platformSku:'B',unitCost:0,reason:'修正'});
    expect((await mtd(['乙'])).total.delta.decimal()).toBe('30');
    await toggleAccountingMode(workspaceId);
    expect((await mtd(['乙'])).total.delta.decimal()).toBe('30');
  } finally { vi.useRealTimers(); }
});

it('restricts both custom intervals to their own ledger and preserves gaps and known zeros',async()=>{
  await shop(current,'甲',[sale('A',1,15,'01'),sale('A',2,30,'08'),sale('B',7,90,'15')],{A:3});
  const range = (from,through)=>({from:current+'-'+from,through:current+'-'+through});
  const scoped=(first,second)=>pair(current,{mode:'range',custom:current,ranges:{current:second,prior:first}});
  const week1=range('01','07'),week2=range('08','14');
  const result=compareProfits(await scoped(week1,week2));
  expect(result.total.delta.decimal()).toBe('10');
  expect(result.products).toHaveLength(1);
  expect(compareProfits(await scoped(week2,week2)).comparable).toBe(false);
  expect(compareProfits(await scoped(range('02','07'),week2)).total.prior.profit.n).toBe(0n);
  expect(compareProfits(await scoped(week1,range('15','20'))).pending).toHaveLength(1);
  await expect(scoped(week1,range('15','11'))).rejects.toThrow('日期');
  await expect(scoped(week1,{...week2,through:'2025-12-01'})).rejects.toThrow('日期');
  await shop(prior,'甲',[sale('A',1,15,'01')],{A:3},'partial');
  expect(compareProfits(await pair(current,{mode:'mtd'})).comparable).toBe(false);
});

it('keeps an empty comparison month unavailable and picks up its first sale after import', async () => {
  await shop(current, '甲', [sale('A', 2, 24)], {A:3});
  const empty = await pair();
  expect(empty.prior.unavailable).toContain('暂无销售明细');
  expect(empty.current.sales[0].profit.decimal()).toBe('14');
  await shop(prior, '甲', [sale('A', 2, 18)], {A:4});
  const loaded = await pair();
  expect(loaded.prior.unavailable).toBeUndefined();
  expect(loaded.prior.sales[0].profit.decimal()).toBe('8');
});

it('explains each store and every sale including disappeared variants, refreshes after corrections and never mutates ledgers', async () => {
  await shop(prior,'甲',[sale('A',10,100),sale('B',5,25)],{A:4,B:1});
  await shop(current,'甲',[sale('A',6,72),sale('C',2,30)],{A:3,C:5});
  await shop(prior,'乙',[sale('A',1,8)],{A:1});
  await shop(current,'乙',[sale('A',3,18)],{A:1});
  const snapshot = () => Promise.all([db.ledgers,db.salesRows,db.costApprovals].map(table=>table.toArray()));
  const before = await snapshot();
  const result = compareProfits(await pair());
  // A at 甲: 50 -> 42, B: 15 -> absent, C: absent -> 16, A at 乙: 6 -> 9.
  expect(result.total.delta.decimal()).toBe('-4');
  expect(result.shops.map(item=>[item.store,item.delta.decimal()])).toEqual([['甲','-7'],['乙','3']]);
  const a = result.products.find(p => p.skc === 'KA');
  expect(a.delta.decimal()).toBe('-5');
  expect(a.lines).toHaveLength(2);
  const effects = a.shops.find(s=>s.store==='甲').effects;
  expect(['volume','price','cost','warehouse'].map(k=>effects[k].decimal())).toEqual(['-20','12','6','-6']);
  expect(productActivity(result.products.find(p=>p.skc==='KB'),result)).toBe('stopped');
  expect(productActivity(result.products.find(p=>p.skc==='KC'),result)).toBe('started');
  expect(await snapshot()).toEqual(before);
  for (const target of [current,current+'-11']) {
    const selected = compareProfits(await pair(target,{mode:'lastMonth'}),['乙']);
    expect(selected.total.delta.decimal()).toBe('3');
    expect(selected.products).toHaveLength(1);
  }
  await saveManualCostOverride({ ledgerId:ledgers[1].id, store:'甲',platformSku:'A',unitCost:0,reason:'更新单价' });
  expect(compareProfits(await pair()).total.delta.decimal()).toBe('14');
  await toggleAccountingMode(workspaceId);
  expect(compareProfits(await pair()).total.delta.decimal()).toBe('14');
});

it('rechecks both comparison and product history on rate changes and workspace switches', async()=>{
  await shop(prior,'甲',[sale('A',3,24)],{A:3});
  await shop(current,'甲',[sale('A',3,30)],{A:3});
  const history = async () => (await readProductHistory({workspaceId, ledgers, end:current, skc:'KA'})).at(-1).profit.decimal();
  expect(compareProfits(await pair()).total.delta.decimal()).toBe('3');
  expect(await history()).toBe('15');
  await updateLedgerWarehouseRate(ledgers[1].id, '0.50');
  expect(await history()).toBe('19.5');
  expect(compareProfits(await pair()).total.delta.decimal()).toBe('7.5');
  await expect(pair(current,{workspaceId:'other'})).rejects.toThrow('工作区');
  await expect(readProductHistory({workspaceId:'other',ledgers,end:current,skc:'KA'})).rejects.toThrow('工作区');
});

it('uses signed deductions and unallocated dispatch only in the monthly bridge, never in a dated SKU',async()=>{
  await shop(prior,'甲',[sale('A',10,100)],{A:4});
  await shop(current,'甲',[sale('A',6,72)],{A:3});
  await supplements(ledgers[0],'1.239',3);
  const incomplete = compareProfits(await pair());
  expect(incomplete.canNet).toBe(false);
  expect(incomplete.total.delta.decimal()).toBe('-8');
  await supplements(ledgers[1],'-0.412',4);
  const data = await pair();
  const both = compareProfits(data);
  expect(both.net).toBe(true);
  expect(both.total.effects.deduction.decimal()).toBe('1.651');
  expect(both.total.effects.dispatch.decimal()).toBe('5');
  expect(both.total.delta.decimal()).toBe('-1.349');
  expect(compareProfits(data,null,'before').total.delta.decimal()).toBe('-3');
  expect(compareProfits(data,null,'sales').total.delta.decimal()).toBe('-8');
  const stale = { ...data.current.deduction,
    byStore:new Map([...data.current.deduction.byStore,['乙','4']]) };
  const unmatched = compareProfits({...data,current:{...data.current,deduction:stale}});
  expect(unmatched.canNet).toBe(false);
  expect(unmatched.warnings.join()).toContain('扣款与销售店铺范围不同');
  expect(unmatched.total.delta.decimal()).toBe('-3');
  const day = compareProfits(await pair(current+'-11',{mode:'lastMonth'}));
  expect(day.total.delta.decimal()).toBe('-8');
  expect(day.total.effects).not.toHaveProperty('deduction');
  expect(day.warnings.join()).toContain('未标日期');
});

it('keeps unknown costs and uncovered days distinct from known zeros, even with net-zero sales',async()=>{
  await shop(prior,'甲',[sale('A',1,12)],{A:3});
  await shop(current,'甲',[sale('A',2,18),sale('A',-2,-18),sale('B',2,20)],{A:3},'partial');
  const result = compareProfits(await pair());
  expect(result.comparable).toBe(false);
  expect(result.total.delta).toBeNull();
  expect(result.pending.map(line=>line.sku)).toEqual(['B']);
  const a=result.products.find(p=>p.skc==='KA');
  expect(productActivity(a,result)).toBe('stopped');
  expect(a.current.recorded).toBe(false);
  expect(a.main).toBe('absent');
  expect(a.delta.decimal()).toBe('-8');
  expect(compareProfits(await pair(current+'-11')).reason).toContain('覆盖');
  expect(compareProfits(await pair(prior+'-11')).total.delta.decimal()).toBe('8');
  expect(compareProfits(await pair(prior)).reason).toContain('未导入');
  await expect(pair(current,{workspaceId:'other'})).rejects.toThrow('工作区');
});

it('only supplies unambiguous and visible catalog labels with their own variants',async()=>{
  await setActiveMemberContext({workspaceId,role:'guest',memberId:'self'});
  await db.products.bulkPut([
    {id:'one',workspaceId,platformSkc:'kA',name:'洗衣袋'}, {id:'private',workspaceId,platformSkc:'kb',name:'私密',visibility:'private',ownerId:'other'},
    {id:'dup',workspaceId,platformSkc:'KC'}, {id:'dup2',workspaceId,platformSkc:'kc'},
  ]);
  await db.platformSkus.bulkPut([
    {id:'first',workspaceId,productId:'one',platformSkc:'ka',platformSku:'A',attribute:'红色'},
    {id:'foreign',workspaceId:'else',productId:'one',platformSku:'B',attribute:'黑色'},
  ]);
  const map = await readSalesCatalogLinks(workspaceId,{withDetails:true});
  expect([...map]).toEqual([['KA',{id:'one',skc:'kA',name:'洗衣袋',variants:new Map([['A','红色']])}]]);
  expect(trackedProducts([],map)[0]).toMatchObject({productKey:'KA',skc:'kA',archiveOnly:true});
  expect(await readSalesCatalogLinks('else',{withDetails:true})).toEqual(new Map());
});

it('reads a product from its store-specific history, distinguishing gaps and empty ledgers', async()=>{
  await shop(prior,'甲',[sale('A',2,16),sale('B',3,21,'11','A')],{A:3,B:1});
  await shop(prior,'乙',[sale('A',1,10)],{A:1});
  await shop(current,'甲',[sale('C',1,16)],{C:1});
  ledgers.push(await createOrGetMonthlyLedger({workspaceId,period:'2025-08'}));
  const history = keys => readProductHistory({workspaceId,ledgers,skc:'ka',keys,end:current});
  const rows = await history(['甲']);
  expect(rows.map(row=>row.gap || row.qty.decimal())).toEqual(['空账本','未导入','5','未见记录']);
  expect(rows[2].profit.decimal()).toBe('23');
  expect((await history(null))[2].profit.decimal()).toBe('31');
  const data = compareProfits(await pair(current,{mode:'custom',custom:'2025-08'}));
  expect(data.comparable).toBe(false);
  expect(data.reason).toContain('暂无销售');
  expect(data.current.sales).toHaveLength(1);
  expect(compareProfits(await pair('2025-08',{autoDay:true})).current.value).toBe('2025-08-01');
});

it('compares only explicit common stores, verifies source totals and disallows a different or missing period', async()=>{
  await shop(prior,'甲',[sale('A',1,10)],{A:2});
  await shop(current,'甲',[sale('A',2,20)],{A:3});
  await shop(current,'乙',[sale('B',2,8)],{B:1});
  const both = await pair();
  expect(compareProfits(both).differing).toBe(true);
  expect(compareProfits(both).common).toEqual(['甲']);
  expect(compareProfits(both,['甲','乙']).comparable).toBe(false);
  expect(compareProfits(both,['乙']).comparable).toBe(false);
  expect(compareProfits(both,['甲']).total.delta.decimal()).toBe('3');
  expect(compareProfits(await pair(current,{mode:'custom',custom:current})).comparable).toBe(false);
  expect(compareProfits(await pair(current+'-01',{mode:'previous'})).prior.value).toBe('2025-10-31');
  expect(compareProfits(await pair(current,{autoDay:true})).current.value).toBe('2025-11-11');
  const altered = { ...both, prior:{ ...both.prior, sales:[] } };
  expect(()=>compareProfits(altered)).toThrow('合计');
});

it('keeps an unassigned legacy variant out of ambiguous parents and hides private variants',async()=>{
  await setActiveMemberContext({workspaceId,role:'guest',memberId:'self'});
  await db.products.add({id:'legacy',workspaceId,name:'收纳袋'});
  const parent = { workspaceId, productId:'legacy' };
  await db.platformSkus.bulkPut([
    {...parent,id:'1',platformSkc:'A',platformSku:'AS',attribute:'小'},
    {...parent,id:'2',platformSkc:'B',platformSku:'BM',attribute:'中'},
    {...parent,id:'3',platformSku:'unknown',attribute:'大'},
    {...parent,id:'4',platformSkc:'C',platformSku:'C',attribute:'不可见',visibility:'private',ownerId:'other'},
  ]);
  const catalog = await readSalesCatalogLinks(workspaceId,{withDetails:true});
  expect([...catalog.keys()].sort()).toEqual(['A','B']);
  expect([...catalog.get('A').variants]).toEqual([['AS','小']]);
  expect([...catalog.get('B').variants]).toEqual([['BM','中']]);
});
