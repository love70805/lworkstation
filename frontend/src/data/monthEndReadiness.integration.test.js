import 'fake-indexeddb/auto';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { db, setActiveMemberContext, saveManualCostOverride, getWorkspaceOperationalSummary } from './database';
import { readDeductionTasks } from './repositories/ledgerTasks';
import { withCurrentLedgerResults } from './repositories/ledgerOverviewRepository';
import { adoptMonthlySupplement, previewMonthlySupplement, readMonthlyReportState, createCurrentProfitReport } from './repositories/profitReportRepository';
import { toggleAccountingMode } from './repositories/inventoryAccountingRepository';
import { monthlyExportPreview } from '../domain/monthlyProfitSummary';
import { reportReadiness } from '../domain/ledgerWorkflow';

const scope = { ledgerId:'L', workspaceId:'W', period:'2026-11' };
const manual = (store, amount) => ({ kind:'deduction', manual:true, store, signedAmountExact:amount, sourceRow:1 });
const input = (rows, previous) => ({ ...scope, kind:'deduction', mode:'manual', rows, appendMissingToId:previous });
const adopt = async source => adoptMonthlySupplement(source, await previewMonthlySupplement(source));
const dashboard = async () => {
  const summary = await getWorkspaceOperationalSummary({includeRecordCount:false});
  return readDeductionTasks('W', summary.readyMonths);
};
const overview = async () => (await withCurrentLedgerResults([{id:'L'}]))[0].currentResult;
const data = () => readMonthlyReportState('L', {includeReports:false});
async function expectation() {
  const state = await data();
  const kind = reportReadiness({...state,missingCount:0}).financialReady ? 'financial' : 'pre_deduction';
  return monthlyExportPreview(state, { ...scope, mode:state.ledger.accountingMode, missingCount:0, warehouseRate:0.7,
    productProfitExact:'24.6', profitFraction:['123','5'] }, kind);
}

beforeEach(async () => {
  await db.delete(); await db.open();
  await setActiveMemberContext({workspaceId:'W', memberId:'reviewer', role:'finance'});
  await db.ledgers.put({id:'L',workspaceId:'W',period:scope.period,status:'cost_pending',warehouseRate:0.7});
  await db.salesRows.bulkAdd(['甲','乙'].map(store => ({ ...scope, store, platformSkc:'P'+store, platformSku:'A'+store, quantity:1, amount:15, penalty:0 })));
  for (const store of ['甲','乙']) await saveManualCostOverride({ledgerId:'L',store,platformSku:'A'+store,unitCost:2,reason:'核实成本'});
});
afterEach(async () => { db.close(); await db.delete(); });

