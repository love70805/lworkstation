import 'fake-indexeddb/auto';
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { db, DEFAULT_WORKSPACE_ID, createOrGetMonthlyLedger, setActiveMemberContext, saveManualCostOverride,
  previewSalesImports, saveSalesImports, updateLedgerWarehouseRate } from './database';
import { createCurrentProfitReport, readMonthlyReportState, previewMonthlySupplement, adoptMonthlySupplement } from './repositories/profitReportRepository';
import { toggleAccountingMode } from './repositories/inventoryAccountingRepository';
import { readWorkspaceScopeSummary } from './repositories/ledgerOverviewRepository';
import { readSalesProfitAnalysis } from './repositories/salesProfitAnalysisRepository';
import { readLedgerPeriodSalesDetails } from './repositories/salesAnalyticsRepository';
import { withDetailProfit } from '../domain/salesProfitAnalysis';
import { shopProfitRate } from '../domain/shopProfitBreakdown';
import { procurementFileStore, procurementItem } from '../domain/storeProcurement';
import { createSalesSourceCoverage } from '../domain/selectionSalesLabels';
import { readProcurementWorkbook } from '../lib/storeProcurementImport';
import { prepareReportDownload } from '../lib/profitReportWorkbook';
import { validateReportBackup } from '../domain/profitReportBackup';
import { sha256 } from '../domain/profitReports';
import { buildSyncRecoveryPayload, replaySyncRecoveryPayload } from '../domain/syncRecovery';

const period = '2026-11', workspaceId = DEFAULT_WORKSPACE_ID;
const header = ['报账单号','业务单号','货号','SKC','平台SKU','属性集','商品数量','金额','实际结算日期','台账添加时间','收支类型','币种'];
const row = (business,qty,amount,changes={}) => Object.assign(['B001',business,'F','P','0001','红',qty,amount,'2026-11-03','2026-09-01','收入','CNY'],changes);
async function source(name, records) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([header,...records]),'记账');
  const bytes = XLSX.write(book,{type:'array',bookType:'xlsx'});
  return readProcurementWorkbook({name,arrayBuffer:async()=>bytes});
}
const item = (source, store, suppliers=['F']) => procurementItem(source,{store,period,suppliers});
const inputs = items => ({workspaceId,period,targetLedgerId:ledger.id,items});
const confirm = async input => {
  const preview = await previewSalesImports(input);
  return saveSalesImports({...input,preview,overwriteSignature:preview.targetSignature});
};
const ordinary = amount => ({itemId:'normal',fileName:'sales.xlsx',fileHash:'sales-'+amount,storeName:'甲',
  importMode:'replace_store_month',sourceCoverage:createSalesSourceCoverage({period,storeName:'甲',scope:'full_month'}),
  mapping:{platformSku:'SKU',platformSkc:'SKC',quantity:'数量',amount:'金额'},summary:{sourceRowCount:1,errorCount:0},
  rows:[{store:'甲',platformSku:'0001',platformSkc:'P',supplierNumber:'F',attribute:'红',quantity:2,quantityExact:'2',amount,amountExact:String(amount),sourceRow:2}]});
const report = (kind='pre_deduction') => createCurrentProfitReport({ledgerId:ledger.id,kind});
const manual = (store,unitCost) => saveManualCostOverride({ledgerId:ledger.id,store,platformSku:'0001',unitCost,reason:'示例核价'});
let ledger, first, second;
it('recognizes a single store in the filename without guessing from a date or overlapping shop numbers',()=>{
  const shops=['27','627','东北店'];
  for (const [name,expected] of [['27代采.xlsx','27'],['６２７平台代采（2）.xlsx','627'],['2026-11-02_SH27代采表.xlsx','27'],
    ['代采明细-东北店.xls','东北店'],['27、627代采.xlsx',''],['代采202611.xlsx',''],['2026年11月代采.xlsx',''],['清单.xlsx','']])
    expect(procurementFileStore(name,shops),name).toBe(expected);
  expect(procurementFileStore('627代采.xlsx',['27'])).toBe('627');
});
beforeEach(async()=>{
  await db.delete();await db.open();
  await setActiveMemberContext({workspaceId,memberId:'finance',role:'finance'});
  ledger=await createOrGetMonthlyLedger({workspaceId,period});
  first=await source('a.xlsx',[row('T01',3,30),row('T02',1,12),row('T03',5,99,{8:'2026-10-30'}),
    row('T04',1,8,{8:''}),row('T05',1,7,{10:'支出'}),row('T06',1,50,{2:'其他'})]);
  second=await source('b.xlsx',[row('Z01',2,30)]);
});
afterEach(async()=>{await db.delete();});

