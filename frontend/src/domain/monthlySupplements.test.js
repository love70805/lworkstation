import {expect,it} from 'vitest';
import {inspectSupplementSource,normalizeSupplementCandidate,suggestSupplementMapping,suggestSupplementStore,suggestDeductionStore,supplementRowIdentity,supplementRowLabel,SUPPLEMENT_PARSER_VERSION,DEDUCTION_STORE_RULE} from './monthlySupplements';
const headers=['日期','登记人','店铺','skc','订单号','sku数量','特殊情况','1688订单号','网供名字',''];
const source=cells=>({fileHash:'HASH',fileName:'synthetic.csv',sheetName:'CSV',headerRow:1,cells:[headers,...cells]});
const context={ledger:{id:'L',workspaceId:'W',period:'2026-08'},stores:['甲']};
const candidate=(kind,rows,extra={})=>normalizeSupplementCandidate({kind,ledgerId:'L',workspaceId:'W',period:'2026-08',mode:'files',rows,...extra},context);
it('excludes deduction footers in identifier columns while retaining rows with summary words in a note or order number',()=>{
 const cells=[
  ['序号','补扣款单号','供方货号','扣款金额','备注'],
  [1,'D-1','A',5,'合计'],
  [2,'','A',4,'合计：补发运费'],
  [3,'合计-03','B',3,''],
  [4,'','','2','合计'],
  ['',' 合计： ','',14,''],
  ['小计','','',14,''],
  ['','','总计',14,''],
  ['合计：本月扣款','','',14,''],
  ['小计 2 笔','','',14,''],
  ['','合计：本页','',14,''],
  [5,'合计 003','B',1,''],
 ];
 const result=inspectSupplementSource({cells,sheetName:'甲'},{kind:'deduction',stores:['甲'],includeAll:true});
 expect(result.errors).toEqual([]);
 expect(result.rows.map(row=>row.sourceRow)).toEqual([2,3,4,5,12]);
 expect(result.ignored.map(row=>[row.sourceRow,row.reason])).toEqual([6,7,8,9,10,11].map(sourceRow=>[sourceRow,'total']));
});
it('filters the merged registrant rows in source order after columns move and supported headers are renamed',()=>{
 const input={fileHash:'MOVED',fileName:'synthetic.xlsx',sheetName:'原表 ',sourceFormat:'xlsx',headerRow:1,
  cells:[['平台SKC','订单号','件数','姓名','1688订单号','店铺号'],['SH900000000000000001','ORDER-1',2,'合成登记人','9000000000000000001','甲'],['','ORDER-2',3,'','',''],['OTHER','ORDER-3',9,'其他登记人','9000000000000000002','甲']],
  merges:[0,3,4,5].map(c=>({s:{r:1,c},e:{r:2,c}}))};
 const parsed=inspectSupplementSource(input,{kind:'dispatch',headerRow:1,ownerMarker:'合成登记人'});
 expect(parsed.errors).toEqual([]);
 expect(parsed.rows.map(row=>[row.businessId,row.sourceRow,row.quantityExact])).toEqual([['ORDER-1',2,'2'],['ORDER-2',3,'3']]);
 expect(parsed.rows[1]).toMatchObject({platformSkc:'SH900000000000000001',store:'甲',order1688:'9000000000000000001',mergedFrom:{owner:2,platformSkc:2,store:2,order1688:2}});
});
it('suggests only a unique same-number store alias without removing supplier/channel prefixes',()=>{
 expect(suggestSupplementStore('901',['901店','20店'])).toBe('901店');
 expect(suggestSupplementStore('sh20',['20店'])).toBe('');
 expect(suggestSupplementStore('901',['901店',' 901店 '])).toBe('');
 expect(suggestSupplementStore('901',['901','901店'])).toBe('901');
 const s={fileHash:'F',fileName:'test.xlsx',sheetName:'901',cells:[['店铺','货号','扣款金额'],['901','C',1]]};
 expect(inspectSupplementSource(s,{kind:'deduction',ownerMarker:'C',stores:['901店']}).rows[0]).toMatchObject({store:'901店',originalStore:'901'});
});
it('matches trimmed registrant names exactly and retains all remarks and source quantities',()=>{
 const result=inspectSupplementSource(source([
  ['8/1',' 李一 ','甲','SKC','00001',2,'不发','00000000000000000001','供方','退款备注'],
  ['','','','','00002',3,'引流','','','尾列备注'],
  ['8/1','李一一','甲','OTHER','00003',10,'退款'],
 ]),{kind:'dispatch',ownerMarker:'李一'});
 expect(result.errors).toEqual([]);expect(result.rows).toHaveLength(2);
 expect(result.rows[1]).toMatchObject({ownerMarker:'李一',store:'甲',platformSkc:'SKC',order1688:'00000000000000000001',inheritedFrom:2,inheritedIdentifiers:{platformSkc:2,order1688:2},quantityExact:'3'});
 expect(result.rows[1].remarks.map(row=>row.value)).toEqual(['引流','尾列备注']);
 expect(candidate('dispatch',result.rows,{adoptedQuantityExact:'99'}).adoptedQuantityExact).toBe('5');
});
it.each([
  [['示例sh42', 42], ['42店'], ['42店', '42店']],
  [['示例sh42', 42], ['示例SH42'], ['示例SH42', '示例SH42']],
  [['示例0042', '0042', 42], ['0042店', '42店'], ['0042店', '0042店', '42店']],
  [['甲SH42', 42], ['甲SH42', '乙42'], ['甲SH42', '42']],
  [['甲SH42', '乙42'], ['42店'], ['甲SH42', '乙42']],
  [['甲SH42', '乙42'], ['甲SH42'], ['甲SH42', '乙42']],
  [[42, '42店', '甲SH42'], ['42', '42店'], ['42', '42店', '甲SH42']],
])('resolves completed-purchase store labels %j against %j without guessing', (labels, stores, expected) => {
  const cells = [['完成日期', '店铺', '登记人', '订单号', 'SKC', 'SKC 数量（件）', '1688订单号'],
    ...labels.map((label, index) => ['8/1', label, '甲人', 'O' + index, 'S', 1, 'P' + index])];
  const result = inspectSupplementSource({...source([]), cells}, {kind:'dispatch', stores, includeAll:true});
  expect(result.rows.map(row => row.store)).toEqual(expected);
  expect(result.rows.map(row => row.originalStore)).toEqual(labels.map(String));
  if (expected.some(store => !stores.includes(store))) {
    expect(() => normalizeSupplementCandidate({kind:'dispatch', ledgerId:'L', workspaceId:'W',
      period:'2026-08', rows:result.rows}, {...context, stores})).toThrow('无法唯一对应');
  }
});
const receiptHeaders = ['完成日期','登记人','店铺','订单号','SKC 数量（件）','数量总计','SHEIN 发货件数','SHEIN 入库件数'];
it('prefers an exact receipt header only on completed purchase exports and requires a choice for ambiguous columns', () => {
  expect(suggestSupplementMapping(receiptHeaders).quantity).toBe('7');
  expect(suggestSupplementMapping(receiptHeaders,'deduction').quantity).toBe('4');
  expect(suggestSupplementMapping(['登记人','数量','SHEIN 入库件数']).quantity).toBe('1');
  expect(suggestSupplementMapping(receiptHeaders.slice(0,6)).quantity).toBe('4');
  expect(suggestSupplementMapping(receiptHeaders.slice(0,7)).quantity).toBe('-1');
  expect(suggestSupplementMapping([...receiptHeaders,' SHEIN 入仓件数 ']).quantity).toBe('-1');
  const cells = [[...receiptHeaders,'SHEIN 入仓件数'], ['8/1','甲人','样例SH42','O1',8,8,8,6,4]];
  const options = {kind:'dispatch',stores:['42店'],includeAll:true};
  expect(() => inspectSupplementSource({...source([]),cells},options)).toThrow('未识别数量列');
  const mapping = {...suggestSupplementMapping(cells[0]),quantity:'8'};
  expect(inspectSupplementSource({...source([]),cells},{...options,mapping}).rows[0])
    .toMatchObject({store:'42店',quantityExact:'4',quantityColumn:9});
});
it('never replaces invalid, missing or zero receipts with purchase quantities, and rejects ambiguous store numbers', () => {
  const cells = [receiptHeaders,...['',0,'0',-2,3.5,'错误'].map((qty,i) => ['8/1','甲人',i?'甲SH43':'乙SH43','R'+i,12,12,12,qty])];
  const result = inspectSupplementSource({...source([]),cells}, {kind:'dispatch',includeAll:true,stores:['43']});
  expect(result.ignored).toMatchObject([{sourceRow:2, reason:'missing_quantity'}]);
  expect(result.rows.map(row=>row.quantityExact)).toEqual(['0','0']);
  expect(result.errors.map(row=>row.code)).toEqual(['quantity_invalid','quantity_invalid','quantity_invalid']);
  expect(() => candidate('dispatch',result.rows)).toThrow('同号店铺');
});
const completedStoreRows = (labels, fileHash = 'A', stores = context.stores) => inspectSupplementSource({
  ...source([]), fileHash, cells: [['完成日期', '登记人', '店铺', 'SKC 数量（件）'],
    ...labels.map(label => ['8/1', '甲人', label, 2])],
}, {kind:'dispatch', stores, includeAll:true}).rows;
it('keeps unambiguous dispatch-only stores with their original labels and leading zeros', () => {
  const rows = completedStoreRows(['样例SH0043', '0043店', 43, '独立门店', '甲']);
  const result = candidate('dispatch', rows);
  expect(result.rows.map(row => [row.store, row.originalStore])).toEqual([
    ['0043', '样例SH0043'], ['0043', '0043店'], ['43', '43'], ['独立门店', '独立门店'], ['甲', '甲'],
  ]);
  expect(result.coveredStores).toEqual(['0043', '43', '独立门店', '甲']);
  expect(result.adoptedQuantityExact).toBe('10');
});
it('rechecks new and retained source-only stores together and rejects ambiguous or manual assignments', () => {
  const rows = completedStoreRows(['甲SH43']);
  expect(() => candidate('dispatch', [...rows, ...completedStoreRows(['乙SH43'], 'B')])).toThrow('同号店铺');
  expect(() => candidate('dispatch', completedStoreRows(['甲SH43', '乙SH43']))).toThrow('同号店铺');
  const input = {kind:'dispatch', ledgerId:'L', workspaceId:'W', period:'2026-08', rows};
  expect(normalizeSupplementCandidate(input, {...context, stores:['43店']}).rows[0].store).toBe('43店');
  expect(() => normalizeSupplementCandidate(input, {...context, stores:['43店','43']})).toThrow('同号店铺');
  expect(() => candidate('dispatch', [{...rows[0], manual:true}])).toThrow();
  expect(() => candidate('dispatch', [{...rows[0], sourceOnlyStore:undefined}])).toThrow();
  expect(() => candidate('deduction', [{...rows[0], kind:'deduction', signedAmountExact:'1'}])).toThrow('扣款店铺');
});
it.each([
 ['sh20',['20店'],'20店'],['SH27',['27店'],'27店'],[' ｓｈ２０ ',['20店'],'20店'],
 ['901',['901店'],'901店'],['EZ627',['627店'],''],['sh20',['27店'],''],
 ['sh20',['20','20店'],''],['sh20',['sh20','20店'],'sh20'],['sh20',['sh20','SH20','20店'],''],
])('maps deduction worksheet %s only to its unique actual store', (name,stores,expected)=>{
 expect(suggestDeductionStore(name,stores)).toBe(expected);
});
it('audits source-column and worksheet aliases, preserves source-column precedence and rejects an explicitly cleared mapping',()=>{
 const s={fileHash:'F',fileName:'synthetic.xlsx',sheetName:'SH27',cells:[['货号','店铺','扣款金额','扣款单号'],['C','sh20','-0.0009','A']]};
 const result=inspectSupplementSource(s,{kind:'deduction',supplierNumbers:['C'],store:'27店',stores:['20店','27店']});
 expect(result.errors).toEqual([]);expect(result.rows[0]).toMatchObject({store:'20店',originalStore:'sh20',signedAmountExact:'-0.0009',storeMapping:{rule:DEDUCTION_STORE_RULE,input:'sh20',target:'20店',source:'source_column'}});
 const sheet={...s,sheetName:'sh20',cells:[['货号','扣款金额','扣款单号'],['C',0,'ZERO']]};
 const auto=inspectSupplementSource(sheet,{kind:'deduction',supplierNumbers:['C'],stores:['20店']});
 expect(auto.rows[0]).toMatchObject({store:'20店',originalStore:'sh20',signedAmountExact:'0',storeMapping:{source:'sheet_mapping'}});expect(auto.source.selection).toMatchObject({store:'20店',storeRule:DEDUCTION_STORE_RULE});
 expect(inspectSupplementSource(sheet,{kind:'deduction',supplierNumbers:['C'],store:'',stores:['20店']}).errors).toMatchObject([{code:'missing_store',sourceRow:2}]);
 expect(inspectSupplementSource(sheet,{kind:'deduction',supplierNumbers:['C'],store:'27店',stores:['20店','27店']}).rows[0].store).toBe('27店');
});
it('shares CSV purchase orders across SKCs while resetting at owner, date, store and blank boundaries',()=>{
 const result=inspectSupplementSource(source([
  ['8/1','甲人','甲','S1','O1',1,'','P1'],
  ['','','','','O2',1,'','P2'],
  ['','','','S2','O3',1],
  ['','','','','O4',1],
  ['8/2','','','','O5',1],
  ['8/2','甲人','甲','S3','O6',1,'','P3'],
  [],['','','','','O7',1],
  ['8/2','乙人','甲','','O8',1],
  ['','','乙','','O9',1],
 ]),{kind:'dispatch',includeAll:true});
 expect(result.errors.map(row=>row.sourceRow)).toEqual([6,9]);
 expect(result.rows.map(row=>[row.businessId,row.platformSkc,row.order1688])).toEqual([['O1','S1','P1'],['O2','S1','P2'],['O3','S2','P2'],['O4','S2','P2'],['O6','S3','P3'],['O8','',''],['O9','','']]);
});
it('keeps every CSV order and exact identifier across shared SKCs, blank quantities and new anchors',()=>{
 const shared='0016371098004076071',next='3316977048023011698';
 const result=inspectSupplementSource(source([
  ['8/1','甲人','甲','S0','NO-ANCHOR',1],
  ['','','','S1','ANCHOR','', '',shared],
  ['','','','S2','ORDER-A',15,'北转'],
  ['','','','S3','ORDER-B',10],
  ['','','','S4','ZERO',0],
  ['','','','S5','NEW',2,'',next],
  ['','','','S6','AFTER',3],
 ]),{kind:'dispatch',includeAll:true});
 expect(result.errors).toEqual([]);
 expect(result.rows.map(row=>[row.businessId,row.order1688,row.quantityExact])).toEqual([
  ['NO-ANCHOR','','1'],['ORDER-A',shared,'15'],['ORDER-B',shared,'10'],['ZERO',shared,'0'],['NEW',next,'2'],['AFTER',next,'3'],
 ]);
 expect(result.rows[1]).toMatchObject({platformSkc:'S2',inheritedIdentifiers:{order1688:3},remarks:[{value:'北转'}]});
 expect(result.rows[2]).toMatchObject({platformSkc:'S3',inheritedIdentifiers:{order1688:3}});
 expect(result.rows[5].inheritedIdentifiers.order1688).toBe(7);
 expect(result.ignored).toMatchObject([{sourceRow:3,reason:'missing_quantity'}]);
 const normalized=candidate('dispatch',result.rows);
 expect(normalized.adoptedQuantityExact).toBe('31');expect(normalized.rows).toHaveLength(6);expect(normalized.conflicts).toEqual([]);
 expect(()=>candidate('dispatch',[...result.rows,result.rows[1]])).toThrow('重复源行');
 expect(candidate('dispatch',[...result.rows,{...result.rows[1],fileHash:'OTHER'}]).conflicts).toHaveLength(1);
});
it.each(['owner','date','store','blank','header','total','separator'])('does not carry a CSV purchase anchor across a %s boundary',boundary=>{
 const rows=[['8/1','甲人','甲','S1','O1',1,'','P1']];
 const reset={owner:['','乙人','甲','S1','O2',1],date:['8/2','甲人','甲','S1','O2',1],store:['','','乙','S1','O2',1],blank:[],header:headers,total:['合计'],separator:['','','','','','','分隔']}[boundary];
 rows.push(reset,['','甲人','甲','S1','AFTER',1]);
 const result=inspectSupplementSource(source(rows),{kind:'dispatch',includeAll:true});
 expect(result.errors).toEqual([]);expect(result.rows.at(-1).order1688).toBe('');
});
it('does not infer purchase anchors from later rows or a prior source',()=>{
 const first=inspectSupplementSource(source([['8/1','甲人','甲','S','O1',1],['','','','T','O2',1,'','P']]),{kind:'dispatch',includeAll:true});
 expect(first.rows.map(row=>row.order1688)).toEqual(['','P']);
 const next=inspectSupplementSource({...source([['8/1','甲人','甲','S','O3',1]]),fileHash:'OTHER'},{kind:'dispatch',includeAll:true});
 expect(next.rows[0].order1688).toBe('');
});
it.each(['扣款金额','金额','分摊金额','运费金额','分摊后运费'])('reads %s by supplier code with exact sign and traceable classification',header=>{
 const s={...source([]),sheetName:'甲',cells:[['补扣款单号','SKC','货号',header,'分类'],['00001','S','CODE-X','-4.1525','运费']]};
 const result=inspectSupplementSource(s,{kind:'deduction',ownerMarker:'CODE-X',store:'甲'});
 expect(result.rows[0]).toMatchObject({signedAmountExact:'-4.1525',amountHeader:header,remarks:[{column:5,header:'分类',value:'运费'}]});
 expect(inspectSupplementSource(s,{kind:'deduction',ownerMarker:'X',store:'甲'}).rows).toHaveLength(0);
 expect(inspectSupplementSource(s,{kind:'deduction',ownerMarker:'X',matchMode:'contains',store:'甲'}).rows).toHaveLength(1);
});
it('selects allocated amounts before source totals without adding semantic columns twice',()=>{
 expect(suggestSupplementMapping(['金额','运费金额','扣款金额','分摊金额','分摊后运费']).amount).toBe('4');
 expect(suggestSupplementMapping(['数量','sku数量']).quantity).toBe('1');
});
it('matches an explicit normalized set exactly once and keeps case-distinct full codes and signed source positions',()=>{
 const s={fileHash:'F',fileName:'synthetic.xlsx',sheetName:'甲',cells:[['货号','扣款金额','扣款单号'],['YW-sh27-FFFV','-1.001','A'],['YW-SH27-FFFV','2.002','B'],['YW-20-FFFV','0','C'],['YW-sh27-FFFV-more','8','D']]};
 const result=inspectSupplementSource(s,{kind:'deduction',supplierNumbers:[' ＹＷ-sh27-FFFV ','YW-SH27-FFFV','YW-20-FFFV','YW-sh27-FFFV',''],ownerMarker:'FFFV',matchMode:'contains',store:'甲'});
 expect(result.errors).toEqual([]);expect(result.rows.map(row=>row.sourceRow)).toEqual([2,3,4]);expect(candidate('deduction',result.rows).signedAmountExact).toBe('1.001');
 expect(result.source.selection).toMatchObject({ownerMarker:'',supplierNumbers:['YW-20-FFFV','YW-sh27-FFFV','YW-SH27-FFFV'],matchMode:'exact'});
 expect(result.ignored).toContainEqual(expect.objectContaining({sourceRow:5,reason:'owner_excluded'}));
 expect(()=>inspectSupplementSource(s,{kind:'deduction',supplierNumbers:[],store:'甲'})).toThrow('请选择供方货号');
 expect(()=>inspectSupplementSource(s,{kind:'deduction',supplierNumbers:'FFFV',store:'甲'})).toThrow('完整货号数组');
 expect(()=>inspectSupplementSource(s,{kind:'dispatch',supplierNumbers:['FFFV']})).toThrow('扣款来源');
});
it('preserves equal legitimate allocations, rejects duplicate coordinates, and reports cross-file overlaps',()=>{
 const row={kind:'deduction',fileHash:'H',sourceSheet:'甲',sourceRow:2,store:'甲',businessId:'0001',platformSkc:'S',supplierNumber:'C',signedAmountExact:'0.899'};
 const rows=[row,{...row,sourceRow:3}];
 expect(candidate('deduction',rows).signedAmountExact).toBe('1.798');
 expect(()=>candidate('deduction',[row,row])).toThrow('重复源行');
 const review=candidate('deduction',[...rows,{...row,fileHash:'other'}]);
 expect(review.rows).toHaveLength(3);expect(review.conflicts).toHaveLength(1);
 expect(review.reviewedCrossFileConflicts).toBe(false);
});
it.each(['-1','1.5','不是数字'])('flags invalid dispatch quantity %s',value=>{
 const result=inspectSupplementSource(source([['8/1','甲人','甲','S','O',value]]),{kind:'dispatch',ownerMarker:'甲人'});
 expect(result.errors).toHaveLength(1);expect(result.rows).toHaveLength(0);
});
it.each([null,undefined,'','  ','\t\r\n'])('skips blank quantity %s after maintaining registrant and identifier context',value=>{
 const s=source([
  ['8/1','甲人','甲','S1','EMPTY',value,'退款','P1'],
  ['','','','','VALID',3,'不发'],
  ['','','','','ZERO',0],
 ]);
 const result=inspectSupplementSource(s,{kind:'dispatch',ownerMarker:'甲人'});
 expect(result.errors).toEqual([]);expect(result.ignored).toContainEqual(expect.objectContaining({reason:'missing_quantity',sourceRow:2,recordRow:2,businessId:'EMPTY',ownerMarker:'甲人'}));
 expect(result.rows.map(row=>row.quantityExact)).toEqual(['3','0']);
 expect(result.rows[0]).toMatchObject({ownerMarker:'甲人',platformSkc:'S1',order1688:'P1',inheritedFrom:2});
 expect(result.source.ignored).toEqual(result.ignored);expect(result.source.parserVersion).toBe(SUPPLEMENT_PARSER_VERSION);
 expect(candidate('dispatch',result.rows,{sources:[result.source]}).adoptedQuantityExact).toBe('3');
});
it('does not report ambiguous ownership for empty quantities or inherit quantity across rows',()=>{
 const result=inspectSupplementSource(source([
  ['8/1','','甲','S','UNOWNED',''],
  ['8/1','甲人','甲','S','VALID',4],
  ['','','','','EMPTY',''],
  ['8/2','','甲','','NEWDATE',''],
  ['8/2','乙人','甲','T','OTHER',2],
 ]),{kind:'dispatch',includeAll:true});
 expect(result.errors).toEqual([]);expect(result.ignored.filter(row=>row.reason==='missing_quantity')).toHaveLength(3);
 expect(result.rows.map(row=>row.quantityExact)).toEqual(['4','2']);
 expect(inspectSupplementSource(source([['8/1','甲人'],['','','甲','S','VALID',2]]),{kind:'dispatch',ownerMarker:'甲人'}).rows[0].ownerMarker).toBe('甲人');
});
it.each(['',null,undefined,' '])('keeps missing deduction amount %s as an error',value=>{
 const s={fileHash:'F',fileName:'synthetic.xlsx',sheetName:'甲',cells:[['货号','扣款金额','订单号'],['CODE',value,'ORDER']]};
 const result=inspectSupplementSource(s,{kind:'deduction',ownerMarker:'CODE',store:'甲'});
 expect(result.errors).toMatchObject([{sourceRow:2,businessId:'ORDER',message:expect.stringContaining('空金额不能按零')}]);
 expect(result.ignored).toEqual([]);expect(result.rows).toEqual([]);
});
it('preserves physical source identity while displaying record coordinates and legacy labels accurately',()=>{
 const row={fileHash:'F',sourceSheet:'CSV',sourceRow:288,recordRow:285,sourceFormat:'csv',businessId:'ORDER'};
 expect(supplementRowLabel(row)).toBe('表格第 285 行（CSV 物理第 288 行） · 单号 ORDER');
 expect(supplementRowIdentity(row)).toBe(supplementRowIdentity({...row,recordRow:288}));
 expect(supplementRowLabel({...row,recordRow:undefined,sourceFormat:undefined})).toBe('CSV 物理第 288 行 · 单号 ORDER');
});

