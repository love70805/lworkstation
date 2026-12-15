import { expect,it } from "vitest";
import * as XLSX from "xlsx";
import { writeFileSync,mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildProfitReportWorkbook } from "./profitReportWorkbook";
import { REPORT_FORMULA_VERSION, REPORT_TEMPLATE_VERSION, displayMoney, reportTotals } from "../domain/profitReports";

const products=Array.from({length:6},(_,i)=>({lineKind:'product',store:i<3?'合成甲店':'合成乙店',platformSkc:`SKC-${i}`,groupSkc:`SKC-${i}`,platformSku:`000000000000000000${i}`,attribute:'合成属性',quantityExact:'2',revenueExact:'20.009',orderNumber:'12345678901234567890',unitCostExact:'0.009999',purchaseCostExact:'0.019998',warehouseCostExact:'1.4',profitExact:'18.589002'}));
const dispatchRows=[{lineKind:'dispatch',platformSkc:'SKC-0',businessId:'00001234567890123456',quantityExact:'200',order1688:'12345678901234567890'}];
const deductionRows=[{lineKind:'deduction',store:'合成甲店',businessId:'0000000000000001',platformSkc:'SKC-0',supplierNumber:'TEST',signedAmountExact:'0.0099'},{lineKind:'deduction',store:'合成乙店',businessId:'0000000000000002',platformSkc:'SKC-1',supplierNumber:'TEST',signedAmountExact:'-0.002'}];
it('writes full numeric product and signed deduction amounts',()=>{
 const rows=[{...products[0],unitCostExact:'13.4567',purchaseCostExact:'26.9134',revenueExact:'123.4567',warehouseCostExact:'0.6789',profitExact:'-2.3456'},{...products[1],profitExact:'-2.3456'}];
 const report={kind:'financial',period:'2026-08',revision:1,totalsExact:reportTotals(rows,'1234','0.7',[{...deductionRows[0],signedAmountExact:'-2.3456'}])};
 const book=XLSX.read(buildProfitReportWorkbook({report,products:rows,dispatchRows,deductionRows:[{...deductionRows[0],signedAmountExact:'-2.3456'}]}).bytes,{type:'array',cellStyles:true});
 const sheet=book.Sheets['合成甲店'];
 expect(XLSX.utils.sheet_to_json(sheet,{header:1})[0]).toEqual(['SKC','SKU','属性','件数','销售额','1688单号','单件平均成本','总件数成本','仓储成本','利润']);
 for(const [address,value] of Object.entries({E2:123.4567,G2:13.4567,H2:26.9134,I2:0.6789,J2:-2.3456,J4:-4.6912}))expect(sheet[address]).toMatchObject({t:'n',v:value,z:/^[GHJ]/.test(address) ? '0.00' : '0.00##'});
 expect(sheet.G2.w).toBe('13.46');expect(sheet.H2.w).toBe('26.91');
 expect(book.Sheets['代发表'].G1.v).toBe('汇总数量');expect(book.Sheets['代发表'].H1.v).toBe('总价');expect(book.Sheets['代发表'].H2).toMatchObject({t:'n',v:863.8,w:'863.80'});
 expect(book.Sheets['扣款'].D2).toMatchObject({t:'n',v:-2.3456,w:'-2.35',z:'0.00'});
 expect(book.Sheets['汇总表']['!merges'][0].e.c).toBe(9);
});
it('displays cents after summing the full signed amounts across every deduction and net-profit section',()=>{
 const items=[{...products[0],profitExact:'100'}];
 const deductions=['1.239','-0.414545454545455','1.006','1.006'].map((signedAmountExact,i)=>({
   ...deductionRows[0],businessId:'D'+i,signedAmountExact,
 }));
 const totals=reportTotals(items,null,'0.7',deductions);
 const result=buildProfitReportWorkbook({report:{kind:'financial',period:'2026-11',totalsExact:totals},products:items,deductionRows:deductions});
 const book=XLSX.read(result.bytes,{type:'array',cellStyles:true});
 const detail=book.Sheets['扣款'], shop=book.Sheets[items[0].store], summary=book.Sheets['汇总表'];
 expect(detail.D2).toMatchObject({t:'n',v:1.239,w:'1.24'});
 expect(detail.D3).toMatchObject({t:'n',v:-0.414545454545455,w:'-0.41'});
 expect(detail.D4.w).toBe('1.01');expect(detail.D5.w).toBe('1.01');
 const summaryValue=(column,label,target)=>{
   const key=Object.keys(summary).find(key=>key.startsWith(column)&&summary[key].v===label);
   return summary[target+key.slice(column.length)];
 };
 const deduction={t:'n',v:Number(totals.deductionExact),z:'0.00',w:'2.84'};
 const net={t:'n',v:Number(totals.profitExact),z:'0.00',w:'97.16'};
 for(const cell of [detail.G2,detail.G3,shop.J4,summaryValue('A','扣款','J'),summaryValue('L','扣款','N')])expect(cell).toMatchObject(deduction);
 for(const cell of [shop.J5,summaryValue('A','扣后利润','J'),summaryValue('L','扣后利润合计','N')])expect(cell).toMatchObject(net);
 expect(new TextDecoder().decode(result.bytes)).toContain('<v>-0.414545454545455</v>');
});
it.each(['pre_deduction','financial'])('writes readable %s workbook with textual IDs, dynamic sheets and approved report layout',kind=>{
 const report={kind,period:'2026-08',revision:1,totalsExact:reportTotals(products,'200','0.7',kind==='financial'?deductionRows:[])};
 const result=buildProfitReportWorkbook({report,products,dispatchRows,deductionRows});
 const book=XLSX.read(result.bytes,{type:'array',cellStyles:true});
 const packageXml=new TextDecoder().decode(result.bytes);
 const styles=packageXml.match(/<cellXfs[^>]*>(.*?)<\/cellXfs>/s)[1];
 expect(styles.split('/>')[0]).toContain('fillId="0"');
 expect(styles.split('/>')[0]).toContain('fontId="0"');
 expect(book.Sheets['合成甲店'].B5.s.fgColor.rgb).toBe('EBEEF5');
 expect(book.Sheets['汇总表'].K6).toBeUndefined();
 expect(book.SheetNames).toEqual(['汇总表','合成甲店','合成乙店','代发表',...(kind==='financial'?['扣款']:[])]);
 expect(book.Sheets['合成甲店'].B2).toMatchObject({t:'s',v:products[0].platformSku});
 expect(book.Sheets['合成甲店'].F2).toMatchObject({t:'s',v:products[0].orderNumber,z:'@'});
 expect(book.Sheets['汇总表']['!merges']).toHaveLength(2);
 const rows=XLSX.utils.sheet_to_json(book.Sheets['合成甲店'],{header:1});
 if(kind==='financial'){expect(rows.at(-2)[0]).toBe('扣款');expect(rows.at(-1)[0]).toBe('扣后利润');expect(book.Sheets['扣款'].D3.v).toBe(-0.002);}else expect(rows.flat()).not.toContain('扣款');
 if(process.env.REPORT_QA_DIR){mkdirSync(process.env.REPORT_QA_DIR,{recursive:true});writeFileSync(join(process.env.REPORT_QA_DIR,result.fileName),result.bytes);}
});
it('puts each store’s signed deduction and net profit under its summary block and reconciles the monthly total', () => {
 const items = [8, -5, 20].map((amount, index) => ({
   ...products[index], store: '示例店' + index, profitExact: String(amount),
 }));
 const deductions = [12, -2.25, 0].map((amount, index) => ({
   ...deductionRows[0], store: items[index].store, signedAmountExact: String(amount),
 }));
 const totals = reportTotals(items, '10', '0.7', deductions);
 const {bytes} = buildProfitReportWorkbook({report:{period:'2026-10',kind:'financial',totalsExact:totals},products:items,deductionRows:deductions});
 const book = XLSX.read(bytes,{type:'array',cellStyles:true,bookFiles:true});
 const groupRows = XLSX.utils.sheet_to_json(book.Sheets['汇总表'], {header:1});
 const amounts = totals.stores.map(store => {
   const start = groupRows.findIndex(row => row[0] === store.store + ' 小计');
   expect(start).toBeGreaterThan(0);
   const deduction = groupRows[start + 1], net = groupRows[start + 2];
   expect([deduction[0],deduction[9],net[0],net[9]]).toEqual(['扣款',Number(store.deductionExact),'扣后利润',Number(store.financialProfitExact)]);
   const tab = XLSX.utils.sheet_to_json(book.Sheets[store.store],{header:1});
   expect(tab.at(-2)[9]).toBe(deduction[9]);
   expect(tab.at(-1)[9]).toBe(net[9]);
   return net[9];
 });
 expect(amounts).toEqual([-4,-2.75,20]);
 expect(amounts.reduce((sum, n) => sum+n, 0) + Number(totals.dispatchAmountExact)).toBe(Number(totals.profitExact));
 const xml = new TextDecoder().decode(bytes);
 const fonts = xml.match(/<fonts\b[^>]*>([\s\S]*?)<\/fonts>/)[1].match(/<font>[\s\S]*?<\/font>/g);
 for (const id of [3, 4, 6, 7]) expect(fonts[id]).toContain('rgb="FFC00000"');
});

