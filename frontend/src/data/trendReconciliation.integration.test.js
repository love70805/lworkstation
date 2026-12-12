import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { db, DEFAULT_WORKSPACE_ID, createOrGetMonthlyLedger, setActiveMemberContext, previewSalesImports, saveSalesImports, saveManualCostOverride, updateLedgerWarehouseRate } from './database';
import { createSalesSourceCoverage } from '../domain/selectionSalesLabels';
import { readLedgerSalesAnalytics, readLedgerPeriodSalesDetails, readWorkspaceSalesMonths } from './repositories/salesAnalyticsRepository';
import { readSalesProfitAnalysis } from './repositories/salesProfitAnalysisRepository';
import { marginChartMonths } from '../domain/salesChartModel';
import { withChartProfit, withDetailProfit } from '../domain/salesProfitAnalysis';
import { previewMonthlySupplement, adoptMonthlySupplement } from './repositories/profitReportRepository';
import { readTrendDeductions } from './repositories/trendDeductions';
import { reconciliationRow } from '../components/SalesReconciliation';
import { confirmSalesSourceCoverage } from './repositories/salesSourceCoverageRepository';
import { toggleAccountingMode } from './repositories/inventoryAccountingRepository';

const workspaceId = DEFAULT_WORKSPACE_ID, period = '2026-10';
let ledger, scope;
const row = (store, date, amount, quantity = 1) => ({store,platformSkc:'K'+store,platformSku:'P'+store,supplierNumber:'F',attribute:'红',
  quantity,quantityExact:String(quantity),amount,amountExact:String(amount),sourceAddedDate:date,sourceRow:2});
async function importShop(store, date, amount, range, supplierNumbers) {
  const item = {itemId:store,fileName:store+'.xlsx',fileHash:store+date,storeName:store,
    mapping:{platformSku:'SKU',platformSkc:'SKC',quantity:'数量',amount:'金额'},summary:{sourceRowCount:1,errorCount:0},
    ...(supplierNumbers ? {filterOptions:{supplierNumbers}} : {}),
    sourceCoverage:createSalesSourceCoverage({period,storeName:store,scope:range,supplierNumbers}),importMode:range==='partial'?'append':'replace_store_month',
    rows:[row(store,date,amount)]};
  const input = {workspaceId,period,items:[item]}, preview = await previewSalesImports(input);
  await saveSalesImports({...input,preview,overwriteSignature:preview.targetSignature});
}
beforeEach(async()=>{
  await db.delete();await db.open();await setActiveMemberContext({workspaceId,memberId:'finance',role:'finance'});
  ledger=await createOrGetMonthlyLedger({workspaceId,period});scope={workspaceId,ledgerId:ledger.id};
});
afterEach(async()=>{await db.delete();});

it('uses the same partial imports, legacy sales and supplements in the chart, drilldown and reconciliation',async()=>{
  await importShop('甲','2026-10-10',100,'partial');
  const chart = async (store='all') => (await readLedgerSalesAnalytics({...scope,store})).chartMonth;
  const day = async (store,date) => readLedgerPeriodSalesDetails({...scope,store,date});
  expect((await chart()).daily.filter(item=>item.status==='uncovered')).toHaveLength(30);
  expect(await day('甲','2026-10-09')).toMatchObject({status:'unknown',availability:'uncovered',totalsExact:{revenueExact:null}});
  await importShop('乙','2026-10-12',40,'full_month');
  await db.salesRows.add({...row('甲',null,30),ledgerId:ledger.id});
  expect((await chart('乙')).daily[8].status).toBe('known_zero');
  expect(await day('乙','2026-10-09')).toMatchObject({status:'known_zero',totalsExact:{revenueExact:'0'}});
  await updateLedgerWarehouseRate(ledger.id,1);
  for (const store of ['甲','乙']) await saveManualCostOverride({ledgerId:ledger.id,store,platformSku:'P'+store,unitCost:4,reason:'示例核价'});
  for (const input of [{...scope,period,kind:'dispatch',mode:'manual',adoptedQuantityExact:'2',rows:[]},
    {...scope,period,kind:'deduction',mode:'manual',rows:['甲','乙'].map((store,i)=>({kind:'deduction',manual:true,store,signedAmountExact:String(i+2),sourceRow:1}))}]) {
    await adoptMonthlySupplement(input,await previewMonthlySupplement(input));
  }
  const [historical] = await readWorkspaceSalesMonths({workspaceId,ledgerIds:[ledger.id]});
  const deductions=await readTrendDeductions(workspaceId,[ledger.id]);
  for (const mode of ['weighted','historical_lowest']) {
    if (mode === 'historical_lowest') await toggleAccountingMode(workspaceId);
    const profit = await readSalesProfitAnalysis({...scope,daily:true});
    expect(profit.accountingMode).toBe(mode);
    const monthly=withChartProfit(historical,profit), detail=withDetailProfit(await readLedgerPeriodSalesDetails(scope),profit);
    for (const totals of [withChartProfit(await chart(),profit).monthTotalsExact,monthly.monthTotalsExact,detail.totalsExact])
      expect(totals).toMatchObject({revenueExact:'170',quantityExact:'3',salesProfitExact:'155',dispatchAmountExact:'2',profitExact:'157'});
    expect(detail.stores.find(item=>item.store==='甲').revenueExact).toBe('130');
    const reconciled=reconciliationRow(monthly,deductions.get(ledger.id));
    expect([reconciled.sales,reconciled.dispatch,reconciled.charge,reconciled.net].map(amount=>amount.decimal())).toEqual(['155','2','5','152']);
  }
  await db.salesRows.add({...row('甲',null,999),ledgerId:ledger.id,workspaceId:'foreign'});
  const [isolated] = await readWorkspaceSalesMonths({workspaceId,ledgerIds:[ledger.id]});
  expect(isolated.monthTotalsExact.revenueExact).toBe('170');
});

