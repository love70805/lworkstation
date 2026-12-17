import "fake-indexeddb/auto";
import { createCurrentProfitReport, readProfitReportFreshness, setReportHistoryDeleted } from './repositories/profitReportRepository';
import { updateLedgerWarehouseRate } from './repositories/profitRepository';
import { readWorkspaceScopeSummary } from './repositories/ledgerOverviewRepository';
import { readTrendDeductions } from './repositories/trendDeductions';
import { salesStoreKey } from '../domain/salesChartModel';
import { reconciliationRow } from '../components/SalesReconciliation';

import Dexie from "dexie";
import { beforeEach,afterEach,expect,it,vi } from "vitest";
import { db, CLIENT_DATABASE_NAME, CLIENT_DATABASE_V11_STORES } from "./db/clientDatabase";
import { setActiveMemberContext } from "./repositories/selectionRepository";
import { previewMonthlySupplement,adoptMonthlySupplement,previewProfitReport,saveProfitReport,readSavedProfitReport,readMonthlyReportState,readProfitReportDownload } from "./repositories/profitReportRepository";
import { monthlyProfitSummary } from '../domain/monthlyProfitSummary';
import { canonicalReportSourceState } from '../domain/reportSourceState';
import { saveManualCostOverride,reopenLedgerForCostCorrection,deleteMonthlyLedger,finalizeMonthlyLedger,getLedgerSnapshot } from "./repositories/profitRepository";
import { createWorkspaceBackupPayload,restoreWorkspaceBackupPayload,createWorkspaceCloudSeedPayload } from "./repositories/workspaceRepository";
import { validateReportBackup } from "../domain/profitReportBackup";
import { createWorkspaceBackupManifest } from '../domain/workspaceBackup';
import { claimPendingSyncEnvelope } from "./syncOutbox";
import { REPORT_FORMULA_VERSION, REPORT_TABLES, REPORT_TEMPLATE_VERSION, canonicalJson, sha256 } from "../domain/profitReports";
import { withCurrentLedgerResults } from './repositories/ledgerOverviewRepository';
import {inspectSupplementSource,SUPPLEMENT_PARSER_VERSION} from '../domain/monthlySupplements';
import * as XLSX from 'xlsx';
import {readSupplementWorkbook} from '../lib/monthlySupplementImport';
import {prepareReportDownload,base64ToBytes,buildProfitReportWorkbook,bytesToBase64} from '../lib/profitReportWorkbook';
import {toggleAccountingMode} from './repositories/inventoryAccountingRepository';
import {profitReportFileName} from '../domain/profitReportPresentation';
import {readSalesProfitAnalysis} from './repositories/salesProfitAnalysisRepository';
import {readLedgerPeriodSalesDetails} from './repositories/salesAnalyticsRepository';
import {withDetailProfit} from '../domain/salesProfitAnalysis';
const scope={workspaceId:"W",ledgerId:"L",period:"2026-08"};
async function adopt(kind,patch={}){const input={...scope,kind,mode:"manual",...(kind==='dispatch'?{adoptedQuantityExact:'100',rows:[]}:{rows:[{kind,manual:true,store:'甲',signedAmountExact:'0.0009',sourceRow:1},{kind,manual:true,store:'乙',signedAmountExact:'-0.0001',sourceRow:1}]}),...patch};const preview=await previewMonthlySupplement(input);return adoptMonthlySupplement(input,preview);}
async function report(kind='pre_deduction',baseReportId){const input={ledgerId:'L',kind,baseReportId};const preview=await previewProfitReport(input);const result=await saveProfitReport(input,{expectedFingerprint:preview.fingerprint});return result;}
beforeEach(async()=>{
 await db.delete();await db.open();await setActiveMemberContext({workspaceId:'W',memberId:'finance',role:'finance'});
 await db.ledgers.put({id:'L',workspaceId:'W',period:'2026-08',status:'cost_pending',warehouseRate:0.7});
 await db.salesRows.bulkAdd([{...scope,store:'甲',platformSkc:'SKC',platformSku:'SKU1',supplierNumber:'S',attribute:'红',quantity:0.5,quantityExact:'0.5',amount:0.009,amountExact:'0.009',penalty:0},{...scope,store:'乙',platformSkc:'SKC2',platformSku:'SKU2',supplierNumber:'S',attribute:'蓝',quantity:0.5,quantityExact:'0.5',amount:0.009,amountExact:'0.009',penalty:0}]);
 await saveManualCostOverride({ledgerId:'L',store:'甲',platformSku:'SKU1',unitCost:0,reason:'真实零成本'});
 await saveManualCostOverride({ledgerId:'L',store:'乙',platformSku:'SKU2',unitCost:0.0000001,reason:'微小成本'});
});
afterEach(async()=>{vi.restoreAllMocks();await db.delete();});
it('imports a deduction workbook with a total in the order-number column and exports exactly the detail amount',async()=>{
 const ledgerId='FOOTER',target={...scope,ledgerId};
 await db.ledgers.add({id:ledgerId,workspaceId:'W',period:scope.period,warehouseRate:0,status:'draft'});
 await db.salesRows.add({...target,store:'甲',platformSkc:'S',platformSku:'P',quantity:1,amount:100});
 await saveManualCostOverride({ledgerId,store:'甲',platformSku:'P',unitCost:0,reason:'核实零成本'});
 const workbook=XLSX.utils.book_new();
 XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([
  ['序号','补扣款单号','供方货号','扣款金额'],[1,'D1','A',15.5],
  ['','合计','',15.5],['小计 1 笔','','',15.5],['合计：本月扣款','','',15.5],['','合计：本页','',15.5],
 ]),'甲');
 const bytes=XLSX.write(workbook,{type:'array',bookType:'xlsx'});
 const [source]=await readSupplementWorkbook({name:'扣款.xlsx',arrayBuffer:async()=>bytes},'deduction');
 const parsed=inspectSupplementSource(source,{kind:'deduction',includeAll:true,stores:['甲']});
 const dispatch={...target,kind:'dispatch',mode:'manual',adoptedQuantityExact:'0',rows:[]};
 await adoptMonthlySupplement(dispatch,await previewMonthlySupplement(dispatch));
 const input={...target,kind:'deduction',mode:'files',sources:[parsed.source],rows:parsed.rows};
 const batch=await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
 const saved=await createCurrentProfitReport({ledgerId,kind:'financial'});
 const download=await readProfitReportDownload(saved.id);
 expect({rows:batch.rowCount,deducted:batch.signedAmountExact,exported:saved.totalsExact.deductionExact,
  profit:saved.totalsExact.profitExact,frozenRows:download.deductionRows.length}).toEqual({
  rows:1,deducted:'15.5',exported:'15.5',profit:'84.5',frozenRows:1});
 const exported=XLSX.read(base64ToBytes(download.report.fileBase64),{type:'array'});
 const detail=XLSX.utils.sheet_to_json(exported.Sheets['扣款'],{header:1});
 expect(detail.filter(row=>row[0]==='D1').map(row=>row[3])).toEqual([15.5]);
});
it('reads 5000 sales once across supplement preview and adoption and rechecks equal-count workspace edits',async()=>{
 const storage=new Map();
 vi.stubGlobal('localStorage',{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,String(value))});
 await db.salesRows.bulkAdd(Array.from({length:4998},()=>({...scope,store:'甲',platformSku:'SKU1'})));
 const input={...scope,kind:'deduction',mode:'manual',rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact:'15.5'}]};
 let sales=0,approvals=0;
 const onSale=row=>{sales++;return row;},onApproval=row=>{approvals++;return row;};
 db.salesRows.hook('reading',onSale);
 db.costApprovals.hook('reading',onApproval);
 try {
  const preview=await previewMonthlySupplement(input);
  const previewReads={sales,approvals};
  await adoptMonthlySupplement(input,preview);
  expect({previewReads,totalReads:{sales,approvals}}).toEqual({previewReads:{sales:5000,approvals:0},totalReads:{sales:5000,approvals:0}});
  const state=await readMonthlyReportState('L',{includeReports:false});
  state.stores.push('外店');
  await expect(previewMonthlySupplement({...input,rows:[{...input.rows[0],store:'外店'}]})).rejects.toThrow('不在账本');
  const key=await db.salesRows.where('store').equals('乙').primaryKeys();
  await db.salesRows.update(key[0],{workspaceId:'FOREIGN'});
  await expect(adoptMonthlySupplement(input,preview)).rejects.toThrow('跨工作区');
 } finally {
  db.salesRows.hook('reading').unsubscribe(onSale);
  db.costApprovals.hook('reading').unsubscribe(onApproval);
  vi.unstubAllGlobals();
 }
});
it('commits a single winning supplement when two different adopted candidates share a preview version',async()=>{
 const inputs=['1','2'].map(signedAmountExact=>({...scope,kind:'deduction',mode:'manual',
  rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact}]}));
 const previews=await Promise.all(inputs.map(previewMonthlySupplement));
 const results=await Promise.allSettled(inputs.map((input,index)=>adoptMonthlySupplement(input,previews[index])));
 expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
 expect(results.find(result=>result.status==='rejected').reason.message).toContain('已有新的采用版本');
 expect(await db.monthlySupplementBatches.count()).toBe(1);
 expect(await db.monthlySupplementRows.count()).toBe(1);
});
it('isolates two settlement months for the same shop and SKU across overview, exports, edits and archived originals',async()=>{
  const specs = [
    {id:'T10',period:'2026-10',rate:0.5,unit:5,main:[2,40],procurement:[1,15],dispatch:'2',deduction:'2'},
    {id:'T11',period:'2026-11',rate:1.2,unit:8,main:[3,75],procurement:[2,44],dispatch:'4',deduction:'3'},
  ];
  for(const spec of specs) {
    const ledgerId=spec.id, common={workspaceId:'W', ledgerId, period:spec.period};
    await db.ledgers.add({id:ledgerId,workspaceId:'W',period:spec.period,status:'draft',warehouseRate:spec.rate});
    for(const [numbers,kind] of [[spec.main,{}],[spec.procurement,{sourceKind:'store_procurement'}]]) {
      const [quantity,amount]=numbers;
      await db.salesRows.add({...common,...kind,store:'甲',platformSkc:'SC',platformSku:'P',supplierNumber:'S',quantity,amount});
    }
    await saveManualCostOverride({ledgerId,store:'甲',platformSku:'P',unitCost:spec.unit,reason:'当月核价'});
    for(const input of [{...common,kind:'dispatch',mode:'manual',adoptedQuantityExact:spec.dispatch,rows:[]},
      {...common,kind:'deduction',mode:'manual',rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact:spec.deduction,sourceRow:1}]}]) {
      await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
    }
  }
  const exportMonth=ledgerId=>createCurrentProfitReport({ledgerId,kind:'financial'});
  const overview=async()=> (await withCurrentLedgerResults(await db.ledgers.bulkGet(['T10','T11']))).map(item=>item.currentResult.profitExact);
  const october=await exportMonth('T10'),november=await exportMonth('T11');
  expect(october.totalsExact).toMatchObject({revenueExact:'55',quantityExact:'3',purchaseCostExact:'15',warehouseCostExact:'1.5',profitExact:'37.5'});
  expect(november.totalsExact).toMatchObject({revenueExact:'119',quantityExact:'5',purchaseCostExact:'40',warehouseCostExact:'6',profitExact:'74.8'});
  expect(await overview()).toEqual(['37.5','74.8']);
  await saveManualCostOverride({ledgerId:'T11',store:'甲',platformSku:'P',unitCost:9,reason:'本月更正'});
  await updateLedgerWarehouseRate('T11',1);
  expect(await overview()).toEqual(['37.5','70']);
  expect((await exportMonth('T11')).totalsExact.profitExact).toBe('70');
  for(const archived of [october,november]) {
    const original=(await readProfitReportDownload(archived.id)).report;
    expect(original.fileBase64).toBe(archived.fileBase64);
    expect(original.totalsExact).toEqual(archived.totalsExact);
  }
});