it('sorts deductions by numeric store name, keeping source order and exact product totals', () => {
 const items = ['店10','店2'].map((store,i)=>({...products[i],store}));
 const deductions = ['店10','店2','店10','店2'].map((store,i)=>({...deductionRows[0], store, businessId:'D'+i}));
 const totalsExact = reportTotals(items,null,'0.7',deductions);
 const report = {kind:'financial',period:'2026-08',revision:1,totalsExact};
 const {bytes} = buildProfitReportWorkbook({report,products:items,deductionRows:deductions});
 const book = XLSX.read(bytes,{type:'array'});
 const rows = XLSX.utils.sheet_to_json(book.Sheets['扣款'],{header:1});
 expect(rows.slice(1).map(row=>row[0])).toEqual(['D1','D3','D0','D2']);
 expect([rows[1][5],rows[2][5]]).toEqual(['店2','店10']);
 const total = XLSX.utils.sheet_to_json(book.Sheets['汇总表'],{header:1}).find(row=>row[0]==='商品总计');
 expect([total[3],total[4],total[7],total[8],total[9]]).toEqual([4,40.018,0.039996,2.8,37.178004]);
});
it('handles colliding, reserved and long store names without losing any store',()=>{
 const rows=['汇总表','a/b','a:b','A:B','很长'.repeat(20)].map((store,i)=>({...products[0],store,platformSku:`S${i}`}));
 const workbook=buildProfitReportWorkbook({report:{kind:'pre_deduction',period:'2026-08',revision:1,totalsExact:reportTotals(rows,'0','0')},products:rows});
 const book=XLSX.read(workbook.bytes,{type:'array'});expect(new Set(book.SheetNames.map(name=>name.toLowerCase())).size).toBe(7);expect(book.SheetNames.every(name=>name.length<=31&&!/[\[\]:*?/\\]/.test(name))).toBe(true);
});
it.each(['pre_deduction','financial'])("exports one text order per SKU without a purchase worksheet in %s", kind => {
 const rows=products.map(row=>({...row,costResolutionVersion:"latest-three-mixed-evidence"}));
 rows[0].costPurchaseRecords=[
  {recordId:"B1",purchaseDate:"2026-08-31",purchaseOrderNo:"00000000000000000123",quantity:2,unitPrice:4},
  {recordId:"A2",purchaseDate:"2026-08-30",order1688:"12345678901234567890",purchaseOrderNo:"00002",quantity:3,unitPrice:5},
  {recordId:"B3",purchaseDate:"2026-08-29",purchaseOrderNo:"00003",quantity:4,unitPrice:6},
 ];
 rows[1].costPurchaseRecords=[{recordId:"NO-ID",order1688:" "},{recordId:"BOTH",order1688:"000123456789012345678901234",purchaseOrderNo:"00002"}];
 rows[2].orderNumber="0000123 / 9999999999999999999999";
 rows[3].orderNumber="PO/2026/000004";
 rows[4].costSource="manual_override";rows[4].costPurchaseRecords=[];
 rows[5].costPurchaseRecords=[{recordId:"BLANK",order1688:" ",purchaseOrderNo:"",purchaseOrderId:null}];
 const expected=["00000000000000000123","000123456789012345678901234","0000123","PO/2026/000004","",""];
 const report={kind,period:"2026-08",revision:1,formulaVersion:REPORT_FORMULA_VERSION,totalsExact:reportTotals(rows,"200","0.7",kind==='financial'?deductionRows:[])};
 const before=structuredClone({rows,report,dispatchRows,deductionRows});
 const result=buildProfitReportWorkbook({report,products:rows,dispatchRows,deductionRows});
 const book=XLSX.read(result.bytes,{type:"array",cellStyles:true});
 expect(book.SheetNames).toEqual(['汇总表','合成甲店','合成乙店','代发表',...(kind==='financial'?['扣款']:[])]);
 expect(new TextDecoder().decode(result.bytes)).not.toContain('name="核算采购"');
 expect(result.templateVersion).toBe(REPORT_TEMPLATE_VERSION);
 expect(result.templateVersion).toBe("profit-zebra@25-cost-display");
 const summaryRows=XLSX.utils.sheet_to_json(book.Sheets["汇总表"],{header:1});
 rows.forEach((row,index)=>{
  const summary=summaryRows.find(cells=>cells[1]===row.platformSku);
  expect(summary[5]).toBe(expected[index]);
  const storeSheet=book.Sheets[row.store];
  const storeRows=XLSX.utils.sheet_to_json(storeSheet,{header:1});
  const storeRowIndex=storeRows.findIndex(cells=>cells[1]===row.platformSku)+1;
  expect(storeSheet[`F${storeRowIndex}`]).toMatchObject({t:'s',v:expected[index],z:'@'});
  expect(storeSheet[`E${storeRowIndex}`].v).toBe(Number(displayMoney(row.revenueExact)));
  expect(storeSheet[`G${storeRowIndex}`].v).toBe(Number(displayMoney(row.unitCostExact)));
  expect(storeSheet[`H${storeRowIndex}`].v).toBe(Number(displayMoney(row.purchaseCostExact)));
  expect(storeSheet[`J${storeRowIndex}`].v).toBe(Number(displayMoney(row.profitExact)));
 });
 expect({rows,report,dispatchRows,deductionRows}).toEqual(before);
 if(process.env.REPORT_QA_DIR){mkdirSync(process.env.REPORT_QA_DIR,{recursive:true});writeFileSync(join(process.env.REPORT_QA_DIR,result.fileName),result.bytes);}
});