it('selects settled CNY income by month and supplier, preserves bill siblings and rejects invalid selected rows',async()=>{
  expect(first).toMatchObject({recordCount:6,unsettled:1,otherTypes:1});
  expect(item(first,'甲').rows.map(r=>[r.orderId,r.procurementBusinessId,r.platformSku,r.sourceAddedDate])).toEqual([
    ['B001','T01','0001','2026-11-03'],['B001','T02','0001','2026-11-03']]);
  expect(()=>item(first,'')).toThrow('店铺');
  const bad=await source('bad.xlsx',[row('bad',1,2,{11:'USD'})]);
  expect(()=>item(bad,'甲')).toThrow(/第 2 行.*人民币/);
});

it('keeps procurement sources independent of full sales replacements, retries and concurrent previews',async()=>{
  const data=inputs([item(first,'甲'),item(second,'乙')]);
  await confirm(data);
  expect((await confirm(data)).items.map(i=>i.status)).toEqual(['skipped_duplicate','skipped_duplicate']);
  await confirm({workspaceId,period,items:[ordinary(15)]});
  const corrected=inputs([item(await source('correct.xlsx',[row('T01',3,35)]),'甲')]);
  const stale=await previewSalesImports(corrected);
  await confirm({workspaceId,period,items:[ordinary(20)]});
  await expect(saveSalesImports({...corrected,preview:stale,overwriteSignature:stale.targetSignature})).rejects.toThrow('预览已过期');
  const saved=await confirm(corrected);
  expect(saved.items[0].replacedGroupCount).toBe(1);
  const state=await readMonthlyReportState(ledger.id);
  expect(state.procurement).toMatchObject({count:3,quantity:'6',revenue:'77'});
  expect(state.procurement.sources.map(source=>[source.fileName,source.store,source.skus]).sort()).toEqual([
    ['a.xlsx','甲',['0001']],['b.xlsx','乙',['0001']],['correct.xlsx','甲',['0001']]]);
  expect((await db.salesRows.toArray()).length).toBe(4);
  const events = (await db.auditEvents.toArray()).filter(event => event.action === 'imported');
  const recovered = replaySyncRecoveryPayload(buildSyncRecoveryPayload({workspaceId,events}));
  const amounts = rows => rows.map(r => [r.store, r.procurementBusinessId ?? '', r.amountExact]).sort();
  expect(amounts(recovered.tables.salesRows)).toEqual(amounts(await db.salesRows.toArray()));
  expect((await confirm({workspaceId,period,items:[ordinary(20)]})).items[0].status).toBe('skipped_duplicate');
  await setActiveMemberContext({workspaceId:'different-workspace',memberId:'other',role:'finance'});
  await expect(previewSalesImports(data)).rejects.toThrow('权限');
});

it('keeps one trend series per shop and reconciles main and procurement for a day and month', async () => {
  const date = '2026-11-03', sale = ordinary(20);
  sale.rows[0].sourceAddedDate = date;
  await confirm({workspaceId,period,items:[sale]});
  await confirm(inputs([item(first,'甲'),item(second,'乙')]));
  await manual('甲',2.999);
  const scope = {workspaceId,ledgerId:ledger.id};
  const analysis = await readSalesProfitAnalysis({...scope,daily:true});
  for (const selectedDate of [null,date]) {
    const detail = withDetailProfit(await readLedgerPeriodSalesDetails({...scope,date:selectedDate}),analysis,selectedDate);
    expect(detail.stores).toHaveLength(2);
    expect(detail.stores.find(s => s.store === '甲')).toMatchObject({
      revenueExact:'62',profitExact:'39.806',salesSources:{
        main:{quantityExact:'2',revenueExact:'20',profitExact:'12.602'},
        procurement:{quantityExact:'4',revenueExact:'42',profitExact:'27.204'},
      },
    });
    const childOnly = detail.stores.find(s => s.store === '乙');
    expect(Object.keys(childOnly.salesSources)).toEqual(['procurement']);
    expect(childOnly.salesSources.procurement).toMatchObject({revenueExact:'30',profitExact:null});
    expect(detail.totalsExact).toMatchObject({quantityExact:'8',revenueExact:'92',profitExact:null});
    for (const [saleSource,revenue,profit,rate] of [['main','20','12.602','63.01%'],['procurement','42','27.204','64.77%']]) {
      const sourceScope = {...scope,store:'甲',saleSource};
      const sourceAnalysis = await readSalesProfitAnalysis({...sourceScope,daily:Boolean(selectedDate),includeDispatch:false});
      const scoped = withDetailProfit(await readLedgerPeriodSalesDetails({...sourceScope,date:selectedDate}),sourceAnalysis,selectedDate);
      for (const aggregate of [scoped.totalsExact, scoped.stores[0], scoped.rows[0], scoped.stores[0].skuRows[0]]) {
        expect(aggregate).toMatchObject({revenueExact:revenue,profitExact:profit});
        expect(shopProfitRate(aggregate.profitExact,aggregate.revenueExact)).toBe(rate);
      }
      expect(scoped.hasDispatch).toBeFalsy();
    }
  }
});