it('restores hidden report history after a backup without changing originals, references, or later revision numbers',async()=>{
  const first=await report(),latest=await report();
  const change=(id,deleted)=>setReportHistoryDeleted({ledgerId:'L',workspaceId:'W',mode:'weighted',reportId:id,deleted});
  await Promise.all([change(latest.id,true),change(latest.id,true)]);
  await change(first.id,true);
  expect(new Set((await readMonthlyReportState('L')).deletedReportIds)).toEqual(new Set([first.id,latest.id]));
  expect(await db.auditEvents.filter(event=>event.action==='report_history_deleted').count()).toBe(2);
  const backup=await createWorkspaceBackupPayload();
  await restoreWorkspaceBackupPayload(backup);
  expect((await readMonthlyReportState('L')).deletedReportIds).toHaveLength(2);
  const next=await report();
  expect(next).toMatchObject({revision:3,supersedesReportId:latest.id});
  await change(first.id,false);
  expect((await readMonthlyReportState('L')).deletedReportIds).toEqual([latest.id]);
  expect((await readProfitReportDownload(first.id)).report.fileBase64).toBe(first.fileBase64);
  expect((await readProfitReportDownload(latest.id)).report.payloadHash).toBe(latest.payloadHash);
  await expect(setReportHistoryDeleted({ledgerId:'L',workspaceId:'other',mode:'weighted',reportId:next.id,deleted:true})).rejects.toThrow();
  await db.ledgers.put({id:'other',workspaceId:'W',period:'2026-09',status:'draft'});
  await expect(setReportHistoryDeleted({ledgerId:'other',workspaceId:'W',mode:'weighted',reportId:next.id,deleted:true})).rejects.toThrow();
  await expect(setReportHistoryDeleted({ledgerId:'L',workspaceId:'W',mode:'historical_lowest',reportId:next.id,deleted:true})).rejects.toThrow();
  await setActiveMemberContext({workspaceId:'W',memberId:'viewer',role:'operations'});
  expect((await readMonthlyReportState('L')).canManageHistory).toBe(false);
  await expect(change(latest.id,false)).rejects.toThrow(/权限/);
});
it('reconciles adopted deductions with the financial report and handles refunds, missing and partial coverage',async()=>{
 const month={monthlySegments:[{store:'甲'},{store:'乙'},{store:'未分配',dispatchOnly:true}],hasDispatch:true,
   monthTotalsExact:{profitExact:'69.31799995',dispatchAmountExact:'70'}};
 const read=async()=> (await readTrendDeductions('W',['L'])).get('L');
 expect(reconciliationRow(month,await read()).net).toBeNull();
 await adopt('dispatch'); await adopt('deduction');
 const applied=await read();
 const financial=await report('financial');
 const result=reconciliationRow(month,applied);
 expect(result.charge.decimal()).toBe(financial.totalsExact.deductionExact);
 expect(result.net.decimal()).toBe(financial.totalsExact.profitExact);
 const one={hasDispatch:false,monthTotalsExact:{profitExact:'2'},monthlySegments:[{store:'乙'}]};
 expect(reconciliationRow(one,applied).net.decimal()).toBe('2.0001');
 expect(reconciliationRow({...one,monthTotalsExact:{profitExact:null}},applied).status).toBe('待核成本');
 applied.covered.delete(salesStoreKey('甲'));
 expect(reconciliationRow(month,applied)).toMatchObject({partial:true,net:null});
 await expect(readTrendDeductions('other',['L'])).rejects.toThrow('工作区');
});
it('reads only adopted batches and preserves the old ordering of interleaved legacy and numbered rows', async () => {
  const batch = (id, kind, status = 'adopted') => ({ ...scope, id, kind, status, revision: 1, createdAt: '2026-08-05' });
  await db.monthlySupplementBatches.bulkAdd([
    { ...batch('ZZ', 'dispatch'), adoptedQuantityExact: '3' },
    { ...batch('AA', 'deduction'), signedAmountExact: '-2.75' },
    batch('OLD', 'deduction', 'superseded'),
  ]);
  const row = (id, batchId, detail = {}) => ({ ...scope, id, batchId, store:'甲', ...detail });
  await db.monthlySupplementRows.bulkAdd([
    row('ZZ:10','ZZ',{quantityExact:'2'}), row('ZZ:2','ZZ',{quantityExact:'1'}),
    row('AA:12','AA',{signedAmountExact:'0.25'}), row('AA:2','AA',{signedAmountExact:'-3'}),
    row('A-man','ZZ',{manual:true, workspaceId:undefined}), row('B-man','AA',{manual:true}),
    row('hidden','OLD'), row('orphan','absent'), row('foreign','ZZ',{ledgerId:'OTHER'}),
    row('different-workspace','AA',{workspaceId:'OTHER'}), row('different-month','AA',{period:'2026-09'}),
  ]);
  const read = () => readMonthlyReportState('L', {includeReports:false});
  const originalIds = ['A-man','AA:2','AA:12','B-man','ZZ:2','ZZ:10'];
  let state = await read();
  expect(state.adoptedRows.map(item=>item.id)).toEqual(originalIds);
  expect(state.adoptedRows.filter(item=>item.signedAmountExact).map(item=>item.signedAmountExact)).toEqual(['-3','0.25']);
  expect(state.deduction.signedAmountExact).toBe('-2.75');
  await expect(previewProfitReport({ledgerId:'L',kind:'financial'})).rejects.toThrow(/与本月账本不一致/);
  expect(state.dispatch.adoptedQuantityExact).toBe('3');
  await db.monthlySupplementBatches.update('AA', {status:'superseded'});
  expect((await read()).adoptedRows.map(item=>item.id)).toEqual(['A-man','ZZ:2','ZZ:10']);
  await db.monthlySupplementBatches.update('ZZ', {status:'superseded'});
  expect((await read()).adoptedRows).toEqual([]);
});
it('adopts a dispatch-only store in both modes and freezes its contribution without adding sales', async () => {
  const source = {fileName:'sample.xlsx', fileHash:'DISPATCH', sheetName:'采购明细', sourceFormat:'xlsx',
    cells:[['完成日期','登记人','店铺','订单号','SKC 数量（件）'], ['8/1','甲人','样例SH43','O1',4], ['8/2','甲人','甲','O2',2]]};
  const parsed = inspectSupplementSource(source, {kind:'dispatch', stores:['甲','乙'], ownerMarker:'甲人'});
  const batch = await adopt('dispatch', {mode:'files', rows:parsed.rows, sources:[parsed.source]});
  expect(batch).toMatchObject({adoptedQuantityExact:'6', coveredStores:['43','甲']});
  const sales = await db.salesRows.toArray();
  await adopt('deduction');
  for (const mode of ['weighted','historical_lowest']) {
    if (mode === 'historical_lowest') await toggleAccountingMode('W');
    const state = await readMonthlyReportState('L');
    expect(state.dispatch.id).toBe(batch.id);
    expect(state.stores.sort()).toEqual(['乙','甲'].sort());
    const analysis = await readSalesProfitAnalysis({...scope, daily:false});
    const detail = withDetailProfit(await readLedgerPeriodSalesDetails(scope), analysis);
    expect(detail.stores.find(row => row.store === '43')).toMatchObject({
      dispatchOnly:true, quantityExact:'0', revenueExact:'0', salesProfitExact:'0', dispatchQuantityExact:'4', profitExact:'2.8',
    });
    const saved = await createCurrentProfitReport({ledgerId:'L', kind:'financial'});
    expect(saved.totalsExact).toMatchObject({quantityExact:'1', revenueExact:'0.018', dispatchQuantityExact:'6', dispatchAmountExact:'4.2'});
    expect(saved.totalsExact.stores.map(row => row.store).sort()).toEqual(['甲','乙'].sort());
    const frozen = await readProfitReportDownload(saved.id);
    expect(frozen.dispatchRows.find(row => row.store === '43')).toMatchObject({originalStore:'样例SH43', sourceRow:2, quantityExact:'4'});
    const book = XLSX.read(await prepareReportDownload(frozen.report,{useStoredFile:true}), {type:'array'});
    const sheet = book.Sheets['代发表'];
    expect(XLSX.utils.sheet_to_json(sheet,{header:1}).find(row => row[0] === '43').slice(0,4)).toEqual(['43', '', 'O1', 4]);
    expect([sheet.G2.v, sheet.H2.v]).toEqual([6, 4.2]);
  }
  expect(await db.salesRows.toArray()).toEqual(sales);
});
it('archives every direct export with its own verified workbook, source lines and audit',async()=>{
 const input={ledgerId:'L',kind:'pre_deduction'},stages=[];
 const ledger=await db.ledgers.get('L');
 const first=await createCurrentProfitReport(input,{onProgress:stage=>stages.push(stage)});
 expect(await db.ledgers.get('L')).toEqual(ledger);
 const original=await prepareReportDownload(first);
 const firstLines=await db.profitReportLines.where('reportId').equals(first.id).toArray();
 await db.ledgers.update('L',{warehouseRate:1});
 const second=await createCurrentProfitReport(input);
 expect(first).toMatchObject({revision:1,warehouseRateExact:'0.7'});
 expect(second).toMatchObject({revision:2,warehouseRateExact:'1',supersedesReportId:first.id});
 expect(second.id).not.toBe(first.id);
 expect((await prepareReportDownload(second))).not.toEqual(original);
 expect(await prepareReportDownload((await readProfitReportDownload(first.id)).report)).toEqual(original);
 expect(firstLines).toHaveLength(2);
 expect(firstLines[0].sourceRows[0]).toMatchObject({quantityExact:'0.5',amountExact:'0.009'});
 expect(firstLines.every(row=>row.manualCostSource.id===row.costApprovalId)).toBe(true);
 expect(await db.profitReportLines.where('reportId').equals(first.id).toArray()).toEqual(firstLines);
 expect(stages).toContain('正在核对并保存报告…');
 expect(await db.profitReports.count()).toBe(2);
 expect(await db.auditEvents.filter(row=>row.action==='report_saved').count()).toBe(2);
 const backup=await createWorkspaceBackupPayload();
 await restoreWorkspaceBackupPayload(backup);
 expect(await prepareReportDownload((await readProfitReportDownload(first.id)).report,{useStoredFile:true})).toEqual(original);
});
it('exports and adopts supplements in both modes for sales with a persisted parent and no workspace field',async()=>{
 await db.salesRows.toCollection().modify({workspaceId:undefined});
 for (const mode of ['weighted','historical_lowest']) {
   if (mode==='historical_lowest') await toggleAccountingMode('W');
   await adopt('dispatch');
   await adopt('deduction');
   for (const kind of ['pre_deduction','financial']) {
     const saved=await createCurrentProfitReport({ledgerId:'L',kind});
     expect(saved).toMatchObject({accountingMode:mode,kind,revision:1});
     const frozen=await readProfitReportDownload(saved.id);
     expect(frozen.deductionRows).toHaveLength(kind==='financial'?2:0);
   }
 }
 expect((await db.salesRows.toArray()).every(row=>row.workspaceId===undefined)).toBe(true);
 const sale=await db.salesRows.toCollection().first();
 await db.salesRows.update(sale.id,{workspaceId:'OTHER'});
 await expect(createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'})).rejects.toThrow('跨工作区');
 await expect(adopt('dispatch')).rejects.toThrow('跨工作区');
 expect(await db.profitReports.count()).toBe(4);
});
it('rejects equal-count source edits during direct generation without a partial report',async()=>{
 const row=await db.salesRows.toCollection().first();let edit;
 const creation=createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'},{onProgress:stage=>{
   if(stage==='正在生成本次报告…')edit=db.salesRows.update(row.id,{amountExact:'123.0001',amount:123.0001});
 }});
 await expect(creation).rejects.toThrow('来源已变化');await edit;
 expect(await db.salesRows.count()).toBe(2);
 expect(await db.profitReports.count()).toBe(0);expect(await db.profitReportLines.count()).toBe(0);
});
it('rechecks the publication order in the saving transaction after a same-count indexed ERP edit',async()=>{
 const base={...scope,platformSku:'SKU1',canonicalPlatformSku:'SKU1',platformSkc:'SKC',warehouseSku:'WH',sourceOrder:1,evidenceComplete:true,evidenceRef:'warehouse:WH'};
 for (const [id,day] of [['EARLY','01'],['LATE','02']]) {
   const publishedAt='2026-08-'+day;
   await db.erpCostBatches.put({...scope,id,publishedAt,status:'published',sourceOrder:1});
   await db.erpCostRows.add({...base,batchId:id,sourceEnvelopeBatchId:id,publishedAt});
 }
 const early=await db.erpCostRows.where('batchId').equals('EARLY').first();
 let changed;
 const save=createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'},{onProgress:stage=>{
   if(stage==='正在生成本次报告…') changed=db.erpCostRows.update(early.id,{publishedAt:'2026-08-03'});
 }});
 await expect(save).rejects.toThrow('来源已变化');await changed;
 expect(await db.profitReports.count()).toBe(0);
});
it('rejects an in-place raw purchase edit even when its amount, SKU, publication and row count stay equal',async()=>{
 const publishedAt='2026-08-02',batchId='RAW';
 await db.erpCostBatches.put({...scope,id:batchId,publishedAt,status:'published',sourceOrder:1});
 const id=await db.erpCostRows.add({...scope,batchId,platformSku:'SKU1',publishedAt,evidenceComplete:true,evidenceRef:'WH',purchaseRecords:[{recordId:'unchanged',unitPrice:0,rawValue:{reference:'A'}}]});
 let edit;
 const save=createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'},{onProgress:stage=>{
   if(stage==='正在生成本次报告…')edit=db.erpCostRows.update(id,{'purchaseRecords.0.rawValue.reference':'B'});
 }});
 await expect(save).rejects.toThrow('来源已变化');await edit;
 expect(await db.profitReports.count()).toBe(0);
 expect(await db.profitReportLines.count()).toBe(0);
});
it('rolls back the direct export when its frozen source lines cannot be written',async()=>{
 vi.spyOn(db.profitReportLines,'bulkAdd').mockRejectedValue(new Error('快照写入失败'));
 await expect(createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'})).rejects.toThrow('快照写入失败');
 expect(await db.profitReports.count()).toBe(0);
 expect(await db.profitReportLines.count()).toBe(0);
 expect(await db.auditEvents.filter(row=>row.action==='report_saved').count()).toBe(0);
});
it.each(['permission','member','workspace','accounting','warehouse'])('rejects a %s change before the direct report write',async change=>{
 let edit;
 await expect(createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'},{onProgress:stage=>{
   if(stage!=='正在生成本次报告…')return;
   if(change==='permission')edit=setActiveMemberContext({workspaceId:'W',memberId:'viewer',role:'viewer'});
   if(change==='member')edit=setActiveMemberContext({workspaceId:'W',memberId:'second-finance',role:'finance'});
   if(change==='workspace')edit=setActiveMemberContext({workspaceId:'OTHER',memberId:'finance',role:'finance'});
   if(change==='accounting')edit=db.settings.put({key:'inventory-accounting:W',value:'historical_lowest'});
   if(change==='warehouse')edit=db.ledgers.update('L',{warehouseRate:0.8});
 }})).rejects.toThrow();
 await edit;expect(await db.profitReports.count()).toBe(0);expect(await db.profitReportLines.count()).toBe(0);
});
it('retains transaction consistency after hashing a source larger than the cooperative chunk budget',async()=>{
 const row=await db.salesRows.toCollection().first();
 await db.salesRows.update(row.id,{rawValue:'完整合成来源😀'.repeat(50000)});
 const saved=await createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'});
 expect((await prepareReportDownload(saved)).length).toBeGreaterThan(0);
});
it('keeps the filtered source sequence after IndexedDB string IDs cross index 9 and freezes the selected order',async()=>{
 const rows=Array.from({length:15},(_,i)=>({kind:'dispatch',sourceFormat:'xlsx',fileHash:'SOURCE-ORDER',sourceSheet:i<8?'原表二 ':'原表一',sourceRow:i<8?13+i:i-5,ownerMarker:'合成登记人',store:'甲',platformSkc:`SKC-${i}`,businessId:`ORDER-${i}`,quantityExact:String(i+1),order1688:'9000000000000000001'}));
 const batch=await adopt('dispatch',{mode:'files',rows});
 const stored=await db.monthlySupplementRows.where('batchId').equals(batch.id).toArray();
 expect(stored.map(row=>row.businessId)).not.toEqual(rows.map(row=>row.businessId));
 expect((await readMonthlyReportState('L')).adoptedRows.map(row=>row.businessId)).toEqual(rows.map(row=>row.businessId));
 const saved=await report(),frozen=await readProfitReportDownload(saved.id);
 expect(frozen.dispatchRows.map(row=>row.businessId)).toEqual(rows.map(row=>row.businessId));
 expect(frozen.dispatchRows.map(row=>row.adoptedRowOrdinal)).toEqual(rows.map((_,i)=>i));
 const before=structuredClone(saved),book=XLSX.read(await prepareReportDownload(saved,{dispatchRows:frozen.dispatchRows}),{type:'array'});
 expect(XLSX.utils.sheet_to_json(book.Sheets['代发表'],{header:1}).slice(1).map(row=>row[2])).toEqual(rows.map(row=>row.businessId));
 expect(book.Sheets['代发表'].G2.v).toBe(120);
 expect(await readSavedProfitReport(saved.id)).toEqual(before);
});
it('reads a compact deduplicated overview with accurate deduction readiness and unchanged profits',async()=>{
 const full=await getLedgerSnapshot('L');
 const imports=vi.spyOn(db.importBatches,'where'),history=vi.spyOn(db.profitLines,'where');
 const compact=await getLedgerSnapshot('L',{summaryOnly:true});
 expect(imports).not.toHaveBeenCalled();expect(history).not.toHaveBeenCalled();
 expect(compact.rows).toEqual(full.rows);expect(compact.costs).toEqual(full.costs);expect(compact.ledger).toEqual(full.ledger);
 const results=await withCurrentLedgerResults([full.ledger,full.ledger]);
 expect(results).toHaveLength(1);
 expect(results[0].currentResult).toMatchObject({deductionStatus:'missing',needsAttention:true,label:'未扣款利润'});
 await adopt('deduction',{rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact:'0',sourceRow:1}]});
 expect((await withCurrentLedgerResults([full.ledger]))[0].currentResult).toMatchObject({deductionStatus:'partial',needsAttention:true});
 await adopt('deduction');
 expect((await withCurrentLedgerResults([full.ledger]))[0].currentResult).toMatchObject({deductionStatus:'complete',needsAttention:false});
});
it('directly exports a self-contained monthly report and keeps the ledger editable',async()=>{
 await adopt('dispatch',{mode:'files',rows:[{kind:'dispatch',fileHash:'OWNER',sourceSheet:'代发',sourceRow:2,ownerMarker:'张三',quantityExact:'100'}]});await adopt('deduction');
 const saved=await report('financial'),state=await readMonthlyReportState('L');
 expect(saved).toMatchObject({kind:'financial',operationWorkflow:2,accountingMode:'weighted',baseReportId:null,registrantNames:['张三'],fileName:'张三2026年8月利润表.xlsx'});
 expect(state.ledger.status).toBe('ready');expect(await db.profitLines.count()).toBe(2);
 expect(saved.totalsExact.profitExact).toBe('69.31719995');
 expect((await withCurrentLedgerResults([state.ledger]))[0].currentResult).toMatchObject({state:'current',profit:69.31719995,profitExact:'69.31719995'});
 expect(await db.auditEvents.filter(row=>row.action==='report_saved').count()).toBe(1);
 const before=JSON.stringify(await readSavedProfitReport(saved.id));
 await db.monthlySupplementRows.filter(row=>row.kind==='dispatch').modify({ownerMarker:'新姓名'});
 expect(profitReportFileName((await readProfitReportDownload(saved.id)).report)).toBe('张三2026年8月利润表.xlsx');expect(JSON.stringify(await readSavedProfitReport(saved.id))).toBe(before);
 const backup=await createWorkspaceBackupPayload();await db.delete();await db.open();await restoreWorkspaceBackupPayload(backup);await setActiveMemberContext({workspaceId:'W',memberId:'finance',role:'finance'});
 expect((await readProfitReportDownload(saved.id)).report.fileName).toBe(saved.fileName);
});
it('rolls back both reports, finalization and report audits if the formal report write fails after the base',async()=>{
 await adopt('dispatch');await adopt('deduction');
 const input={ledgerId:'L',kind:'financial'},preview=await previewProfitReport(input),before=(await createWorkspaceBackupPayload()).tables;
 const add=db.profitReports.add.bind(db.profitReports);
 vi.spyOn(db.profitReports,'add').mockImplementation(row=>row.kind==='financial'?Promise.reject(new Error('formal disk failure')):add(row));
 await expect(saveProfitReport(input,{expectedFingerprint:preview.fingerprint})).rejects.toThrow('formal disk failure');
 expect((await createWorkspaceBackupPayload()).tables).toEqual(before);
});
it('blocks direct formal saves for missing sources, partial stores, missing costs, stale previews and locked ledgers',async()=>{
 await adopt('dispatch');
 await expect(report('financial')).rejects.toThrow('扣款');
 await adopt('deduction',{rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact:'0'}]});
 await expect(report('financial')).rejects.toThrow('部分店铺');await adopt('deduction');
 const input={ledgerId:'L',kind:'financial'},preview=await previewProfitReport(input);
 await adopt('dispatch',{adoptedQuantityExact:'0'});
 await expect(saveProfitReport(input,{expectedFingerprint:preview.fingerprint})).rejects.toThrow('过期');
 await db.costApprovals.clear();await expect(report('financial')).rejects.toThrow('正式成本');
 expect(await db.profitReports.count()).toBe(0);
 await db.ledgers.update('L',{status:'locked'});await expect(report('financial')).rejects.toThrow('正式成本');
});
it('uses explicit zero dispatch and deductions for a direct formal report',async()=>{
 await adopt('dispatch',{adoptedQuantityExact:'0'});await adopt('deduction',{rows:['甲','乙'].map(store=>({kind:'deduction',manual:true,store,signedAmountExact:'0'}))});
 const saved=await report('financial');expect(saved.totalsExact).toMatchObject({dispatchAmountExact:'0',deductionExact:'0',profitExact:'-0.68200005'});
 expect(saved.fileName).toBe('2026年8月利润表.xlsx');
 const book=XLSX.read(await prepareReportDownload(saved),{type:'array'});
 expect(book.Sheets['代发表'].G2).toMatchObject({t:'n',v:0});
 expect(book.Sheets['代发表'].H2).toMatchObject({t:'n',v:0});
 await validateReportBackup((await createWorkspaceBackupPayload()).tables);
});
it('uses only verified frozen deduction rows for downloads after live deductions change and rejects tampering',async()=>{
 await adopt('dispatch');await adopt('deduction');const saved=await report('financial');
 const download=await readProfitReportDownload(saved.id),original=JSON.stringify(await readSavedProfitReport(saved.id));
 expect(download.deductionRows.map(row=>row.signedAmountExact)).toEqual(['0.0009','-0.0001']);

 await adopt('deduction',{rows:['甲','乙'].map(store=>({kind:'deduction',manual:true,store,signedAmountExact:'999'}))});
 expect((await readProfitReportDownload(saved.id)).deductionRows).toEqual(download.deductionRows);
 expect(JSON.stringify(await readSavedProfitReport(saved.id))).toBe(original);
 await db.profitReportLines.update(download.deductionRows[0].id,{signedAmountExact:'999'});
 await expect(readProfitReportDownload(saved.id)).rejects.toThrow('来源校验失败');
});
it('updates deductions after export across reload and backup while old files remain unchanged',async()=>{
 await adopt('dispatch');await adopt('deduction');
 const saved=await report('financial'),original=await readSavedProfitReport(saved.id);
 const input={...scope,kind:'deduction',mode:'manual',rows:['甲','乙'].map(store=>({kind:'deduction',manual:true,store,signedAmountExact:'0'}))};
 await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
 const revised=await report('financial');expect(revised.totalsExact.deductionExact).toBe('0');expect(revised.revision).toBe(2);
 db.close();await db.open();const backup=await createWorkspaceBackupPayload();await restoreWorkspaceBackupPayload(backup);
 expect(await readSavedProfitReport(saved.id)).toEqual(original);
 expect((await readMonthlyReportState('L')).ledger.status).toBe('ready');
});
it('derives legacy download names from the verified frozen dispatch after live sources change',async()=>{
 await adopt('dispatch',{mode:'files',rows:[{kind:'dispatch',fileHash:'LEGACY-OWNER',sourceSheet:'代发',sourceRow:2,ownerMarker:'旧登记人',quantityExact:'2'}]});
 const base=await report();await adopt('deduction');const saved=await report('financial',base.id);
 for(const item of [base,saved]){
   const {registrantNames,payloadHash,...header}=item;
   const lines=(await db.profitReportLines.where('reportId').equals(item.id).toArray()).sort((a,b)=>a.ordinal-b.ordinal);
   await db.profitReports.put({...header,payloadHash:await sha256(canonicalJson({report:header,lines}))});
 }
 await db.monthlySupplementRows.filter(row=>row.kind==='dispatch').modify({ownerMarker:'当前来源'});
 const original=JSON.stringify(await readSavedProfitReport(saved.id)),download=await readProfitReportDownload(saved.id);
 expect(profitReportFileName(download.report,{dispatchRows:download.dispatchRows})).toBe('旧登记人2026年8月利润表.xlsx');
 expect(JSON.stringify(await readSavedProfitReport(saved.id))).toBe(original);
});
it('updates the whole-month projection after adoption and matches exact report previews without rewriting a frozen file',async()=>{
 const project=async()=>{
   const data=await readMonthlyReportState('L');
   return monthlyProfitSummary({ledger:data.ledger,reportState:{ledgerId:'L',workspaceId:'W',data},productProfitExact:'-0.68200005',missingCostCount:0});
 };
 expect(await project()).toMatchObject({dispatchRecorded:false,dispatchAmountExact:null,profitExact:'-0.68200005'});await adopt('dispatch');
 const before=await previewProfitReport({ledgerId:'L',kind:'pre_deduction'});
 expect((await project()).profitExact).toBe(before.report.totalsExact.preDeductionExact);
 const saved=await report(),savedJson=JSON.stringify(saved);await adopt('deduction');
 const financial=await previewProfitReport({ledgerId:'L',kind:'financial',baseReportId:saved.id});
 expect((await project()).profitExact).toBe(financial.report.totalsExact.profitExact);
 expect((await project()).dispatchAmountExact).toBe('70');expect(JSON.stringify(await readSavedProfitReport(saved.id))).toBe(savedJson);
 db.close();await db.open();expect((await project()).profitExact).toBe(financial.report.totalsExact.profitExact);
});
it('reads download identifiers only from the verified frozen base and refuses tampered or foreign lines',async()=>{
 const oldRow={kind:'dispatch',fileHash:'OLD',sourceSheet:'来源',sourceName:'old.xlsx',sourceRow:2,store:'甲',businessId:'0001',platformSkc:'S',quantityExact:'2',order1688:'',remarks:[{header:'1688',value:'0003316999476150011698'}]};
 await adopt('dispatch',{mode:'files',rows:[oldRow]});const base=await report();await adopt('deduction');const financial=await report('financial',base.id);
 const download=await readProfitReportDownload(financial.id);
 expect(download.report.id).toBe(financial.id);expect(download.dispatchRows).toMatchObject([{businessId:'0001',remarks:oldRow.remarks}]);
 const original=JSON.stringify(await readSavedProfitReport(base.id));
 await db.monthlySupplementRows.where('ledgerId').equals('L').modify({remarks:[{header:'1688',value:'999'}]});
 expect((await readProfitReportDownload(base.id)).dispatchRows[0].remarks).toEqual(oldRow.remarks);
 expect(JSON.stringify(await readSavedProfitReport(base.id))).toBe(original);
 await db.profitReportLines.update(download.dispatchRows[0].id,{remarks:[{header:'1688',value:'999'}]});
 await expect(readProfitReportDownload(financial.id)).rejects.toThrow('来源校验失败');
 await setActiveMemberContext({workspaceId:'OTHER',memberId:'foreign',role:'finance'});
 await expect(readProfitReportDownload(base.id)).rejects.toThrow('权限');
});
it('persists audited SH store mappings and exact per-store totals across reload and backup without changing frozen reports',async()=>{
 const target={workspaceId:'W',ledgerId:'MAP-L',period:'2026-08'};await db.ledgers.put({id:target.ledgerId,workspaceId:'W',period:target.period,status:'cost_pending',warehouseRate:0.7});
 for(const [index,store] of ['20店','27店'].entries()){
  await db.salesRows.add({...target,store,platformSku:'MAP-'+index,platformSkc:'MAP-SKC-'+index,quantity:1,quantityExact:'1',amount:1,amountExact:'1'});
  await saveManualCostOverride({ledgerId:target.ledgerId,store,platformSku:'MAP-'+index,unitCost:0,reason:'隔离真实零成本'});
 }
 const dispatch={...target,kind:'dispatch',mode:'manual',adoptedQuantityExact:'0',rows:[]};await adoptMonthlySupplement(dispatch,await previewMonthlySupplement(dispatch));
 const baseInput={ledgerId:target.ledgerId,kind:'pre_deduction'},p=await previewProfitReport(baseInput),frozen=await saveProfitReport(baseInput,{expectedFingerprint:p.fingerprint}),before=JSON.stringify(frozen);
 const parsed=['sh20','SH27'].map((name,index)=>inspectSupplementSource({fileHash:'MAPPING',fileName:'isolated.xlsx',sheetName:name,cells:[['货号','扣款单号','扣款金额'],['FFFV','D'+index,index?'2.002':'-0.0009']]},{kind:'deduction',supplierNumbers:['FFFV'],stores:['20店','27店']}));
 const input={...target,kind:'deduction',mode:'files',rows:parsed.flatMap(result=>result.rows),sources:parsed.map(result=>result.source)},batch=await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
 expect(batch).toMatchObject({signedAmountExact:'2.0011',coveredStores:['20店','27店'],parserVersion:SUPPLEMENT_PARSER_VERSION});
 db.close();await db.open();const rows=(await readMonthlyReportState(target.ledgerId)).adoptedRows.filter(row=>row.kind==='deduction');
 expect(rows).toMatchObject([{store:'20店',originalStore:'sh20',signedAmountExact:'-0.0009',storeMapping:{target:'20店'}},{store:'27店',originalStore:'SH27',signedAmountExact:'2.002',storeMapping:{target:'27店'}}]);
 const backup=await createWorkspaceBackupPayload();await db.delete();await db.open();await restoreWorkspaceBackupPayload(backup);await setActiveMemberContext({workspaceId:'W',memberId:'finance',role:'finance'});
 expect((await readMonthlyReportState(target.ledgerId)).deduction.sources).toEqual(batch.sources);expect(JSON.stringify(await readSavedProfitReport(frozen.id))).toBe(before);
});
it('persists multiple exact deduction codes and cross-sheet amounts through reload and backup without changing a frozen base',async()=>{
 await adopt('dispatch');const frozen=await report(),before=JSON.stringify(frozen);
 const selected=['YW-20-FFFV','YW-27-FFFV'];
 const sources=[{fileHash:'MULTI',fileName:'isolated.xlsx',sheetName:'甲',cells:[['货号','扣款单号','扣款金额'],[selected[0],'A','-0.0009'],['OTHER','NO',99]]},{fileHash:'MULTI',fileName:'isolated.xlsx',sheetName:'乙',cells:[['货号','扣款单号','扣款金额'],[selected[1],'B','0.002']]}];
 const parsed=sources.map(source=>inspectSupplementSource(source,{kind:'deduction',supplierNumbers:selected,store:source.sheetName,stores:['甲','乙']}));
 const input={...scope,kind:'deduction',mode:'files',rows:parsed.flatMap(result=>result.rows),sources:parsed.map(result=>result.source)};
 const preview=await previewMonthlySupplement(input),batch=await adoptMonthlySupplement(input,preview);
 expect(batch).toMatchObject({rowCount:2,signedAmountExact:'0.0011',parserVersion:SUPPLEMENT_PARSER_VERSION});
 expect(batch.sources.map(source=>source.selection.supplierNumbers)).toEqual([selected,selected]);
 expect((await adoptMonthlySupplement(input,preview)).id).toBe(batch.id);
 db.close();await db.open();expect((await readMonthlyReportState('L')).deduction.sources).toEqual(batch.sources);
 const backup=await createWorkspaceBackupPayload();await db.delete();await db.open();await restoreWorkspaceBackupPayload(backup);await setActiveMemberContext({workspaceId:'W',memberId:'finance',role:'finance'});
 expect((await readMonthlyReportState('L')).deduction).toMatchObject({signedAmountExact:'0.0011',sources:batch.sources});
 expect(JSON.stringify(await readSavedProfitReport(frozen.id))).toBe(before);
 await report('financial',frozen.id);await db.ledgers.update('L',{status:'locked'});await expect(previewMonthlySupplement(input)).resolves.toMatchObject({candidate:{kind:'deduction'}});
});
it('replaces a legacy shared-order source without changing source identities and exports every persisted association',async()=>{
 const purchase='0016371098004076071';
 const bytes=new TextEncoder().encode(`日期,登记人,店铺,SKC,订单号,数量,备注,1688单号\n8/1,人员,甲,S1,ANCHOR,,多行,${purchase}\n,,,S2,ORDER-A,15,"北转\n备注",\n,,,S3,ORDER-B,10,,\n,,,S4,ZERO,0,,`);
 const [source]=await readSupplementWorkbook({name:'synthetic-shared.csv',arrayBuffer:async()=>bytes.buffer},'dispatch');
 const parsed=inspectSupplementSource(source,{kind:'dispatch',ownerMarker:'人员'});
 expect(parsed.errors).toEqual([]);
 const input={...scope,kind:'dispatch',mode:'files',rows:parsed.rows,sources:[parsed.source]};
 const oldInput={...input,rows:parsed.rows.map(row=>({...row,order1688:'',inheritedIdentifiers:{}})),sources:input.sources.map(s=>({...s,parserVersion:'monthly-supplement@3'}))};
 const legacy=await adoptMonthlySupplement(oldInput,await previewMonthlySupplement(oldInput));
 const preview=await previewMonthlySupplement(input);
 expect(preview.candidate).toMatchObject({adoptedQuantityExact:'25',conflicts:[],rows:[{order1688:purchase},{order1688:purchase},{order1688:purchase}]});
 const corrected=await adoptMonthlySupplement(input,preview);
 expect(corrected).toMatchObject({revision:2,replacesBatchId:legacy.id,rowCount:3,adoptedQuantityExact:'25',parserVersion:SUPPLEMENT_PARSER_VERSION});
 const oldRows=await db.monthlySupplementRows.where('batchId').equals(legacy.id).toArray();
 expect(oldRows.every(row=>row.order1688==='')).toBe(true);
 expect((await db.monthlySupplementBatches.get(legacy.id)).status).toBe('superseded');
 db.close();await db.open();
 const rows=await db.monthlySupplementRows.where('batchId').equals(corrected.id).toArray();
 expect(rows.map(row=>[row.businessId,row.platformSkc,row.quantityExact,row.order1688,row.sourceRow,row.recordRow])).toEqual([
  ['ORDER-A','S2','15',purchase,3,3],['ORDER-B','S3','10',purchase,5,4],['ZERO','S4','0',purchase,6,5],
 ]);
 expect(rows.every(row=>row.inheritedIdentifiers.order1688===2)).toBe(true);
 const saved=await report();
 expect(saved.totalsExact.dispatchQuantityExact).toBe('25');
 for(const exportedBytes of [base64ToBytes(saved.fileBase64),await prepareReportDownload(saved)]){
  const exported=XLSX.read(exportedBytes,{type:'array'}),sheet=exported.Sheets['代发表'];
  expect(XLSX.utils.sheet_to_json(sheet,{header:1}).slice(1,4).map(row=>row.slice(0,5))).toEqual([
   ['甲','S2','ORDER-A',15,purchase],['甲','S3','ORDER-B',10,purchase],['甲','S4','ZERO',0,purchase],
  ]);
  for(const cell of ['E2','E3','E4'])expect(sheet[cell]).toMatchObject({t:'s',v:purchase});
 }
 await (previewMonthlySupplement(input));
 expect((await readSavedProfitReport(saved.id)).fileBase64).toBe(saved.fileBase64);
});
it('adopts SHEIN receipts once, preserving the column, real zeros, missing positions and exported quantities',async()=>{
 const source={fileHash:'RECEIPTS',fileName:'sample.xlsx',sheetName:'已完成采购代发',sourceFormat:'xlsx',cells:[
   ['完成日期','店铺','登记人','订单号','SKC 数量（件）','SHEIN 发货件数','SHEIN 入仓件数','SHEIN 次品件数'],
   ['8/1','甲','人员','ORDER-A',12,12,10,2],['8/2','乙','人员','ORDER-B',13,13,0,0],
   ['8/2','乙','人员','EMPTY',40,40,'',0]]};
 const parsed=inspectSupplementSource(source,{kind:'dispatch',ownerMarker:'人员',stores:['甲','乙']});
 const input={...scope,kind:'dispatch',mode:'files',rows:parsed.rows,sources:[parsed.source]};
 const batch=await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
 expect(batch).toMatchObject({rowCount:2,adoptedQuantityExact:'10',sources:[{mapping:{quantity:'6'},
   ignored:[{businessId:'EMPTY',sourceRow:4,reason:'missing_quantity'}]}]});
 db.close();await db.open();
 const saved=await report();
 expect(saved.totalsExact).toMatchObject({dispatchQuantityExact:'10',dispatchAmountExact:'7'});
 const frozen=await readProfitReportDownload(saved.id);
 expect(frozen.dispatchRows).toMatchObject([{quantityColumn:7,quantityExact:'10'},{quantityColumn:7,quantityExact:'0'}]);
 const sheet=XLSX.read(await prepareReportDownload(saved),{type:'array'}).Sheets['代发表'];
 expect(XLSX.utils.sheet_to_json(sheet,{header:1}).slice(1,3).map(row=>row.slice(2,4)))
   .toEqual([['ORDER-A',10],['ORDER-B',0]]);
});
it('persists skipped CSV record locations outside calculation rows across reopen and backup restore',async()=>{
 const source={fileHash:'SYNTHETIC',fileName:'synthetic.csv',sheetName:'CSV',sourceFormat:'csv',headerRow:1,cells:[['登记人','店铺','订单号','数量'],['人员','甲','EMPTY',''],['','甲','VALID',2],['','甲','ZERO',0]],sourceRows:[1,2,4,5],recordRows:[1,2,3,4]};
 const parsed=inspectSupplementSource(source,{kind:'dispatch',ownerMarker:'人员'});
 const input={...scope,kind:'dispatch',mode:'files',rows:parsed.rows,sources:[parsed.source]};
 const preview=await previewMonthlySupplement(input),batch=await adoptMonthlySupplement(input,preview);
 expect(batch).toMatchObject({parserVersion:SUPPLEMENT_PARSER_VERSION,rowCount:2,adoptedQuantityExact:'2',sources:[{ignored:[{reason:'missing_quantity',sourceRow:2,recordRow:2,businessId:'EMPTY'}]}]});
 expect(await db.monthlySupplementRows.where('batchId').equals(batch.id).toArray()).toMatchObject([{businessId:'VALID',quantityExact:'2',sourceRow:4,recordRow:3},{businessId:'ZERO',quantityExact:'0',sourceRow:5,recordRow:4}]);
 db.close();await db.open();expect((await db.monthlySupplementBatches.get(batch.id)).sources).toEqual(batch.sources);
 const backup=await createWorkspaceBackupPayload();await restoreWorkspaceBackupPayload(backup);
 expect((await db.monthlySupplementBatches.get(batch.id)).sources).toEqual(batch.sources);
 await expect(previewMonthlySupplement({...input,rows:[...input.rows,{...input.rows[0],recordRow:999}]})).rejects.toThrow('重复源行');
 const legacy={...batch,parserVersion:'monthly-supplement@2'};await db.monthlySupplementBatches.put(legacy);
 const saved=await report();expect(saved.totalsExact.dispatchQuantityExact).toBe('2');
 await (adoptMonthlySupplement(input,preview));
 expect((await readSavedProfitReport(saved.id)).fileSha256).toBe(saved.fileSha256);
});
it('overview follows current sources immediately while historical exports remain unchanged',async()=>{
 await adopt('dispatch');const base=await report();
 const current=async()=>(await withCurrentLedgerResults([await db.ledgers.get('L')]))[0].currentResult;
 expect(await current()).toMatchObject({state:'current',label:'未扣款利润',profit:69.31799995});
 await adopt('deduction');const financial=await report('financial');
 await adopt('deduction',{rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact:'20',sourceRow:1},{kind:'deduction',manual:true,store:'乙',signedAmountExact:'0',sourceRow:1}]});
 expect(await current()).toMatchObject({state:'current',profit:49.31799995});
 const updated=await report('financial');expect(updated.revision).toBe(2);
 expect((await readSavedProfitReport(base.id)).fileBase64).toBe(base.fileBase64);expect((await readSavedProfitReport(financial.id)).fileBase64).toBe(financial.fileBase64);
});
it('keeps an archived template file and formula unchanged when generating a new financial report', async () => {
 await adopt('dispatch');const created=await report();
 // These manual rows contain no purchase evidence, so the old v2 export has
 // the same workbook bytes. Seed its saved header as a prior-template report.
 const {payloadHash:_hash,...header}=created;
 const legacy={...header,templateVersion:'profit-zebra@2-purchase-evidence'};
 const lines=await db.profitReportLines.where('reportId').equals(created.id).toArray();
 legacy.payloadHash=await sha256(canonicalJson({report:legacy,lines}));
 await db.profitReports.put(legacy);
 const stored=await readSavedProfitReport(created.id);
 expect(stored).toEqual(legacy);
 expect(stored.formulaVersion).toBe(REPORT_FORMULA_VERSION);
 expect((await withCurrentLedgerResults([await db.ledgers.get('L')]))[0].currentResult.state).toBe('current');
 await adopt('deduction');const financial=await report('financial',legacy.id);
 expect(financial.templateVersion).toBe(REPORT_TEMPLATE_VERSION);
 expect(financial.formulaVersion).toBe(legacy.formulaVersion);
 expect(financial.totalsExact.preDeductionExact).toBe(legacy.totalsExact.preDeductionExact);
 expect(await readSavedProfitReport(legacy.id)).toEqual(legacy);
 expect((await readSavedProfitReport(legacy.id)).fileBase64).toBe(created.fileBase64);
 await validateReportBackup((await createWorkspaceBackupPayload()).tables);
});
it('upgrades an actual v14 database without changing any old table row',async()=>{
 const before=await createWorkspaceBackupPayload();
 await db.delete();
 const legacy=new Dexie(CLIENT_DATABASE_NAME);
 legacy.version(14).stores(CLIENT_DATABASE_V11_STORES);
 await legacy.open();
 for(const table of legacy.tables)await table.bulkPut(before.tables[table.name]??[]);
 const originals=Object.fromEntries(await Promise.all(legacy.tables.map(async table=>[table.name,await table.toArray()])));
 legacy.close();await db.open();
 expect(db.verno).toBe(17);
 for(const [name,rows] of Object.entries(originals))expect(await db.table(name).toArray(),name).toEqual(rows);
 for(const name of REPORT_TABLES)expect(await db.table(name).count()).toBe(0);
});
it('restores a v14 backup without the four optional report tables',async()=>{
 const legacy=await createWorkspaceBackupPayload();legacy.databaseVersion=14;
 for(const name of REPORT_TABLES)delete legacy.tables[name];
  delete legacy.manifest;
  legacy.recordCount=Object.values(legacy.tables).reduce((count,rows)=>count+rows.length,0);
 await adopt('dispatch');await report();
 await restoreWorkspaceBackupPayload(legacy);
 expect(await db.ledgers.get('L')).toEqual(legacy.tables.ledgers[0]);
 expect(await db.salesRows.toArray()).toEqual(legacy.tables.salesRows);
 for(const name of REPORT_TABLES)expect(await db.table(name).count()).toBe(0);
});
it('rejects damaged parent/child, scope, month and adopted uniqueness before mutating any table',async()=>{
 await adopt('dispatch');const base=await report();await adopt('deduction');await report('financial',base.id);
 const backup=await createWorkspaceBackupPayload();
 const corruptions=[
  tables=>{tables.monthlySupplementRows[0].batchId='missing';},
  tables=>{tables.profitReportLines[0].reportId='missing';},
  tables=>{tables.profitReports.find(row=>row.kind==='financial').baseReportId='missing';},
  tables=>{tables.monthlySupplementRows[0].workspaceId='foreign';},
  tables=>{tables.profitReportLines[0].ledgerId='foreign';},
  tables=>{tables.monthlySupplementBatches[0].period='2026-09';},
  tables=>{tables.profitReports[0].period='2026-09';},
  tables=>{tables.monthlySupplementBatches.push({...tables.monthlySupplementBatches.find(row=>row.kind==='dispatch'),id:'duplicate-adopted'});},
 ];
 for(const corrupt of corruptions){
  const bad=structuredClone(backup);corrupt(bad.tables);
  // Keep the outer transport manifest coherent so this test still reaches
  // business parent/scope/month validation, including the extra adopted row.
  bad.recordCount=Object.values(bad.tables).reduce((count,rows)=>count+rows.length,0);
  bad.manifest=createWorkspaceBackupManifest(bad);
  await expect(restoreWorkspaceBackupPayload(bad)).rejects.toThrow('校验失败');
  expect((await createWorkspaceBackupPayload()).tables).toEqual(backup.tables);
 }
});
it('preserves explicit empty-adoption validation and rejects stale adoption/report previews',async()=>{
 for(const adoptedQuantityExact of [undefined,null,'','   ']){
  const absent={...scope,kind:'dispatch',mode:'manual',rows:[],adoptedQuantityExact};
  await expect(previewMonthlySupplement(absent)).rejects.toThrow('尚未填写');
  await expect(adoptMonthlySupplement(absent,{})).rejects.toThrow('尚未填写');
 }
 expect(await db.monthlySupplementBatches.count()).toBe(0);
 expect((await previewProfitReport({ledgerId:'L',kind:'pre_deduction'})).report).toMatchObject({dispatchState:'not_recorded',adoptedBatchIds:[],totalsExact:{dispatchQuantityExact:null}});
 const input={...scope,kind:'dispatch',mode:'manual',adoptedQuantityExact:'0',rows:[]};const p=await previewMonthlySupplement(input);
 await adopt('dispatch');await expect(adoptMonthlySupplement(input,p)).rejects.toThrow('新的采用版本');
 const preview=await previewProfitReport({ledgerId:'L',kind:'pre_deduction'});
 await saveManualCostOverride({ledgerId:'L',store:'甲',platformSku:'SKU1',unitCost:0.0000002,reason:'替换'});
 await expect(saveProfitReport({ledgerId:'L',kind:'pre_deduction'},{expectedFingerprint:preview.fingerprint})).rejects.toThrow('过期');
 expect(await db.profitReports.count()).toBe(0);
});
it('retains export revisions while costs, dispatch and deductions remain directly editable',async()=>{
 await adopt('dispatch');const base=await report();
 expect(base.totalsExact).toMatchObject({revenueExact:'0.018',dispatchAmountExact:'70',preDeductionExact:'69.31799995'});
 expect((await db.ledgers.get('L')).status).toBe('ready');
 await adopt('dispatch',{adoptedQuantityExact:'101'});
 await saveManualCostOverride({ledgerId:'L',store:'甲',platformSku:'SKU1',unitCost:1,reason:'更新盘点成本'});
 await expect(report('financial')).rejects.toThrow('尚未取得');
 await adopt('deduction');const financial=await report('financial');
 expect(financial.baseReportId).toBeNull();expect(financial.totalsExact.dispatchQuantityExact).toBe('101');
 expect((await db.profitReportLines.where('reportId').equals(financial.id).toArray()).some(row=>row.lineKind==='product')).toBe(true);
 const revised=await report();expect(revised.revision).toBe(2);expect(revised.supersedesReportId).toBe(base.id);
 expect((await readSavedProfitReport(base.id)).fileBase64).toBe(base.fileBase64);
 await deleteMonthlyLedger('L');expect(await db.ledgers.get('L')).toBeUndefined();expect(await db.profitReports.where('ledgerId').equals('L').count()).toBe(0);
});
it('round-trips original report files and rejects corrupt references/files without altering current data',async()=>{
 await adopt('dispatch');const base=await report();await adopt('deduction');await report('financial',base.id);
 const backup=await createWorkspaceBackupPayload();await validateReportBackup(backup.tables);
 const bad=structuredClone(backup);bad.tables.profitReports[0].fileBase64='AAAA';
 await expect(restoreWorkspaceBackupPayload(bad)).rejects.toThrow('校验失败');expect(await db.profitReports.count()).toBe(2);
 await restoreWorkspaceBackupPayload(backup);expect((await readSavedProfitReport(base.id)).fileSha256).toBe(base.fileSha256);
 await expect(createWorkspaceCloudSeedPayload()).rejects.toThrow('本机报告');
 const envelope=await claimPendingSyncEnvelope({workspaceId:'W'});expect(envelope.events.some(event=>event.objectType==='local_profit_report')).toBe(false);
});
it.each(['finalized','locked'])('deletes a %s ledger and all report data without requiring reopening',async status=>{
 await adopt('dispatch');const base=await report();await adopt('deduction');await report('financial',base.id);
 await db.ledgers.update('L',{status});
 await db.ledgers.put({id:'OTHER',workspaceId:'W',period:'2026-09',status:'draft'});
 await deleteMonthlyLedger('L');
 expect(await db.ledgers.get('L')).toBeUndefined();
 expect(await db.ledgers.get('OTHER')).toMatchObject({status:'draft'});
 for(const name of [...REPORT_TABLES,'salesRows','costApprovals','profitLines'])expect(await db.table(name).where('ledgerId').equals('L').count(),name).toBe(0);
 const backup=await createWorkspaceBackupPayload();await validateReportBackup(backup.tables);
});
it('rolls back deletion of reports and costs when the deletion audit cannot be saved',async()=>{
 await adopt('dispatch');await report();
 const before=(await createWorkspaceBackupPayload()).tables;
 vi.spyOn(db.auditEvents,'add').mockRejectedValueOnce(new Error('disk failure'));
 await expect(deleteMonthlyLedger('L')).rejects.toThrow('disk failure');
 expect((await createWorkspaceBackupPayload()).tables).toEqual(before);
});
it('rolls back finalization when any snapshot write fails',async()=>{
 await adopt('dispatch');const input={ledgerId:'L',kind:'pre_deduction'},preview=await previewProfitReport(input);
 vi.spyOn(db.profitReportLines,'bulkAdd').mockRejectedValueOnce(new Error('disk failure'));
 await expect(saveProfitReport(input,{expectedFingerprint:preview.fingerprint})).rejects.toThrow('disk failure');
 expect(await db.profitReports.count()).toBe(0);expect((await db.ledgers.get('L')).status).not.toBe('finalized');
});
it('enforces workspace/store/month boundaries and incomplete deduction coverage',async()=>{
 await expect(adopt('deduction',{rows:[{kind:'deduction',manual:true,store:'外店',signedAmountExact:'0'}]})).rejects.toThrow('不在');
 await expect(adopt('dispatch',{period:'2026-09'})).rejects.toThrow('月份');
 await adopt('dispatch');const base=await report();await adopt('deduction',{rows:[{kind:'deduction',manual:true,store:'甲',signedAmountExact:'0'}]});
 await expect(report('financial',base.id)).rejects.toThrow('部分店铺');
 await setActiveMemberContext({workspaceId:'OTHER',memberId:'foreign',role:'finance'});await expect(readSavedProfitReport(base.id)).rejects.toThrow('权限');
});
it('adopts a complete multi-sheet/file candidate idempotently, rejects duplicates and preserves replaced sources',async()=>{
 const rows=[{kind:'dispatch',fileHash:'file-a',sourceSheet:'页一',sourceRow:2,quantityExact:'10',businessId:'ORDER-A'},
 {kind:'dispatch',fileHash:'file-a',sourceSheet:'页二',sourceRow:2,quantityExact:'20',businessId:'ORDER-B'}];
 const patch={mode:'files',adoptedQuantityExact:'100',rows,sources:[{fileHash:'file-a',sheetName:'页一'},{fileHash:'file-a',sheetName:'页二'}]};
 const first=await adopt('dispatch',patch),repeat=await adopt('dispatch',patch);
 expect(repeat.id).toBe(first.id);expect(await db.monthlySupplementBatches.count()).toBe(1);
 await expect(adopt('dispatch',{...patch,rows:[...rows,rows[0]]})).rejects.toThrow('重复源行');
 await expect(adopt('dispatch',{...patch,rows:[...rows,{...rows[0],fileHash:'conflicting-file'}]})).rejects.toThrow('跨文件相似业务记录');
 const next=await adopt('dispatch',{...patch,rows:[...rows,{kind:'dispatch',fileHash:'file-b',sourceSheet:'页一',sourceRow:2,quantityExact:'5',businessId:'ORDER-C'}],sources:[...patch.sources,{fileHash:'file-b',sheetName:'页一'}]});
 expect(next.adoptedQuantityExact).toBe('35');expect(next.replacesBatchId).toBe(first.id);
 expect((await db.monthlySupplementBatches.get(first.id)).status).toBe('superseded');
 expect(await db.monthlySupplementRows.where('batchId').equals(first.id).count()).toBe(2);
 expect(await db.monthlySupplementRows.where('batchId').equals(next.id).count()).toBe(3);
 expect(await db.monthlySupplementBatches.where('[ledgerId+kind+status]').equals(['L','dispatch','adopted']).count()).toBe(1);
});
it('persists equal allocated rows and requires a signed preview after cross-file review',async()=>{
 const row={kind:'deduction',fileHash:'ONE',sourceSheet:'甲',sourceRow:2,store:'甲',businessId:'ORDER',platformSkc:'SKC',supplierNumber:'CODE',signedAmountExact:'0.899'};
 const input={...scope,kind:'deduction',mode:'files',rows:[row,{...row,sourceRow:3},{...row,fileHash:'TWO'}]};
 const first=await previewMonthlySupplement(input);
 expect(first.candidate.rows).toHaveLength(3);expect(first.candidate.conflicts).toHaveLength(1);
 await expect(adoptMonthlySupplement(input,first)).rejects.toThrow('尚未核对');
 const reviewed={...input,reviewedCrossFileConflicts:true};
 await expect(adoptMonthlySupplement(reviewed,first)).rejects.toThrow();
 const preview=await previewMonthlySupplement(reviewed),batch=await adoptMonthlySupplement(reviewed,preview);
 expect(batch.signedAmountExact).toBe('2.697');
 expect(await db.monthlySupplementRows.where('batchId').equals(batch.id).count()).toBe(3);
 expect((await adoptMonthlySupplement(reviewed,preview)).id).toBe(batch.id);
});

