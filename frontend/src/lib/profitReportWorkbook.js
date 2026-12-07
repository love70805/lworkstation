import { selectedPurchaseBasis } from "../domain/erpPurchaseEvidence";
import { CostFraction, Exact } from "../domain/profitAmounts";
import { exactSum, FINAL_FILE_TEMPLATES, REPORT_DOWNLOAD_FORMAT, REPORT_TEMPLATE_VERSION, sha256 } from "../domain/profitReports";
import { profitOrderNumberForExport } from "./profitOrderDisplay";
import { groupProfitExportProducts, mergeArchivedSkcSheet, mergeProfitSkcRows } from './profitSkcLayout';
import { dispatchOrderNumberForExport } from '../domain/dispatchOrderNumber';
import { profitReportFileName } from '../domain/profitReportPresentation';
import { profitThemeXml, reportThemeXml, reportBorder, reportRowHeight, reportHeaderHeight } from './profitReportTheme';
import { dispatchColumns, dispatchHeaders, dispatchWidths, mergeDispatchPresentation, visibleDispatchRows } from './dispatchReportLayout';
import { orderSupplementPresentation } from '../domain/supplementPresentation';
import { isProcurement } from '../domain/procurementIdentity';

// A small, deterministic OOXML writer for the approved fixed report template.
// Numbers are computed by the report domain before export; identifier cells are text.
const encode = value => new TextEncoder().encode(value);
const xml = value => String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
const crcTable = Array.from({length:256},(_,i)=>{let n=i;for(let j=0;j<8;j++)n=(n>>>1)^((n&1)?0xedb88320:0);return n>>>0;});
function crc32(bytes) { let crc=0xffffffff;for(const byte of bytes)crc=(crc>>>8)^crcTable[(crc^byte)&255];return (crc^0xffffffff)>>>0; }
function zip(files) {
  const chunks=[],central=[]; let offset=0,centralLength=0;
  for(const [name,text] of files){
    const filename=encode(name),data=typeof text === 'string' ? encode(text) : text,crc=crc32(data);
    const local=new Uint8Array(30+filename.length),l=new DataView(local.buffer);
    l.setUint32(0,0x04034b50,true);l.setUint16(4,20,true);l.setUint16(6,0x800,true);l.setUint32(14,crc,true);l.setUint32(18,data.length,true);l.setUint32(22,data.length,true);l.setUint16(26,filename.length,true);local.set(filename,30);
    const entry=new Uint8Array(46+filename.length),e=new DataView(entry.buffer);
    e.setUint32(0,0x02014b50,true);e.setUint16(4,20,true);e.setUint16(6,20,true);e.setUint16(8,0x800,true);e.setUint32(16,crc,true);e.setUint32(20,data.length,true);e.setUint32(24,data.length,true);e.setUint16(28,filename.length,true);e.setUint32(42,offset,true);entry.set(filename,46);
    chunks.push(local,data);central.push(entry);offset+=local.length+data.length;centralLength+=entry.length;
  }
  const end=new Uint8Array(22),e=new DataView(end.buffer);e.setUint32(0,0x06054b50,true);e.setUint16(8,files.length,true);e.setUint16(10,files.length,true);e.setUint32(12,centralLength,true);e.setUint32(16,offset,true);
  const result=new Uint8Array(offset+centralLength+22);let cursor=0;for(const part of [...chunks,...central,end]){result.set(part,cursor);cursor+=part.length;}return result;
}
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const formats=[0,49,3,168,165,166,164,167];
function createStyles(legacyLayout) {
  const amountFormats = new Map();
  function formatId(format) {
    if (typeof format === 'number') return formats[format];
    if (!amountFormats.has(format)) amountFormats.set(format, 169 + amountFormats.size);
    return amountFormats.get(format);
  }
  const theme = legacyLayout ? reportThemeXml : profitThemeXml;
  // Style zero also applies to unspecified/blank cells throughout the worksheet.
  const definitions = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'], keys = new Map();
  return {
    id(cell, row, align) {
      let font = cell.bold ? 1 : 0;
      if (cell.header) font = 2;
      else if (cell.loss && !legacyLayout) font = cell.bold ? 7 : 6;
      else if (cell.deduction) font = cell.bold ? 4 : 3;
      else if (cell.identifier) font = 5;
      const fill = cell.header ? 2 : cell.band ? 4 : cell.detail && (cell.stripeRow ?? row) % 2 === 0 ? 3 : 0;
      const horizontal = cell.align ?? align ?? (cell.number ? 'right' : 'left');
      const indent = ['left','right'].includes(horizontal) ? 1 : 0;
      const format = cell.format === 2 && /\.\d*[1-9]/.test(String(cell.value)) ? 6 : cell.format ?? 0;
      const border = reportBorder(cell);
      const key = JSON.stringify([font, fill, format, horizontal, border]);
      if (!keys.has(key)) {
        keys.set(key, definitions.length);
        definitions.push(`<xf numFmtId="${formatId(format)}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0" applyNumberFormat="1" applyAlignment="1" applyBorder="1"><alignment horizontal="${horizontal}" ${indent?'indent="1" ':''}vertical="center" wrapText="1"/></xf>`);
      }
      return keys.get(key);
    },
    xml() {
      return `${declaration}<styleSheet xmlns="${ns}"><numFmts count="${5 + amountFormats.size}">${[...amountFormats].map(([code,id]) => `<numFmt numFmtId="${id}" formatCode="${code}"/>`).join("")}<numFmt numFmtId="167" formatCode="0.00######"/><numFmt numFmtId="164" formatCode="#,##0.####################"/><numFmt numFmtId="168" formatCode="0.00"/><numFmt numFmtId="165" formatCode="0.000000"/><numFmt numFmtId="166" formatCode="0.0000"/></numFmts>${theme.fonts}${theme.fills}${theme.borders}<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${definitions.length}">${definitions.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
    }
  };
}
function column(index){let text="";for(let n=index+1;n>0;n=Math.floor((n-1)/26))text=String.fromCharCode(65+(n-1)%26)+text;return text;}
const text = (value,format=0) => ({value,format});
const identifier = (value,format=1) => ({...text(value,format),identifier:true});
// Summary store labels retain their original heading and body styles.
const storeLabel = value => ({...text(value),storeLabel:true});
// Store the calculated value, including sub-cent digits, independently of
// how a spreadsheet application formats the cell.
const number = (value,format=3) => {
  if (format === 2) return { value, format, number:true };
  const amount = new Exact(value);
  // Do not expose floating point noise after Excel recalculates a quotient.
  // Excel supports 15 significant digits. The cached value keeps the source precision.
  const places = Math.min(amount.decimalPlaces(), 14 - amount.e);
  const code = places <= 2 ? 3 : amount.e < -10 ? '0.00############E+00' : '0.00' + '#'.repeat(places - 2);
  return { value:amount.toFixed(), format:code, number:true, amount:true };
};
const profitNumber = value => {
  const cell = number(value);
  return { ...cell, loss: Number(cell.value) < 0 };
};
// General display retains the source value and does not force two decimals.
const deductionNumber = value => ({value,format:0,number:true,deduction:true});
const byStore = (a,b) => String(a.store).localeCompare(String(b.store),'zh-CN',{numeric:true});
const headers = values => values.map(value=>({value,header:true,format:0,align:'center'}));
// Build vertical runs from the cell roles after grouping and merging. A store
// heading spans A:J, but only its text anchor in A belongs to the rule.
function identifierWarningsXml(rows) {
  const spans = [], last = [];
  rows.forEach((cells, i) => cells.forEach((cell, j) => {
    if (!(cell?.identifier || cell?.storeLabel) || cell.number || cell.blank || cell.value == null || cell.value === '') return;
    const end = i + (cell.mergeDown ?? 1);
    if (last[j]?.end === i) {
      last[j].end = end;
    } else {
      const span = { col: column(j), start: i + 1, end };
      spans.push(span);
      last[j] = span;
    }
  }));
  if (!spans.length) return '';
  // Keep each sqref below Excel's 8192-reference extension threshold.
  const rules = [];
  for (let i = 0; i < spans.length; i += 1024) {
    const refs = spans.slice(i, i + 1024).map(({col, start, end}) =>
      start === end ? col + start : col + start + ':' + col + end);
    rules.push(`<ignoredError sqref="${refs.join(' ')}" numberStoredAsText="1"/>`);
  }
  return `<ignoredErrors>${rules.join('')}</ignoredErrors>`;
}
function sheetXml(rows,{widths,alignment=[],rowHeight=reportRowHeight},registry,{freezeFirstRow,ignoreIdentifierWarnings}){
  if(rows.length>1048576)throw new Error("报告明细超过 Excel 单页上限，请按账本范围核对来源。");
  const pane = freezeFirstRow
    ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' : '';
  return `${declaration}<worksheet xmlns="${ns}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${column(widths.length-1)}${Math.max(rows.length,1)}"/><sheetViews><sheetView workbookViewId="0" showGridLines="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="24"/><cols>${widths.map((width,i)=>`<col min="${i+1}" max="${i+1}" width="${width}" customWidth="1"/>`).join("")}</cols><sheetData>${rows.map((cells,i)=>`<row r="${i+1}" ht="${i?rowHeight:reportHeaderHeight}" customHeight="1">${cells.map((cell,j)=>{
    if(cell==null)return "";const c=typeof cell==="object"?cell:text(cell);const style=registry.id(c,i,alignment[j]);
    if(c.blank)return `<c r="${column(j)}${i+1}" s="${style}"/>`;
    const formula = c.formula ? "<f>" + xml(c.formula.replaceAll("{row}", String(i + 1))) + "</f>" : "";
    return c.number?`<c r="${column(j)}${i+1}" s="${style}" t="n">${formula}<v>${xml(c.value)}</v></c>`:`<c r="${column(j)}${i+1}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(c.value)}</t></is></c>`;
  }).join("")}</row>`).join("")}</sheetData>${rows.some(cells=>cells.some(cell=>cell?.mergeAcross||cell?.mergeDown))?`<mergeCells>${rows.flatMap((cells,i)=>cells.flatMap((cell,j)=>cell?.mergeAcross||cell?.mergeDown?[`<mergeCell ref="${column(j)}${i+1}:${column(j+(cell.mergeAcross??1)-1)}${i+(cell.mergeDown??1)}"/>`]:[])).join('')}</mergeCells>`:''}<printOptions horizontalCentered="1"/><pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.2" footer="0.2"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>${ignoreIdentifierWarnings ? identifierWarningsXml(rows) : ''}</worksheet>`;
}
const detailRow = cells => cells.map(cell=>cell?{...cell,detail:true}:null);
const bandRow = cells => cells.map(cell=>({...cell,value:cell?.value??'',bold:true,band:true}));
const productHeaders=["SKC","SKU","属性","件数","销售额","1688单号","单件平均成本","总件数成本","仓储成本","利润"];
const productWidths=[26,25,20,8,13,28,13,14,13,14];
const deductionWidths=[26,27,25,21,2,12,21];
export function profitReportSheetWidths(sheet,name){
  if(sheet?.A1?.v==='SKC'&&sheet.B1?.v==='SKU'&&sheet.J1?.v==='利润')return name==='汇总表'?[...productWidths,2,16,12,20]:productWidths;
  if(dispatchColumns(sheet))return dispatchWidths;
  if(name==='扣款'&&sheet?.D1?.v==='扣款金额')return sheet.E1?.v==='实际店铺'?[26,27,25,21,12,2,12,21]:deductionWidths;
  return null;
}
// New decisions store the applied unit in G. Only historical decisions
// with an untruncated ratio can use the original ERP quotient here.
function productCostCells(row) {
  const unit = number(row.unitCostExact);
  const basis = row.unitCostFraction && row.accountingMode === 'weighted' && row.costPurchaseRecords?.length
    && selectedPurchaseBasis(row.costPurchaseRecords);
  if (basis && basis.amount.length + basis.quantity.length < 8000
      && CostFraction.from(basis.amount).dividedBy(basis.quantity).decimal() === unit.value) {
    unit.formula = basis.amount + '/' + basis.quantity;
  }
  const cost = number(row.purchaseCostExact);
  if (row.accountingMode) cost.formula = 'D{row}*G{row}';
  return [unit, cost];
}
function productRows(products) {return [headers(productHeaders),...groupProfitExportProducts(products).map(row=>detailRow([{...identifier(row.groupSkc??row.platformSkc),mergeSkc:String(row.platformSkc??row.groupSkc??'').trim()!==''},identifier(row.platformSku),text(row.attribute),number(row.quantityExact,2),number(row.revenueExact),identifier(row.exportOrderNumber??profitOrderNumberForExport(row),1),...productCostCells(row),number(row.warehouseCostExact),profitNumber(row.profitExact)])),bandRow([text("合计"),null,null,number(exactSum(products,"quantityExact"),2),number(exactSum(products,"revenueExact")),null,null,number(exactSum(products,"purchaseCostExact")),number(exactSum(products,"warehouseCostExact")),profitNumber(exactSum(products,"profitExact"))])];}
function storeDeductionRows(store) {
  return [['扣款', deductionNumber(store.deductionExact)], ['扣后利润', profitNumber(store.financialProfitExact)]]
    .map(([label, amount]) => bandRow([text(label), ...Array(8).fill(null), amount]));
}
function groupedProductRows(products, stores, financial, hasProcurement) {
  const rows=[headers(productHeaders)];
  for(const store of stores){
    rows.push([{...storeLabel(store.store),bold:true,band:true,mergeAcross:10},...Array(9).fill(null)]);
    const details=productRows(products.filter(row=>row.store===store.store)).slice(1);
    details.at(-1)[0].value=`${store.store} 小计`;
    rows.push(...details);
    if (financial) rows.push(...storeDeductionRows(store));
  }
  const total=productRows(products).at(-1);total[0].value=hasProcurement?'常规商品总计':'商品总计';rows.push(total);return rows;
}
function combine(left,right,start){return Array.from({length:Math.max(left.length,right.length)},(_,i)=>{const row=[...(left[i]??[])];if(right[i]){while(row.length<start)row.push(null);row.push(...right[i]);}return row;});}