it('prices each store once, groups bills by SKU in adjacent store sheets and freezes the source on recalculation',async()=>{
  await confirm({workspaceId,period,items:[ordinary(20)]});
  await confirm(inputs([item(first,'甲'),item(second,'乙')]));
  await expect(report()).rejects.toThrow(/缺少正式成本/);
  await manual('甲',2.999);await manual('乙',4);
  const original=await report();
  expect(original.totalsExact).toMatchObject({quantityExact:'8',revenueExact:'92',purchaseCostExact:'25.994',warehouseCostExact:'5.6',profitExact:'60.406',dispatchQuantityExact:null});
  const book=XLSX.read(original.bytes,{type:'array',bookFiles:true,cellStyles:true});
  expect(book.SheetNames).toEqual(['汇总表','甲','甲代采','乙代采']);
  const sheet=book.Sheets['甲代采'];
  const table=worksheet=>XLSX.utils.sheet_to_json(worksheet,{header:1});
  expect(table(sheet)[0]).toEqual(table(book.Sheets['甲'])[0]);
  expect(table(sheet)[0]).toHaveLength(10);
  expect([sheet.B2.v,sheet.D2.v,sheet.E2.v,sheet.G2.v,sheet.J2.v,sheet.J3.v]).toEqual(['0001',4,42,2.999,27.204,27.204]);
  expect(sheet.H2.f).toBe('D2*G2');
  expect(book.Sheets['甲'].D2.v).toBe(2);
  for (let i=1; i<=book.SheetNames.length; i++)
    expect(new TextDecoder().decode(book.files['xl/worksheets/sheet'+i+'.xml'].content)).toContain('topLeftCell="A2"');
  const breakdown=XLSX.utils.sheet_to_json(book.Sheets['汇总表'],{header:1}).map(r=>r.slice(11,14));
  expect(breakdown.slice(2,5)).toEqual([['甲',2,12.602],['甲代采',4,27.204],['甲 店合计',6,39.806]]);
  expect(book.Sheets['汇总表'].N5.f).toBe("'甲'!J3+'甲代采'!J3");
  expect(breakdown).toContainEqual(['乙代采',2,20.6]);
  expect(table(book.Sheets['汇总表']).flat().join(' ')).not.toContain('利润率');
  expect((await readWorkspaceScopeSummary(workspaceId,ledger.id,'甲')).profit).toBe(39.806);
  const deduction={workspaceId,period,ledgerId:ledger.id,kind:'deduction',mode:'manual',rows:['甲','乙'].map((store,i)=>({store,sourceRow:i+1,kind:'deduction',manual:true,signedAmountExact:'1'}))};
  await adoptMonthlySupplement(deduction,await previewMonthlySupplement(deduction));
  const formal=await report('financial');
  expect(formal.totalsExact.profitExact).toBe('58.406');
  if (process.env.REPORT_QA_DIR) writeFileSync(process.env.REPORT_QA_DIR + '/synthetic-procurement.xlsx',formal.bytes);
  const storedFormal=await db.profitReports.get(formal.id);
  const restored=XLSX.read(await prepareReportDownload(storedFormal,{deductionRows:deduction.rows}),{type:'array'});
  expect(restored.SheetNames).toEqual(['汇总表','甲','甲代采','乙','乙代采','扣款']);
  for (const name of ['甲','甲代采','乙','乙代采'])
    expect(table(restored.Sheets[name]).find(row=>row[0]==='扣款')[9]).toBe(name.endsWith('代采') ? 0 : 1);
  const tables={};for(const name of ['ledgers','monthlySupplementBatches','monthlySupplementRows','profitReports','profitReportLines'])tables[name]=await db[name].toArray();
  await validateReportBackup(tables);
  await db.erpCostBatches.add({id:'example',workspaceId,ledgerId:ledger.id,status:'published'});
  await db.erpCostRows.add({workspaceId,ledgerId:ledger.id,batchId:'example',platformSku:'0001',platformSkc:'P',warehouseSku:'WH',unitCost:8,evidenceComplete:true,
    purchaseRecords:[{recordId:'price',warehouseSku:'WH',purchaseDate:'2026-12-01',quantity:10,unitPrice:1.8799}]});
  await toggleAccountingMode(workspaceId);
  await updateLedgerWarehouseRate(ledger.id,'0.8');
  expect((await report()).totalsExact).toMatchObject({purchaseCostExact:'15.0392',warehouseCostExact:'6.4',profitExact:'70.5608'});
  const stored = await prepareReportDownload(await db.profitReports.get(original.id),{useStoredFile:true});
  expect(await sha256(stored)).toBe(await sha256(original.bytes));
});