it('retains legacy XLSX adopted rows until explicit replacement, persists new owner exclusions and text quantities through backup',async()=>{
 const source={fileHash:'XLSX-OWNER',fileName:'owner.xlsx',sheetName:'来源',sourceFormat:'xlsx',headerRow:1,cells:[['登记人','店铺','SKC','订单号','数量'],['人员','甲','A','O1',100],['','','B','O2','23'],['','','C','O3',28]],merges:[{s:{r:1,c:0},e:{r:2,c:0}}]};
 const parsed=inspectSupplementSource(source,{kind:'dispatch',ownerMarker:'人员'});
 const input={...scope,kind:'dispatch',mode:'files',rows:parsed.rows,sources:[parsed.source]};
 const legacyRows=[...parsed.rows,{...parsed.rows[0],sourceRow:4,recordRow:4,businessId:'O3',platformSkc:'C',quantityExact:'28',inheritedFrom:2,mergedFrom:{},quantityFromText:undefined}];
 const prior=await adopt('dispatch',{mode:'files',rows:legacyRows,sources:[]});
 await db.monthlySupplementBatches.update(prior.id,{parserVersion:'monthly-supplement@4'});
 const oldRows=await db.monthlySupplementRows.where('batchId').equals(prior.id).toArray();
 const preview=await previewMonthlySupplement(input);expect(preview.candidate.adoptedQuantityExact).toBe('123');
 expect((await db.monthlySupplementBatches.get(prior.id)).adoptedQuantityExact).toBe('151');
 expect(await db.monthlySupplementRows.where('batchId').equals(prior.id).toArray()).toEqual(oldRows);
 const corrected=await adoptMonthlySupplement(input,preview);expect(corrected.replacesBatchId).toBe(prior.id);expect(corrected.revision).toBe(2);
 expect(corrected.sources[0].ignored).toContainEqual(expect.objectContaining({reason:'unassigned_owner',sourceRow:4,quantityExact:'28'}));
 const saved=await report();expect(saved.totalsExact.dispatchQuantityExact).toBe('123');
 await (previewMonthlySupplement(input));
 const backup=await createWorkspaceBackupPayload();await restoreWorkspaceBackupPayload(backup);
 expect((await db.monthlySupplementBatches.get(prior.id)).adoptedQuantityExact).toBe('151');
 expect((await db.monthlySupplementBatches.get(corrected.id)).sources).toEqual(corrected.sources);
 expect((await db.monthlySupplementRows.where('batchId').equals(corrected.id).toArray()).find(row=>row.businessId==='O2').quantityFromText).toBe(true);
 expect((await readSavedProfitReport(saved.id)).fileBase64).toBe(saved.fileBase64);
});