function procurementSheet(name, lines) {
  const rows = [headers(['报账单号','业务单号','货号','SKC','平台SKU','属性集','实际结算日期','商品数量','客户货款','单件成本','商品总成本','仓储费','代采利润'])];
  const ordered = [...lines].sort((a,b) => a.settlementDate.localeCompare(b.settlementDate)
    || String(a.sourceFile).localeCompare(String(b.sourceFile),'zh-CN')
    || String(a.sourceRows[0].sourceSheet).localeCompare(String(b.sourceRows[0].sourceSheet),'zh-CN')
    || a.sourceRows[0].sourceRow - b.sourceRows[0].sourceRow);
  for (const line of ordered) {
    rows.push(detailRow([identifier(line.orderId),identifier(line.procurementBusinessId),identifier(line.supplierNumber),
      identifier(line.platformSkc),identifier(line.platformSku),text(line.attribute),text(line.settlementDate),
      number(line.quantityExact,2),number(line.revenueExact),number(line.unitCostExact),
      { ...number(line.purchaseCostExact), formula:'H{row}*J{row}' },number(line.warehouseCostExact),
      { ...profitNumber(line.profitExact), formula:'I{row}-K{row}-L{row}' }]));
  }
  rows.push(bandRow([text('合计'),...Array(6).fill(null),number(exactSum(lines,'quantityExact'),2),
    number(exactSum(lines,'revenueExact')),null,number(exactSum(lines,'purchaseCostExact')),
    number(exactSum(lines,'warehouseCostExact')),profitNumber(exactSum(lines,'profitExact'))]));
  return { name, rows, widths:[26,26,20,26,25,22,17,12,16,14,16,14,16],
    alignment:['center','center','center','center','center',null,'center','center','right','right','right','right','right'] };
}

