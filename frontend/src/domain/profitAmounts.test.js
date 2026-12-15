import { expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildReportProducts, groupReportSales, legacyReportLine, reportTotals } from './profitReports';
import { buildProfitReportWorkbook } from '../lib/profitReportWorkbook';
import { groupProfitRowsBySkc } from '../lib/profit';
import { formatProfitAmount, summarizeProfitRows } from '../lib/profitPrecision';
import { profitCostFields } from './profitPageProjection';
import { costEvaluationPeriod } from './inventoryAccounting';
import { buildSalesProfitAnalysis, combinedProfit, storeTotals, withDetailProfit } from './salesProfitAnalysis';
import { aggregatePeriodSalesDetails } from './salesPeriodDetails';
import { salesMarginText } from './shopProfitBreakdown';

it('keeps missing revenue, pending cost, zero profit and returns distinct in sales margins', () => {
  expect(salesMarginText(storeTotals([]))).toBe('待查');
  expect(salesMarginText(storeTotals([{revenueExact:null, profitExact:'0'}]))).toBe('待查');
  expect(salesMarginText({revenueExact:'30',profitExact:'7',dispatchAmountExact:'7',salesProfitExact:null})).toBe('待核');
  expect(salesMarginText({revenueExact:'0',profitExact:'-12'})).toBe('—');
  expect(salesMarginText({revenueExact:'20',profitExact:'0'})).toBe('0.00%');
  expect(salesMarginText({revenueExact:'-20',profitExact:'-2.5'})).toBe('12.50%');
  const priced = {revenueExact:'1',quantityExact:'1',profitExact:'1.33',profitFraction:['4','3'],
    salesProfitExact:'0.33',salesProfitFraction:['1','3'],dispatchAmountExact:'1'};
  const total = storeTotals([storeTotals([priced]),{revenueExact:'2',quantityExact:'1',profitExact:'0.66',profitFraction:['2','3']}]);
  expect(total.salesProfitExact).toBe('1');
  expect(salesMarginText(total)).toBe('33.33%');
});

it.each([
  ['weighted', '4.1375', '10.34375', '18.03047', '19.46557'],
  ['historical_lowest', '4.1375', '10.34375', '18.03047', '19.46557'],
])('keeps fractional quantities, fees, deductions and net profits reversible in %s', (accountingMode, unit, cost, profit, net) => {
  const sale = { store: '甲', platformSku: 'SKU', platformSkc: 'SKC', quantity: 2.5, amountExact: '30.15897' };
  const purchase = { recordId: 'P', quantity: 8, unitPrice: 4.1375, totalPrice: '33.1', amountBasis: 'purchase_total' };
  const ledger = { accountingMode, warehouseRate: 0.7139 };
  const products = buildReportProducts({ledger, salesRows: [sale], approvals: [], erpCosts: [{
    ...sale, id: 'C', resolutionStatus: 'resolved', unitCost: 4.1375,
    selectedRecordIds: ['P'], purchaseRecords: [purchase],
  }]});
  const deductionRows = [{ store: '甲', signedAmountExact: '-0.0073' }];
  const totals = reportTotals(products, '2', '0.7139', deductionRows);
  expect(products[0]).toMatchObject({unitCostExact:unit, purchaseCostExact:cost, warehouseCostExact:'1.78475', profitExact:profit});
  expect(totals).toMatchObject({dispatchAmountExact:'1.4278', deductionExact:'-0.0073', profitExact:net});
  expect(formatProfitAmount(totals.profitExact)).toBe('¥' + net);
  const {bytes} = buildProfitReportWorkbook({report:{kind:'financial', period:'2030-08', totalsExact:totals}, products, deductionRows});
  const book = XLSX.read(bytes, {type:'array'});
  for (const [name,r] of [['甲',2], ['汇总表',3]]) {
    const sheet = book.Sheets[name];
    expect(sheet['G'+r]).toMatchObject({v:Number(unit), w:'4.14'});
    expect(sheet['G'+r].f).toBeUndefined();
    expect(sheet['H'+r]).toMatchObject({v:Number(cost), f:'D'+r+'*G'+r});
    expect(sheet['J'+r].v).toBe(Number(profit));
    expect(sheet['J'+r].v).toBeCloseTo(sheet['E'+r].v - sheet['H'+r].v - sheet['I'+r].v,12);
    expect(sheet['H'+(r+1)].v).toBe(Number(cost));
    expect(sheet['J'+(r+1)].v).toBe(Number(profit));
  }
  expect(book.Sheets['汇总表'].N9.v).toBe(Number(net));
  expect(book.Sheets['代发表'].H2.v).toBe(1.4278);
  expect(book.Sheets['扣款'].D2.v).toBe(-0.0073);
});