it('saves and restores an immutable report without dispatch, including the legacy finalize path', async()=>{
 await finalizeMonthlyLedger({ledgerId:'L'});
 const state=await readMonthlyReportState('L');const base=state.reports.find(row=>row.kind==='pre_deduction');
 expect(base).toMatchObject({dispatchState:'not_recorded',adoptedBatchIds:[],totalsExact:{dispatchQuantityExact:null,dispatchAmountExact:null}});
 const original=await readSavedProfitReport(base.id);
 const book=XLSX.read(await prepareReportDownload(original),{type:'array'});
 expect(book.SheetNames).not.toContain('代发表');
 const dispatchRow=XLSX.utils.sheet_to_json(book.Sheets['汇总表'],{header:1}).find(row=>row[11]==='代发（未录入）');
 expect(dispatchRow).toBeDefined();
 expect(dispatchRow.slice(12).filter(value=>value!=null)).toEqual([]);
 expect(await db.monthlySupplementBatches.count()).toBe(0);
 const backup=await createWorkspaceBackupPayload();await validateReportBackup(backup.tables);await restoreWorkspaceBackupPayload(backup);
 expect((await readSavedProfitReport(base.id)).fileSha256).toBe(base.fileSha256);
 await adopt('dispatch');
 expect(await readSavedProfitReport(base.id)).toEqual(original);
});
it('saves a direct financial report without dispatch while keeping shop dispatch rows traceable when entered', async()=>{
 const step=async(label,operation)=>{try{return await operation();}catch(error){throw new Error(label+': '+error.name+': '+error.message,{cause:error});}};
 await step('deduction',()=>adopt('deduction'));const formal=await step('financial',()=>report('financial'));
 expect(formal).toMatchObject({dispatchState:'not_recorded',totalsExact:{dispatchAmountExact:null,profitExact:'-0.68280005'}});
 const file=XLSX.read(await prepareReportDownload(formal,{dispatchRows:[],deductionRows:(await readProfitReportDownload(formal.id)).deductionRows}),{type:'array'});
 expect(file.SheetNames).toContain('扣款');expect(file.SheetNames).not.toContain('代发表');
 await step('backup',async()=>validateReportBackup((await createWorkspaceBackupPayload()).tables));

 await adopt('dispatch',{rows:[{kind:'dispatch',manual:true,store:'甲',sourceRow:1,quantityExact:'2'},{kind:'dispatch',manual:true,store:'乙',sourceRow:1,quantityExact:'3'}],adoptedQuantityExact:'5'});
 const updated=await report();const download=await readProfitReportDownload(updated.id);
 const book=XLSX.read(await prepareReportDownload(download.report,download),{type:'array'});
 expect(book.Sheets['代发表'].A1.v).toBe('店铺');expect(book.Sheets['代发表'].A2.v).toBe('甲');expect(book.Sheets['代发表'].A3.v).toBe('乙');
 expect(updated.totalsExact.dispatchQuantityExact).toBe('5');
});