function workbookSales(products, totals) {
  const ordinary = [], procurement = new Map();
  for (const line of products) {
    if (isProcurement(line)) {
      if (!procurement.has(line.store)) procurement.set(line.store, []);
      procurement.get(line.store).push(line);
    } else ordinary.push(line);
  }
  const stores = totals.stores.map(store => {
    const lines = procurement.get(store.store);
    if (!lines) return store;
    const procurementQty = exactSum(lines, 'quantityExact'), procurementProfit = exactSum(lines, 'profitExact');
    return { ...store, procurementQty, procurementProfit,
      quantityExact: new Exact(store.quantityExact).minus(procurementQty).toFixed(),
      profitExact: new Exact(store.profitExact).minus(procurementProfit).toFixed(),
      financialProfitExact: new Exact(store.financialProfitExact).minus(procurementProfit).toFixed() };
  });
  return { ordinary, procurement, stores };
}
function safeSheet(name,used){const base=String(name).replace(/[\[\]:*?/\\\x00-\x1f]/g,"-").replace(/^'+|'+$/g,"").slice(0,31)||"店铺";let result=base,n=2;while(used.has(result.toLowerCase())){const suffix=`-${n++}`;result=base.slice(0,31-suffix.length)+suffix;}used.add(result.toLowerCase());return result;}