it('multiplies a six-place weighted average before rounding the worksheet display', () => {
  const sale = { store:'甲', platformSku:'SKU-A', platformSkc:'A', quantity:1800, amount:5000 };
  const records = ['125.001', '132.345', '121.5525'].map((totalPrice, i) => ({
    recordId:String(i), quantity:100, totalPrice, amountBasis:'purchase_total',
  }));
  const products = buildReportProducts({
    ledger:{accountingMode:'weighted', warehouseRate:0.7}, salesRows:[sale], approvals:[],
    erpCosts:[{...sale, resolutionStatus:'resolved', unitCost:1.2629, selectedRecordIds:['0','1','2'], purchaseRecords:records}],
  });
  expect(products[0]).toMatchObject({unitCostExact:'1.262995', purchaseCostExact:'2273.391', profitExact:'1466.609'});
  const totalsExact = reportTotals(products, null, '0.7');
  const {bytes} = buildProfitReportWorkbook({report:{period:'2030-08', kind:'pre_deduction', totalsExact},products});
  const book = XLSX.read(bytes,{type:'array',cellNF:true});
  for (const [name, i] of [['甲',2],['汇总表',3]]) {
    const sheet = book.Sheets[name];
    expect(sheet['G'+i]).toMatchObject({t:'n', v:1.262995, w:'1.26', z:'0.00'});
    expect(sheet['H'+i]).toMatchObject({v:2273.391, w:'2273.39', f:'D'+i+'*G'+i});
    expect(sheet['J'+i]).toMatchObject({v:1466.609, w:'1466.61'});
  }
});

it('reconciles thirds to the cent across SKUs, page projections and the Excel file in either mode', () => {
  const salesRows = [1, 2].map((_, i) => ({ store:'甲', platformSku:'SKU'+i, platformSkc:'SKC', quantity:1, amount:2 }));
  const erpCosts = [1, 2].map((amount, i) => {
    const purchase = { recordId:'P', quantity:3, unitPrice:amount/3, totalPrice:amount, amountBasis:'purchase_total' };
    return {id:'C'+i, ...salesRows[i], unitCost:amount/3, resolutionStatus:'resolved', selectedRecordIds:['P'], purchaseRecords:[purchase]};
  });
  for (const [accountingMode, cost, profit] of [['weighted','1','3'],['historical_lowest','1','3']]) {
    const input = {ledger:{accountingMode,warehouseRate:0}, salesRows, erpCosts:erpCosts.map(row => ({...row,accountingMode})), approvals:[]};
    const products = buildReportProducts(input);
    const preview = buildReportProducts({...input, erpCosts:input.erpCosts.map(row => profitCostFields(row, null))});
    const totals = reportTotals(products, null, '0');
    expect(totals).toMatchObject({purchaseCostExact:cost,profitExact:profit});
    expect(summarizeProfitRows(preview.map(legacyReportLine)).exactTotals).toMatchObject({purchaseCost:cost,profit});
    const result = buildProfitReportWorkbook({report:{accountingMode, ledgerPeriod:'2026-10',kind:'pre_deduction',totalsExact:totals},products});
    const sheet = XLSX.read(result.bytes,{type:'array'}).Sheets['甲'];
    expect(sheet.G2).toMatchObject({ v:1/3, w:'0.33' });
    expect(sheet.H2).toMatchObject({v:sheet.G2.v, f:'D2*G2'});
    expect(sheet.J2.v).toBeCloseTo(2 - sheet.H2.v, 14);
    expect(groupProfitRowsBySkc(preview.map(legacyReportLine))[0]).toMatchObject({ profitExact:profit, purchaseCostExact:cost });
    expect(sheet.H4.v).toBe(Number(cost));
    expect(sheet.J4.v).toBe(Number(profit));
    expect(sheet.G2.f).toBe('1/3');
    const dated = salesRows.map((row, i) => ({ ...row, sourceAddedDate: '2026-10-0' + (i + 1) }));
    const analysis = buildSalesProfitAnalysis({
      ledger: { ...input.ledger, period: '2026-10' }, identities: dated, rows: dated, groups: groupReportSales(dated),
      costs: input.erpCosts.map(row => ({ ...profitCostFields(row, null), checkedPeriod: costEvaluationPeriod({ accountingMode, period: '2026-10' }), withinPeriod: true })), approvals: [],
    });
    expect(analysis.month.total).toMatchObject({ purchaseCostExact: cost, profitExact: profit });
    expect(combinedProfit(Object.values(analysis.days).map(day => day.total))).toBe(profit);
    const detail = withDetailProfit(aggregatePeriodSalesDetails(dated, { period:'2026-10' }), analysis);
    expect(detail.stores[0].breakdown).toMatchObject({ earningExact:profit, lossExact:'0', earned:2, pending:0 });
    expect(combinedProfit(detail.stores[0].skuRows)).toBe(totals.profitExact);
  }
});