it('retains a previous zero placeholder exactly as archived, while new exports preserve missing dispatch',async()=>{
 const saved=await report();
 const lines=await db.profitReportLines.where('reportId').equals(saved.id).sortBy('ordinal');
 const {payloadHash:discard,...legacy}=saved;
 Object.assign(legacy,{formulaVersion:'monthly-report@2-shared-manual',templateVersion:'profit-zebra@14-profit-colors',
   totalsExact:{...saved.totalsExact,dispatchQuantityExact:'0',dispatchAmountExact:'0'}});
 const bytes=buildProfitReportWorkbook({report:legacy,products:lines}).bytes;
 legacy.fileBase64=bytesToBase64(bytes);legacy.fileSha256=await sha256(bytes);
 await db.profitReports.put({...legacy,payloadHash:await sha256(canonicalJson({report:legacy,lines}))});
 const backup=await createWorkspaceBackupPayload();await validateReportBackup(backup.tables);await restoreWorkspaceBackupPayload(backup);
 expect(await prepareReportDownload(await readSavedProfitReport(saved.id),{useStoredFile:true})).toEqual(bytes);
 const next=await createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'});
 expect(next.totalsExact).toMatchObject({dispatchAmountExact:null,dispatchQuantityExact:null,profitExact:legacy.totalsExact.profitExact});
 const invalid=structuredClone(backup.tables);
 invalid.profitReports[0].formulaVersion=REPORT_FORMULA_VERSION;
 const {payloadHash:oldHash,...invalidHeader}=invalid.profitReports[0];
 invalid.profitReports[0].payloadHash=await sha256(canonicalJson({report:invalidHeader,lines}));
 await expect(validateReportBackup(invalid)).rejects.toThrow();
});