function deductionSheet(report,rows) {
  const stores=[...report.totalsExact.stores].sort(byStore);
  return {name:'扣款',rows:combine([headers(['补扣款单号','SKC','供方货号','扣款金额']),...[...rows].sort(byStore).map(row=>detailRow([identifier(row.businessId??'',1),identifier(row.platformSkc??'',1),identifier(row.supplierNumber??''),deductionNumber(row.signedAmountExact)]))],[headers(['店铺','明细合计']),...stores.map(store=>[identifier(store.store),deductionNumber(store.deductionExact)]),bandRow([text('合计'),deductionNumber(report.totalsExact.deductionExact)])],5),widths:deductionWidths,rowHeight:reportRowHeight,alignment:[null,null,null,'right',null,null,'right']};
}
// Saved downloads reuse their original styles while replacing this sheet only.
export function buildProfitDeductionSheet(report,rows,registry,layout) {
  const sheet=deductionSheet(report,rows);
  return sheetXml(sheet.rows,sheet,registry,layout);
}

export function buildProfitReportWorkbook({report,products,dispatchRows=[],deductionRows=[],legacyLayout=false}) {
  const financial=report.kind==="financial",totals=report.totalsExact;
  const hasDispatch = totals.dispatchQuantityExact !== null;
  const dispatchSummary = hasDispatch
    ? [text("代发"), number(totals.dispatchQuantityExact,2), number(totals.dispatchAmountExact)]
    : [text("代发（未录入）")];
  const { ordinary, procurement, stores } = workbookSales(products, totals);
  const procurementSummaries = stores.filter(store => store.procurementQty !== undefined).map(store =>
    [storeLabel(store.store+'代采'),number(store.procurementQty,2),profitNumber(store.procurementProfit)]);
  const right=[[],headers(["店铺","销量","利润"]),...stores.map(store=>[storeLabel(store.store),number(store.quantityExact,2),profitNumber(store.profitExact)]),...procurementSummaries,bandRow([text(procurement.size?'商品合计（含代采）':'商品合计'),number(totals.quantityExact,2),profitNumber(totals.productProfitExact)]),[],headers(["项目","数量（件）","金额（元）"]),dispatchSummary,...(financial?[[text("扣款"),null,deductionNumber(totals.deductionExact)]]:[]),bandRow([text(financial?"扣后利润合计":"利润合计"),null,profitNumber(financial?totals.profitExact:totals.preDeductionExact)])];
  const sheets=[{name:"汇总表",rows:combine(groupedProductRows(ordinary,stores,financial && !legacyLayout,procurement.size > 0),right,11),widths:[...productWidths,2,16,12,20],alignment:[null,null,null,"center","right",null,"right","right","right","right",null,null,"center","right"]}];
  // Reserve template names before sanitizing dynamic store tabs.
  const used=new Set(["汇总表","代发表","扣款","核算采购"]);
  for(const store of stores){
    const rows=productRows(ordinary.filter(row=>row.store===store.store));
    if(financial)rows.push(...storeDeductionRows(store));
    sheets.push({name:safeSheet(store.store,used),rows,widths:productWidths,alignment:[null,null,null,'center','right',null,'right','right','right','right']});
  }
  if (procurement.size) {
    for (const { store } of stores) sheets.push(procurementSheet(safeSheet(store.slice(0,29)+'代采', used), procurement.get(store) ?? []));
  }
  if (hasDispatch) {
    const dispatchDetails=orderSupplementPresentation(visibleDispatchRows(dispatchRows));
    const dispatchTable=mergeDispatchPresentation([headers(dispatchHeaders),...dispatchDetails.map(row=>detailRow([identifier(row.store),identifier(row.platformSkc),identifier(row.businessId),number(row.quantityExact,2),identifier(dispatchOrderNumberForExport(row))]))],dispatchDetails);
    sheets.push({name:"代发表",rows:combine(dispatchTable,[headers(["汇总数量","总价"]),bandRow([number(totals.dispatchQuantityExact,2),number(totals.dispatchAmountExact)])],6),widths:dispatchWidths,rowHeight:reportRowHeight,alignment:['center','center','center','center','center',null,'center','right']});
  }
  if(financial)sheets.push(deductionSheet(report,deductionRows));
  for (const sheet of sheets) {
    sheet.widths = [...sheet.widths];
    for (const cells of sheet.rows) cells.forEach((cell, column) => {
      if (!cell?.number) return;
      if (legacyLayout && cell.amount) {
        // Only the reconstruction of an old download uses its original rules.
        cell.value = new Exact(cell.value).toFixed(2, Exact.ROUND_DOWN);
        cell.format = 3;
        delete cell.formula;
      } else if (!legacyLayout) {
        const width = Math.min(28, String(cell.value).length + 5);
        sheet.widths[column] = Math.max(sheet.widths[column], width);
      }
    });
  }
  const registry=createStyles(legacyLayout);
  const layout = { freezeFirstRow: !legacyLayout, ignoreIdentifierWarnings: !legacyLayout };
  const sheetFiles=sheets.map((sheet,i)=>[`xl/worksheets/sheet${i+1}.xml`,sheetXml(sheet.rows[0]?.[1]?.value==='SKU'?mergeProfitSkcRows(sheet.rows):sheet.rows,sheet,registry,layout)]);
  const files=[['[Content_Types].xml',`${declaration}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`],['_rels/.rels',`${declaration}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],['xl/workbook.xml',`${declaration}<workbook xmlns="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>${sheets.map((sheet,i)=>`<sheet name="${xml(sheet.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join("")}</sheets></workbook>`],['xl/_rels/workbook.xml.rels',`${declaration}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_,i)=>`<Relationship Id="rId${i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join("")}<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],['xl/styles.xml',registry.xml()],...sheetFiles];
  return {bytes:zip(files),fileName:profitReportFileName(report,{dispatchRows}),templateVersion:REPORT_TEMPLATE_VERSION};
}

export function formatArchivedReportSkcs(files, sheets) {
  for (const entry of sheets) {
    if (entry.sheet?.A1?.v !== 'SKC' || entry.sheet?.B1?.v !== 'SKU' || entry.sheet?.J1?.v !== '利润') continue;
    const original = new TextDecoder().decode(files.get(entry.path));
    files.set(entry.path, encode(mergeArchivedSkcSheet(original, entry.sheet)));
  }
  return zip([...files]);
}
export const writeReportArchive = files => zip([...files]);

export function bytesToBase64(bytes){let text="";for(let i=0;i<bytes.length;i+=16384)text+=String.fromCharCode(...bytes.subarray(i,i+16384));return btoa(text);}
export function base64ToBytes(value){
  const encoded=String(value).replace(/[\t\n\f\r ]/g,'');
  if(!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)||encoded.length%4===1)throw new Error('报告文件编码无效。');
  const padding=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;
  const result=new Uint8Array(Math.floor(encoded.length*3/4)-padding);
  let cursor=0;
  // Uint8Array.from(string, callback) creates an intermediate element list.
  // Decode bounded chunks directly into the final byte array instead.
  for(let offset=0;offset<encoded.length;offset+=65536){
    const text=atob(encoded.slice(offset,offset+65536));
    for(let index=0;index<text.length;index++)result[cursor++]=text.charCodeAt(index);
  }
  return result;
}
export async function prepareReportDownload(report, { dispatchRows, deductionRows, useStoredFile=false } = {}) {
  if (report.bytes instanceof Uint8Array && !useStoredFile && !dispatchRows && !deductionRows) {
    if (report.id && await sha256(report.bytes)!==report.fileSha256) throw new Error('报告文件校验失败，请检查完整报告备份。');
    return report.bytes;
  }
  if(useStoredFile || report.downloadFormat===REPORT_DOWNLOAD_FORMAT && FINAL_FILE_TEMPLATES.includes(report.templateVersion) && !dispatchRows && !deductionRows){
    const bytes=base64ToBytes(report.fileBase64);
    if(bytes[0]!==80||bytes[1]!==75||!report.fileSha256||await sha256(bytes)!==report.fileSha256)throw new Error('报告文件校验失败，请检查完整报告备份。');
    return bytes;
  }
  const { simplifySavedReport } = await import('./savedReportDownload');
  let bytes = await simplifySavedReport(report);
  if(report.kind==='financial'&&deductionRows){
    const { restoreSavedDeductions } = await import('./savedReportDeductions');
    bytes=restoreSavedDeductions(bytes,report,deductionRows);
  }
  if (report.totalsExact?.dispatchQuantityExact !== null) {
    const { restoreSavedDispatchOrders } = await import('./savedDispatchOrders');
    bytes=restoreSavedDispatchOrders(bytes, dispatchRows, { allowMissingStore: ![...FINAL_FILE_TEMPLATES,'profit-zebra@13-summary-layout','profit-zebra@12-source-row-order','profit-zebra@11-black-source-merges','profit-zebra@10-optional-dispatch-store'].includes(report.templateVersion) });
  } else if (dispatchRows?.length) {
    throw new Error('这份报告未录入代发，无法补齐代发单号。');
  }
  const { formatSavedReportLayout } = await import('./savedReportLayout');
  return formatSavedReportLayout(bytes, { preserveSheetViews: FINAL_FILE_TEMPLATES.includes(report.templateVersion) });
}
export async function downloadReportFile(report, options){const bytes=await prepareReportDownload(report, options);const blob=new Blob([bytes],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=options?.useStoredFile && report.fileName ? report.fileName : profitReportFileName(report,options);a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
