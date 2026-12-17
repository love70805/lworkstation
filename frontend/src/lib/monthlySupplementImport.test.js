import { expect,it } from "vitest";
import * as XLSX from "xlsx";
import { readSupplementWorkbook } from "./monthlySupplementImport";
import { inspectSupplementSource, suggestSupplementMapping } from "../domain/monthlySupplements";
import { dispatchSourcePeriods } from "../domain/dispatchPeriods";
import { dispatchReceiptReview } from "../domain/dispatchReceiptReview";
it('preserves actual source coordinates for a non-A1 XLSX range',async()=>{
 const sheet={B5:{t:'s',v:'姓名'},C5:{t:'s',v:'数量'},B6:{t:'s',v:'测试人员'},C6:{t:'n',v:3},'!ref':'B5:C6'};
 const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,'来源');
 const buffer=XLSX.write(book,{type:'array',bookType:'xlsx'});
 const sources=await readSupplementWorkbook({name:'synthetic.xlsx',arrayBuffer:async()=>buffer},'dispatch');
 expect(sources[0].headerRow).toBe(5);
 const result=inspectSupplementSource(sources[0],{kind:'dispatch',headerRow:5,ownerMarker:'测试人员'});
 expect(result.rows).toMatchObject([{sourceRow:6,quantityExact:'3',sourceSheet:'来源'}]);
});
it('uses physical starting CSV line numbers despite embedded newlines and blank records',async()=>{
 const bytes=new TextEncoder().encode('姓名,数量\n"测试\n人员",3\n\n测试人员,4');
 const [source]=await readSupplementWorkbook({name:'synthetic.csv',arrayBuffer:async()=>bytes.buffer},'dispatch');
 const result=inspectSupplementSource(source,{kind:'dispatch',headerRow:1,includeAll:true});
 expect(result.rows.map(row=>row.sourceRow)).toEqual([2,5]);
 expect(source.sourceFormat).toBe('csv');expect(source.recordRows).toEqual([1,2,3,4]);
 expect(result.rows.map(row=>row.recordRow)).toEqual([2,4]);
});
it('locates blank and invalid quantities by CSV record row without changing physical source identity',async()=>{
 const bytes=new TextEncoder().encode('登记人,订单号,数量,备注\r\n甲人,O1,2,"多行\r\n备注"\r\n,O2, ,\r\n,O3,abc,');
 const [source]=await readSupplementWorkbook({name:'synthetic.csv',arrayBuffer:async()=>bytes.buffer},'dispatch');
 const result=inspectSupplementSource(source,{kind:'dispatch',headerRow:1,ownerMarker:'甲人'});
 expect(result.ignored).toMatchObject([{reason:'missing_quantity',sourceRow:4,recordRow:3,businessId:'O2'}]);
 expect(result.errors).toMatchObject([{sourceRow:5,recordRow:4,businessId:'O3'}]);
 expect(result.rows).toMatchObject([{sourceRow:2,recordRow:2,quantityExact:'2'}]);
});
it('skips empty and 无 sheets and preserves explicit vertical merge origins',async()=>{
 const book=XLSX.utils.book_new();
 const sheet=XLSX.utils.aoa_to_sheet([['日期','登记人','店铺','SKC','订单号','sku数量','1688订单号'],['8/1','人员','甲','S','O1',2,'P'],['','','','','O2',3,'']]);
 sheet['!merges']=[{s:{r:1,c:1},e:{r:2,c:1}},{s:{r:1,c:3},e:{r:2,c:3}},{s:{r:1,c:6},e:{r:2,c:6}}];
 XLSX.utils.book_append_sheet(book,sheet,'甲');XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['无']]),'空');
 const bytes=XLSX.write(book,{type:'array',bookType:'xlsx'});
 const sources=await readSupplementWorkbook({name:'synthetic.xlsx',arrayBuffer:async()=>bytes},'dispatch');
 expect(sources).toHaveLength(1);
 const result=inspectSupplementSource(sources[0],{kind:'dispatch',ownerMarker:'人员'});
 expect(result.rows[1]).toMatchObject({platformSkc:'S',order1688:'P',quantityExact:'3',mergedFrom:{owner:2,platformSkc:2,order1688:2}});
});
it('reads a shared XLSX purchase merge across SKCs and leaves out-of-range blanks missing',async()=>{
 const anchor='0016371098004076071',next='3316977048023011698';
 const book=XLSX.utils.book_new();
 const sheet=XLSX.utils.aoa_to_sheet([
  ['日期','登记人','店铺','SKC','订单号','sku数量','1688订单号'],
  ['8/1','人员','甲','S1','EMPTY','',anchor],
  ['','','','S2','O1',15,''],
  ['','','','S3','O2',10,''],
  ['','','','S3','OUTSIDE',0,''],
  ['','','','S4','NEW',2,next],
  ['','','','S4','OUTSIDE-NEW',1,''],
 ]);
 sheet['!merges']=[{s:{r:1,c:1},e:{r:6,c:1}},{s:{r:1,c:6},e:{r:3,c:6}}];
 XLSX.utils.book_append_sheet(book,sheet,'甲');
 XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['登记人','店铺','SKC','订单号','数量','1688单号'],['人员','甲','S3','OTHER-SHEET',1,'']]),'乙');
 const bytes=XLSX.write(book,{type:'array',bookType:'xlsx'});
 const sources=await readSupplementWorkbook({name:'shared.xlsx',arrayBuffer:async()=>bytes},'dispatch');
 const result=inspectSupplementSource(sources[0],{kind:'dispatch',includeAll:true});
 expect(result.errors).toEqual([]);
 expect(result.rows.map(row=>[row.businessId,row.platformSkc,row.order1688,row.quantityExact])).toEqual([
  ['O1','S2',anchor,'15'],['O2','S3',anchor,'10'],['OUTSIDE','S3','','0'],['NEW','S4',next,'2'],['OUTSIDE-NEW','S4','','1'],
 ]);
 expect(result.rows[0].mergedFrom.order1688).toBe(2);expect(result.rows[1].mergedFrom.order1688).toBe(2);
 expect(result.rows[2].inheritedIdentifiers.order1688).toBeUndefined();
 expect(inspectSupplementSource(sources[1],{kind:'dispatch',includeAll:true}).rows[0].order1688).toBe('');
 const roundTrip=XLSX.read(bytes,{type:'array'});
 expect(roundTrip.Sheets['甲'].G2).toMatchObject({t:'s',v:anchor});
});
it('uses individual SHEIN receipts across merged purchase orders, keeping zero and skipping missing receipts', async () => {
  const headers = ['完成日期','店铺','登记人','订单号','SKC 数量（件）','数量总计','SHEIN 发货件数',
    'SHEIN 收货件数','SHEIN 次品件数','Ｓｈｅｉｎ 入 仓 件数','SHEIN 入库时间'];
  const sheet = XLSX.utils.aoa_to_sheet([['导出记录'], headers,
    ['2026-04-30','样例SH42','登记甲','P1',10,16,10,10,1,8,'2026-05-02'],
    [null,null,null,'P2',4,null,4,4,0,0],
    [null,null,null,'P3',2,null,2,2,0,null],
    ['2026-04-30','样例SH43','登记甲','P4',2,2,2,2,0,'3'],
    ['2026-05-01','样例SH42','登记甲','P5',7,7,7,7,0,7],
    ['2026-04-30','样例SH42','登记乙','P6',9,9,9,9,0,9]]);
  sheet['!merges'] = [0,1,2,5].map(c => ({s:{r:2,c},e:{r:4,c}}));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, '已完成采购代发');
  const bytes = XLSX.write(book, {type:'array',bookType:'xlsx'});
  const [source] = await readSupplementWorkbook({name:'导出.xlsx',arrayBuffer:async()=>bytes}, 'dispatch');
  expect(source.headerRow).toBe(2);
  source.mapping = suggestSupplementMapping(source.cells[1]);
  expect(source.mapping).toMatchObject({date:'0',quantity:'9'});
  const scope = dispatchSourcePeriods(source, '2026-04');
  const parsed = inspectSupplementSource(source,{kind:'dispatch', headerRow:2, mapping:source.mapping, ownerMarker:'登记甲',
    stores:['42店'],periodScope:{...scope,selected:new Set(['2026-04'])}});
  expect(parsed.errors).toEqual([]);
  expect(parsed.rows).toMatchObject([
    {sourceRow:3, store:'42店', quantityExact:'8', dispatchDate:'2026-04-30', quantityColumn:10},
    {sourceRow:4, store:'42店', quantityExact:'0', dispatchDateSourceRow:3},
    {sourceRow:6, store:'43', sourceOnlyStore:true, quantityExact:'3', quantityFromText:true}]);
  expect(parsed.ignored).toMatchObject([{sourceRow:5,businessId:'P3',reason:'missing_quantity'},{sourceRow:8,reason:'owner_excluded'}]);
  const review=dispatchReceiptReview(source,parsed.rows,parsed.ignored);
  expect(review).toMatchObject({quantity:'11',count:3,changed:3,delta:'-5',missing:1,zero:1,blankDates:2});
  expect(review.issues.map(issue=>issue.row.businessId)).toEqual(['P1','P2','P3','P4']);
  const dated={...source,merges:[...source.merges,{s:{r:2,c:10},e:{r:3,c:10}}]};
  expect(dispatchReceiptReview(dated,parsed.rows,parsed.ignored).blankDates).toBe(1);
  expect(dispatchReceiptReview(source,parsed.rows.slice(2),parsed.ignored)).toMatchObject({count:1,changed:1,delta:'1',missing:1});
});
it('detects completed-purchase detail quantities beside order totals and splits merged and serial dates by month', async () => {
  const headers = ['数量总计', '完成日期', '店铺', '登记人', '订单号', 'SKC', 'ＳＫＣ 数量（件）', '1688订单号', '1688整单实付'];
  const aprilEnd = (Date.UTC(2026, 3, 30) - Date.UTC(1899, 11, 30)) / 86400000;
  const purchaseId = '0010000000000000012';
  const sheet = XLSX.utils.aoa_to_sheet([['采购记录'], headers,
    [9, aprilEnd, '样例SH42', '登记甲', 'P1', 'S1', 4, purchaseId, 108],
    [null, null, null, null, 'P1', 'S2', 5],
    [7, aprilEnd + 1, 42, '登记甲', 'P2', 'S3', 7, '0010000000000000013', 70]]);
  sheet.B3.z = 'yyyy-mm-dd';
  sheet['!merges'] = [0, 1, 2, 3, 7, 8].map(c => ({s:{r:2,c}, e:{r:3,c}}));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, '采购明细');
  const bytes = XLSX.write(book, {type:'array',bookType:'xlsx'});
  const [source] = await readSupplementWorkbook({name:'采购.xlsx',arrayBuffer:async()=>bytes}, 'dispatch');
  expect(source.headerRow).toBe(2);
  source.mapping = suggestSupplementMapping(source.cells[source.headerRow - 1]);
  expect(source.mapping).toMatchObject({date:'1', quantity:'6', amount:'-1'});
  const scope = dispatchSourcePeriods(source, '2026-04');
  expect(scope.periods).toEqual(['2026-04','2026-05']);
  const preview = month => inspectSupplementSource(source, {kind:'dispatch', headerRow:source.headerRow,
    mapping:source.mapping, ownerMarker:'登记甲', stores:['42店'], periodScope:{...scope, selected:new Set([month])}});
  expect(preview('2026-04').rows).toMatchObject([
    {sourceRow:3, store:'42店', platformSkc:'S1', quantityExact:'4', order1688:purchaseId, dispatchDate:'2026-04-30'},
    {sourceRow:4, store:'42店', platformSkc:'S2', quantityExact:'5', order1688:purchaseId, dispatchDateSourceRow:3}]);
  expect(preview('2026-05').rows).toMatchObject([{sourceRow:5, store:'42店', quantityExact:'7', dispatchDate:'2026-05-01'}]);
});