it('prices the same archive parent in chart, date summary and SKU drilldown, without whole-store supplements', async () => {
  const date = '2026-10-10', product = {...scope, platformSkc:'K甲'};
  await importShop('甲',date,100,'partial');
  await importShop('乙',date,25,'full_month');
  await updateLedgerWarehouseRate(ledger.id,1);
  const change = unitCost => saveManualCostOverride({ ledgerId:ledger.id, store:'甲', platformSku:'P甲',unitCost,reason:'合成核对' });
  const supplement = {...scope,period,kind:'dispatch',mode:'manual',adoptedQuantityExact:'8',rows:[]};
  await adoptMonthlySupplement(supplement,await previewMonthlySupplement(supplement));
  async function compare(expected,other) {
    const summary = await readSalesProfitAnalysis({...product,daily:true},other);
    const complete = await readSalesProfitAnalysis(product);
    const { chartMonth } = await readLedgerSalesAnalytics(product);
    const [monthly] = await readWorkspaceSalesMonths({...product,ledgerIds:[ledger.id]});
    const detail = await readLedgerPeriodSalesDetails({...product,date});
    const selected = withDetailProfit(detail,summary,date);
    expect(selected).toEqual(withDetailProfit(detail,complete,date));
    expect(summary.dispatch).toBeFalsy();
    expect(selected.stores.map(row=>row.store)).toEqual(['甲']);
    expect(selected.rows).toHaveLength(1);
    for (const chart of [chartMonth,monthly]) {
      const [rated] = marginChartMonths([withChartProfit(chart,summary)],true);
      expect(rated.monthTotalsExact).toMatchObject({revenueExact:'100',profitExact:expected,marginExact:expected});
      expect(rated.daily[9]).toMatchObject({profitExact:expected,marginExact:expected});
      expect(rated.daily[8].marginExact).toBe(null);
    }
    for (const item of [selected.rows[0], selected.stores[0], selected.totalsExact]) {
      expect(item).toMatchObject({ revenueExact:'100', profitExact:expected });
    }
    return summary;
  }
  const missing = await compare(null);
  await change(4);
  const first = await compare('95', missing);
  await change(108);
  const loss = await compare('-9', first);
  await updateLedgerWarehouseRate(ledger.id,2);
  await compare('-10', loss);
  expect((await readLedgerSalesAnalytics(scope)).chartMonth.monthTotalsExact.revenueExact).toBe('125');
});

it('refreshes the day, history and detail together after an explicit full-month confirmation', async()=>{
  await importShop('甲','2026-10-10',100,'partial');
  async function check(expected) {
    const current = await readLedgerSalesAnalytics(scope);
    const [history] = await readWorkspaceSalesMonths({workspaceId,ledgerIds:[ledger.id]});
    const detail = await readLedgerPeriodSalesDetails({...scope,date:'2026-10-09'});
    expect([current.chartMonth.daily[8].status,history.daily[8].status,detail.availability ?? detail.status]).toEqual([expected,expected,expected]);
  }
  await check('uncovered');
  const [batch] = await db.importBatches.where('ledgerId').equals(ledger.id).toArray();
  await confirmSalesSourceCoverage({...scope,batchId:batch.id,confirmed:true});
  await check('known_zero');
});

it('keeps a full-month import of selected supplier numbers from establishing zeros for the whole shop',async()=>{
  await importShop('乙','2026-10-12',40,'full_month',['F']);
  const current=await readLedgerSalesAnalytics({...scope,store:'乙'});
  expect(current.chartMonth.daily[11]).toMatchObject({status:'data',revenueExact:'40'});
  expect(current.chartMonth.daily[10]).toMatchObject({status:'uncovered',revenueExact:null});
});
