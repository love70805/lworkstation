import 'fake-indexeddb/auto';
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { db, DEFAULT_WORKSPACE_ID, createOrGetMonthlyLedger, setActiveMemberContext, saveManualCostOverride,
  previewSalesImports, saveSalesImports, updateLedgerWarehouseRate } from './database';
import { createCurrentProfitReport, readMonthlyReportState, previewMonthlySupplement, adoptMonthlySupplement } from './repositories/profitReportRepository';
import { toggleAccountingMode } from './repositories/inventoryAccountingRepository';
import { readWorkspaceScopeSummary } from './repositories/ledgerOverviewRepository';
import { procurementItem } from '../domain/storeProcurement';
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
  expect((await db.salesRows.toArray()).length).toBe(4);
  const events = (await db.auditEvents.toArray()).filter(event => event.action === 'imported');
  const recovered = replaySyncRecoveryPayload(buildSyncRecoveryPayload({workspaceId,events}));
  const amounts = rows => rows.map(r => [r.store, r.procurementBusinessId ?? '', r.amountExact]).sort();
  expect(amounts(recovered.tables.salesRows)).toEqual(amounts(await db.salesRows.toArray()));
  expect((await confirm({workspaceId,period,items:[ordinary(20)]})).items[0].status).toBe('skipped_duplicate');
  await setActiveMemberContext({workspaceId:'different-workspace',memberId:'other',role:'finance'});
  await expect(previewSalesImports(data)).rejects.toThrow('权限');
});

it('prices each store independently, adds it once, exports each bill line, and freezes the original on recalculation',async()=>{
  await confirm({workspaceId,period,items:[ordinary(20)]});
  await confirm(inputs([item(first,'甲'),item(second,'乙')]));
  await expect(report()).rejects.toThrow(/缺少正式成本/);
  await manual('甲',2.999);await manual('乙',4);
  const original=await report();
  expect(original.totalsExact).toMatchObject({quantityExact:'8',revenueExact:'92',purchaseCostExact:'25.94',warehouseCostExact:'5.6',profitExact:'60.46',dispatchQuantityExact:null});
  const book=XLSX.read(original.bytes,{type:'array',bookFiles:true,cellStyles:true});
  expect(book.SheetNames).toEqual(['汇总表','甲','乙','甲代采','乙代采']);
  const sheet=book.Sheets['甲代采'];
  expect([sheet.B2.v,sheet.B3.v,sheet.E2.v,sheet.J2.v,sheet.M4.v]).toEqual(['T01','T02','0001',2.99,27.24]);
  expect(sheet.K2.f).toBe('H2*J2');
  expect(sheet.M2.f).toBe('I2-K2-L2');
  expect(book.Sheets['甲'].D2.v).toBe(2);
  const xml=new TextDecoder().decode(book.files['xl/worksheets/sheet4.xml'].content);
  expect(xml).toContain('topLeftCell="A2"');
  expect(sheet.A2.s).not.toEqual(sheet.A3.s);
  const breakdown=XLSX.utils.sheet_to_json(book.Sheets['汇总表'],{header:1}).map(r=>r.slice(11,14));
  expect(breakdown).toContainEqual(['甲代采',4,27.24]);
  expect(breakdown).toContainEqual(['乙代采',2,20.6]);
  expect((await readWorkspaceScopeSummary(workspaceId,ledger.id,'甲')).profit).toBe(39.86);
  const deduction={workspaceId,period,ledgerId:ledger.id,kind:'deduction',mode:'manual',rows:['甲','乙'].map((store,i)=>({store,sourceRow:i+1,kind:'deduction',manual:true,signedAmountExact:'1'}))};
  await adoptMonthlySupplement(deduction,await previewMonthlySupplement(deduction));
  const formal=await report('financial');
  expect(formal.totalsExact.profitExact).toBe('58.46');
  if (process.env.REPORT_QA_DIR) writeFileSync(process.env.REPORT_QA_DIR + '/synthetic-procurement.xlsx',formal.bytes);
  expect(XLSX.read(formal.bytes,{type:'array'}).SheetNames.at(-1)).toBe('扣款');
  const tables={};for(const name of ['ledgers','monthlySupplementBatches','monthlySupplementRows','profitReports','profitReportLines'])tables[name]=await db[name].toArray();
  await validateReportBackup(tables);
  await db.erpCostBatches.add({id:'example',workspaceId,ledgerId:ledger.id,status:'published'});
  await db.erpCostRows.add({workspaceId,ledgerId:ledger.id,batchId:'example',platformSku:'0001',platformSkc:'P',warehouseSku:'WH',unitCost:8,evidenceComplete:true,
    purchaseRecords:[{recordId:'price',warehouseSku:'WH',purchaseDate:'2026-12-01',quantity:10,unitPrice:1.8799}]});
  await toggleAccountingMode(workspaceId);
  await updateLedgerWarehouseRate(ledger.id,'0.8');
  expect((await report()).totalsExact).toMatchObject({purchaseCostExact:'14.96',warehouseCostExact:'6.4',profitExact:'70.64'});
  const stored = await prepareReportDownload(await db.profitReports.get(original.id),{useStoredFile:true});
  expect(await sha256(stored)).toBe(await sha256(original.bytes));
});