it('shares an explicitly entered dispatch across both modes and preserves earlier exports',async()=>{
 const before=await report();
 await toggleAccountingMode('W');
 expect((await readMonthlyReportState('L')).dispatch).toBeNull();
 const zero=await adopt('dispatch',{adoptedQuantityExact:'0'});
 await toggleAccountingMode('W');
 expect((await readMonthlyReportState('L')).dispatch.id).toBe(zero.id);
 const replacement=await adopt('dispatch',{adoptedQuantityExact:'5'});await toggleAccountingMode('W');
 expect((await readMonthlyReportState('L')).dispatch.id).toBe(replacement.id);
 const after=await createCurrentProfitReport({ledgerId:'L',kind:'pre_deduction'});
 expect(after.totalsExact.dispatchAmountExact).toBe('3.5');
 expect((await readSavedProfitReport(before.id)).totalsExact.dispatchAmountExact).toBeNull();
});

it('checks report freshness without scanning historical file payloads, reuses unchanged sources and invalidates same-count edits', async () => {
 const saved = await report();
 const scan = vi.spyOn(db.profitReports, 'where');
 try {
  const initial = await readProfitReportFreshness(saved.id);
  expect(initial.status).toBe('current');
  expect(await readProfitReportFreshness(saved.id)).toBe(initial);
  expect(scan).not.toHaveBeenCalled();
  const row = await db.salesRows.where('ledgerId').equals('L').first();
  await db.salesRows.update(row.id, { amount: Number(row.amount) + 1 });
  expect((await readProfitReportFreshness(saved.id)).status).toBe('changed');
  expect(scan).not.toHaveBeenCalled();
 } finally { scan.mockRestore(); }
});