it('excludes unmerged blank XLSX registrants while retaining explicit merges and numeric text quantities',()=>{
 const cells=[headers,['9/1','甲人','甲','SKC-A','O1',100,'','P1'],['','','','SKC-B','O2','3'],['','','','SKC-C','O3',5],['','','','SKC-D','O4',3],['','','','SKC-E','O5',10],['','','','SKC-F','O6',10],['9/1','乙人','乙','OTHER','O7',7]];
 const s={fileHash:'F',fileName:'isolated.xlsx',sheetName:'月度',sourceFormat:'xlsx',cells,merges:[{s:{r:1,c:1},e:{r:2,c:1}}]};
 const result=inspectSupplementSource(s,{kind:'dispatch',ownerMarker:'甲人'});
 expect(result.errors).toEqual([]);expect(result.rows.map(row=>row.quantityExact)).toEqual(['100','3']);
 expect(result.rows[1]).toMatchObject({quantityFromText:true,mergedFrom:{owner:2}});
 expect(result.ignored.filter(row=>row.reason==='unassigned_owner')).toMatchObject([{sourceRow:4,quantityExact:'5'},{sourceRow:5,quantityExact:'3'},{sourceRow:6,quantityExact:'10'},{sourceRow:7,quantityExact:'10'}]);
 expect(candidate('dispatch',result.rows).adoptedQuantityExact).toBe('103');
 expect(inspectSupplementSource(s,{kind:'dispatch',includeAll:true}).rows.map(row=>row.ownerMarker)).toEqual(['甲人','甲人','乙人']);
 expect(result.source.ignored).toEqual(result.ignored);expect(result.source.parserVersion).toBe(SUPPLEMENT_PARSER_VERSION);
});

it('does not infer a blank XLSX owner even for the same SKU or purchase order, and does not leak it into another source',()=>{
 const s={fileHash:'F',fileName:'isolated.xlsx',sheetName:'月度',sourceFormat:'xlsx',cells:[headers,['9/1','甲人','甲','SKC','O1',2,'','P1'],['','','','SKC','O2',4,'','P1'],['9/1','乙人','乙','OTHER','O3',6]]};
 const result=inspectSupplementSource(s,{kind:'dispatch',ownerMarker:'甲人'});
 expect(result.rows).toHaveLength(1);expect(result.ignored).toContainEqual(expect.objectContaining({sourceRow:3,reason:'unassigned_owner',quantityExact:'4'}));
 expect(inspectSupplementSource({...s,cells:[headers,['','','','SKC','O4',8]]},{kind:'dispatch',includeAll:true}).rows).toEqual([]);
});
