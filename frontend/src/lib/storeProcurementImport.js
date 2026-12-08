import * as XLSX from 'xlsx';
import { sha256 } from '../domain/profitReports';
import { parseSalesAddedDate } from '../domain/salesAnalytics';
import { procurementFields, procurementDecimal } from '../domain/storeProcurement';

const normalize = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, '').toUpperCase();
const text = value => String(value ?? '').trim();
const aliases = { supplierNumber: ['供方货号'], platformSkc: ['平台SKC'], quantity: ['件数','数量'],
  sourceAddedAt: ['实际结算时间'], attribute: ['属性','规格','规格名称','商品规格名称'], orderId: ['报帐单号'] };
const extra = { business: '业务单号', reference: '来源单号', currency: '币种', direction: '收支类型', expenseType: '费用类型' };
const required = ['orderId','supplierNumber','platformSkc','platformSku','quantity','amount','sourceAddedAt'];

function headerColumns(row) {
  const header = row.map(normalize);
  return Object.fromEntries(Object.entries({ ...procurementFields, ...extra }).map(([key, name]) => {
    const options = [name, ...(aliases[key] ?? [])].map(normalize);
    return [key, header.findIndex(value => options.includes(value))];
  }));
}

export async function readProcurementWorkbook(file) {
  const bytes = await file.arrayBuffer();
  const fileHash = await sha256(bytes);
  const workbook = XLSX.read(bytes, { type: 'array' });
  const records = [], matchedSheets = [];
  let recordCount = 0, unsettled = 0, otherTypes = 0;
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: true, range: 0 });
    let columns;
    const header = rows.slice(0, 30).findIndex(row => {
      columns = headerColumns(row);
      return required.every(key => columns[key] >= 0);
    });
    if (header < 0) continue;
    matchedSheets.push(name);
    for (let i = header + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row.some(value => text(value)) || /^(小计|合计|总计)$/.test(text(row[columns.orderId]))) continue;
      const get = key => row[columns[key]];
      const identifier = key => {
        const value = get(key);
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) return text(value);
        const shown = sheet[XLSX.utils.encode_cell({ r:i, c:columns[key] })]?.w;
        return /^\d+$/.test(shown ?? '') ? shown : text(value);
      };
      recordCount++;
      if ((text(get('direction')) && text(get('direction')) !== '收入') ||
          (text(get('expenseType')) && text(get('expenseType')) !== '商品')) { otherTypes++; continue; }
      if (!text(get('sourceAddedAt')) || text(get('sourceAddedAt')) === '-') { unsettled++; continue; }
      const date = parseSalesAddedDate(get('sourceAddedAt'), { date1904: Boolean(workbook.Workbook?.WBProps?.date1904) });
      if (!date.sourceAddedDate) throw new Error(file.name + ' · ' + name + ' 第 ' + (i + 1) + ' 行的实际结算日期无法识别。');
      const quantityExact = procurementDecimal(get('quantity')), amountExact = procurementDecimal(get('amount'));
      const errors = [];
      if (!text(get('orderId')) || !text(get('supplierNumber')) || !text(get('platformSkc')) || !text(get('platformSku'))) errors.push('请补齐报账单号、货号、SKC 和平台 SKU');
      if (['orderId','platformSkc','platformSku','business','reference'].some(key => typeof get(key) === 'number' && !Number.isSafeInteger(get(key)))) errors.push('长编号请使用原始文本格式');
      if (quantityExact == null || Number(quantityExact) <= 0 || amountExact == null || Number(amountExact) < 0) errors.push('商品数量须大于零，货款须为有效非负金额');
      if (text(get('currency')) && !['CNY','RMB','人民币'].includes(normalize(get('currency')))) errors.push('请使用人民币货款');
      records.push({ sourceRow: i + 1, sourceSheet: name, sourceAddedDate: date.sourceAddedDate,
        orderId: identifier('orderId'), supplierNumber: identifier('supplierNumber'), platformSku: identifier('platformSku'),
        platformSkc: identifier('platformSkc'), attribute: text(get('attribute')), quantityExact, amountExact,
        procurementBusinessId: identifier('business'), procurementSourceId: identifier('reference'), error: errors.join('，') });
    }
  }
  if (!matchedSheets.length) throw new Error(file.name + ' 中未找到代采明细表头。需要报账单号、货号、SKC、平台 SKU、商品数量、金额和实际结算日期。');
  return { fileName: file.name, fileHash, records, recordCount, unsettled, otherTypes };
}