it('keeps the home task, ledger and exported amount aligned through a partial deduction and confirmed zero',async () => {
  expect(await dashboard()).toMatchObject([{ledgerId:'L',kind:'deduction',missingStores:['甲','乙']}]);
  expect(await overview()).toMatchObject({deductionStatus:'missing',needsAttention:true});
  const previous = await adopt(input([manual('甲','1.235')]));
  expect(await dashboard()).toMatchObject([{missingStores:['乙']}]);
  expect(await overview()).toMatchObject({deductionStatus:'partial',profitExact:'23.365',needsAttention:true});
  const expectedSummary = await expectation();
  expect(expectedSummary).toMatchObject({kind:'pre_deduction',amount:'24.6',excludedDeduction:'1.235'});
  const original = await createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction',expectedSummary});
  expect(original.totalsExact.profitExact).toEqual('24.6');
  const completed = await adopt(input([manual('乙','0')],previous.id));
  expect(completed).toMatchObject({rowCount:2,signedAmountExact:'1.235',coveredStores:['甲','乙']});
  expect(await dashboard()).toEqual([]);
  expect(await overview()).toMatchObject({deductionStatus:'complete',profitExact:'23.365',needsAttention:false});
  await expect(createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction',expectedSummary})).rejects.toThrow('已变化');
  const latest = await expectation();
  expect(latest).toMatchObject({kind:'financial',amount:'23.365',excludedDeduction:null});
  const report = await createCurrentProfitReport({ledgerId:'L',kind:'financial',expectedSummary:latest});
  expect(report.totalsExact.profitExact).toEqual(latest.amount);
  expect((await db.profitReports.get(original.id)).fileSha256).toBe(original.fileSha256);
  await toggleAccountingMode('W');
  expect(await dashboard()).toEqual([]);
  expect((await expectation()).amount).toBe('23.365');
});

it('preserves all imported deductions, accepts refunds and refuses stale, repeated or damaged retained rows',async () => {
  const source = { fileName:'fixture.xlsx', fileHash:'abc', sheetName:'表' };
  const original = await adopt({ ...input([{kind:'deduction',store:'甲',signedAmountExact:'9.005',sourceRow:7,
    sourceSheet:'表',fileHash:'abc',businessId:'ORDER'}]), mode:'files', sources:[source] });
  const patch = input([manual('乙','-1.125')], original.id);
  for (const rows of [[manual('甲','0')],[manual('乙','3'),manual('乙','4')]]) {
    await expect(previewMonthlySupplement(input(rows, original.id))).rejects.toThrow('尚未登记');
  }
  const preview = await previewMonthlySupplement(patch);
  expect(preview.candidate).toMatchObject({signedAmountExact:'7.88',sources:[source]});
  expect(preview.candidate.rows[0]).toMatchObject({businessId:'ORDER',fileHash:'abc',sourceRow:7});
  await db.monthlySupplementRows.where('batchId').equals(original.id).modify({signedAmountExact:'9.006'});
  await expect(adoptMonthlySupplement(patch,preview)).rejects.toThrow('来源明细不符');
  const updated = await adopt(input([manual('甲','8')]));
  await expect(adoptMonthlySupplement(patch,preview)).rejects.toThrow('已变化');
  expect((await data()).deduction.id).toBe(updated.id);
});

it('rejects edits of cost, stores or mode after the amount was displayed, without archiving any report',async () => {
  const expectedSummary = await expectation();
  const save = changes => createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction',expectedSummary:{...expectedSummary,...changes}});
  await expect(save({stores:['甲']})).rejects.toThrow('店铺或利润已变化');
  await expect(save({mode:'historical_lowest'})).rejects.toThrow('范围或来源已变化');
  await saveManualCostOverride({ledgerId:'L',store:'甲',platformSku:'A甲',unitCost:3,reason:'核实成本'});
  await expect(save()).rejects.toThrow('店铺或利润已变化');
  expect(await db.profitReports.count()).toBe(0);
});

it('recognizes an older manual batch marker only where there is no file evidence',async()=>{
  const prior = await adopt(input([manual('甲','7.5')]));
  const rows = db.monthlySupplementRows.where('batchId').equals(prior.id);
  await rows.modify(row=>{delete row.manual;row.fileHash='orphaned-file';});
  const patch=input([manual('乙','0')],prior.id);
  await expect(previewMonthlySupplement(patch)).rejects.toThrow('源行缺少可追溯位置');
  await rows.modify(row=>{delete row.fileHash;});
  const next=await adopt(patch);
  expect(next).toMatchObject({signedAmountExact:'7.5',rowCount:2,replacesBatchId:prior.id});
  expect((await rows.first()).manual).toBeUndefined();
  expect(await dashboard()).toEqual([]);
});

it.each(['locked','finalized'])('includes a legacy %s month but never changes the stored status',async status=>{
  await db.ledgers.update('L',{status});
  expect(await dashboard()).toMatchObject([{ledgerId:'L',kind:'deduction',missingStores:['甲','乙']}]);
  expect((await db.ledgers.get('L')).status).toBe(status);
});

it('checks workspace, month and changed sales scopes and never counts a dispatch-only store',async () => {
  await adopt({ ...scope, kind:'dispatch', mode:'manual', rows:[], adoptedQuantityExact:'10' });
  const prev=await adopt(input([manual('甲','0'),manual('乙','-1')]));
  expect(await dashboard()).toEqual([]);
  expect((await expectation()).amount).toBe('32.6');
  await db.salesRows.where('ledgerId').equals('L').filter(r=>r.store==='乙').modify({store:'丙'});
  const ready=[{id:'L',period:scope.period}];
  expect(await readDeductionTasks('W',ready)).toMatchObject([{missingStores:['丙']}]);
  await expect(readDeductionTasks('other',ready)).rejects.toThrow('工作区');
  await expect(readDeductionTasks('W',[{id:'L',period:'2026-01'}])).rejects.toThrow('月份');
  await expect(previewMonthlySupplement(input([manual('丙','0')],prev.id))).rejects.toThrow('不在账本');
});