it('keeps report source status current after export and revision, and detects material input changes without rewriting saved snapshots', async () => {
 const first=await report();
 expect((await readProfitReportFreshness(first.id)).status).toBe('current');
 const second=await report();
 expect(second.revision).toBe(first.revision+1);
 expect(second.sourceStateFingerprint).toBe(first.sourceStateFingerprint);
 expect((await readProfitReportFreshness(first.id)).status).toBe('current');
 await db.ledgers.update('L',{warehouseRate:0.8});
 expect((await readProfitReportFreshness(second.id)).status).toBe('changed');
 await db.ledgers.update('L',{warehouseRate:0.7});
 expect((await readProfitReportFreshness(second.id)).status).toBe('current');
 await saveManualCostOverride({ledgerId:'L',store:'甲',platformSku:'SKU1',unitCost:3,reason:'合成更正'});
 expect((await readProfitReportFreshness(second.id)).status).toBe('changed');
 const third=await report();
 await adopt('deduction');
 expect((await readProfitReportFreshness(third.id)).status).toBe('changed');
 const fourth=await report('financial');
 await adopt('dispatch');
 expect((await readProfitReportFreshness(fourth.id)).status).toBe('changed');
 expect(await readSavedProfitReport(first.id)).toEqual(first);
 expect((await readProfitReportDownload(first.id)).report.fileSha256).toBe(first.fileSha256);
});
it('verifies the original full-source fingerprint of a pre-upgrade report without rewriting it', async () => {
 const {ledger}=await readMonthlyReportState('L');
 const sources={ledger,salesRows:await db.salesRows.toArray(),erpCosts:[],approvals:await db.costApprovals.toArray(),supplementRows:[],dispatch:null,deduction:null};
 const old={...scope,id:'stored-v1',accountingMode:ledger.accountingMode,formulaVersion:REPORT_FORMULA_VERSION,templateVersion:REPORT_TEMPLATE_VERSION,sourceStateFingerprint:await sha256(canonicalReportSourceState(sources))};
 await db.profitReports.add(old);
 expect((await readProfitReportFreshness(old.id)).status).toBe('current');
 await db.salesRows.update(sources.salesRows[0].id,{sourceRow:54321});
 expect((await readProfitReportFreshness(old.id)).status).toBe('changed');
 expect(await db.profitReports.get(old.id)).toEqual(old);
});
it('treats older report state as unknown and rejects foreign workspace reads', async () => {
 const saved=await report();
 await db.profitReports.update(saved.id,{sourceStateFingerprint:undefined});
 expect((await readProfitReportFreshness(saved.id)).status).toBe('unknown');
 await setActiveMemberContext({workspaceId:'OTHER',memberId:'finance',role:'finance'});
 await expect(readProfitReportFreshness(saved.id)).rejects.toThrow();
});
it('summarizes only the selected home scope using the same precise product amounts, independently of monthly sources', async () => {
 const before=await readWorkspaceScopeSummary('W','L','甲');
 expect(before).toMatchObject({quantity:0.5,revenue:0.009,missing:0,profit:-0.341});
 expect((await readWorkspaceScopeSummary('W','L','all')).quantity).toBe(1);
 await adopt('dispatch');await adopt('deduction');
 expect(await readWorkspaceScopeSummary('W','L','甲')).toEqual(before);
 await expect(readWorkspaceScopeSummary('OTHER','L','甲')).rejects.toThrow();
});
