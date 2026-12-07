import { expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildProfitReportWorkbook, bytesToBase64, prepareReportDownload } from './profitReportWorkbook';
import { buildProfitReportWorkbook as buildV4 } from '../testFixtures/twoDecimalProfitReportWorkbook';
import { reportTotals, sha256 } from '../domain/profitReports';

const product = (sku, skc, store = '甲店', overrides = {}) => ({
  store, platformSku: sku, platformSkc: skc, groupSkc: skc, attribute: '白色 $1 & <细款>',
  quantityExact: '2', revenueExact: '20.009', unitCostExact: '0.009999',
  purchaseCostExact: '0.019998', warehouseCostExact: '1.4', profitExact: '18.589002',
  orderNumber: '000123456789012345678901', ...overrides,
});
const report = (products, kind) => ({ kind, period: '2026-09', revision: 1, warehouseRateExact: '0.7', totalsExact: reportTotals(products, '0', '0.7') });
const read = bytes => XLSX.read(bytes, { type: 'array', cellStyles: true, bookFiles: true });
const merges = sheet => (sheet['!merges'] ?? []).map(range => XLSX.utils.encode_range(range));
const detail = sheet => XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null }).slice(1).filter(row => row[1]);
const valuesBySku = sheet => Object.fromEntries(detail(sheet).map(row => [row[1], row.slice(1, 10)]));
const literalNumbers = book => Object.fromEntries(Object.entries(book.files).filter(([name]) => /^xl\/worksheets\//.test(name)).map(([name, entry]) => [name, [...new TextDecoder().decode(entry.content).matchAll(/<c\b([^>]*)t="n"[^>]*><v>([^<]+)<\/v><\/c>/g)].map(match => match[2]).sort()]));

it.each(['pre_deduction', 'financial'])('groups and merges SKC in summary/store sheets of %s without losing any SKU', kind => {
  const products = [product('A1', 'SKC-A'), product('B1', 'SKC-B'), product('A2', 'ＳＫＣ-Ａ'), product('A3', 'skc-a'), product('E1', 'SKC-A', '乙店'), product('E2', 'SKC-A', '乙店')];
  const before = structuredClone(products), built = buildProfitReportWorkbook({ report: report(products, kind), products });
  const book = read(built.bytes), first = book.Sheets['甲店'], second = book.Sheets['乙店'];
  expect(merges(first)).toEqual(['A2:A4']); expect(merges(second)).toEqual(['A2:A3']);
  const secondGroup = kind === 'financial' ? ['A10:J10','A11:A12'] : ['A8:J8','A9:A10'];
  expect(merges(book.Sheets['汇总表'])).toEqual(['A2:J2', 'A3:A5', ...secondGroup]);
  expect(detail(first).map(row => row[1])).toEqual(['A1', 'A2', 'A3', 'B1']);
  expect(first.A2).toMatchObject({ t: 's', v: 'SKC-A' }); expect(first.A3?.v).toBeUndefined();
  expect(first.F2).toMatchObject({ t: 's', v: '000123456789012345678901' });
  expect(first.C3.v).toBe('白色 $1 & <细款>'); expect(first.J6.v).toBe(74.356008);
  expect(first.A2.s).toEqual(first.A3.s); expect(first.B2.s).not.toEqual(first.B3.s);
  expect(book.Sheets['代发表']['!merges']).toBeUndefined();
  if (kind === 'financial') expect(book.Sheets['扣款']['!merges']).toBeUndefined();
  expect(new TextDecoder().decode(built.bytes)).toContain('vertical="center"');
  expect(products).toEqual(before);
});

it('alternates adjacent even-length SKC blocks independently of row stripes in main, procurement and summary', () => {
  const skcs=['A','A','B','B','B','B','C','C','D'];
  const ordinary=skcs.map((skc,i)=>product('SKU'+i,skc,'27'));
  const products=[...ordinary,...ordinary.map(row=>({...row,sourceKind:'store_procurement'})),product('OTHER','E','627')];
  const book=read(buildProfitReportWorkbook({report:report(products,'pre_deduction'),products}).bytes);
  expect(book.SheetNames.slice(0,4)).toEqual(['汇总表','27','27代采','627']);
  expect(book.SheetNames).not.toContain('627代采');
  function stripes(sheet,first) {
    const a=offset=>sheet['A'+(first+offset)].s, b=offset=>sheet['B'+(first+offset)].s;
    expect(a(0)).toEqual(a(1));expect(a(0)).not.toEqual(a(2));expect(a(2)).toEqual(a(5));
    expect(a(0)).toEqual(a(6));expect(a(2)).toEqual(a(8));
    for (let i=1;i<skcs.length;i++) expect(b(i)).not.toEqual(b(i-1));
  }
  stripes(book.Sheets['27'],2);stripes(book.Sheets['27代采'],2);
  stripes(book.Sheets['汇总表'],3);stripes(book.Sheets['汇总表'],14);
});

it('does not merge blank SKCs, fallback supplier labels, singleton groups or totals', () => {
  const products = [product('EMPTY1', ''), product('EMPTY2', ''), product('F1', '', '甲店', { groupSkc: '同一供方' }), product('F2', '', '甲店', { groupSkc: '同一供方' }), product('ONE', 'SINGLE')];
  const book = read(buildProfitReportWorkbook({ report: report(products, 'pre_deduction'), products }).bytes);
  expect(merges(book.Sheets['甲店'])).toEqual([]); expect(merges(book.Sheets['汇总表'])).toEqual(['A2:J2']);
  expect(detail(book.Sheets['甲店'])).toHaveLength(5);
});

it.each(['pre_deduction', 'financial'])('adds merges when re-downloading frozen v4 %s without recalculating stored amounts', async kind => {
  const products = [product('A1', 'SKC-A'), product('B1', 'SKC-B'), product('A2', 'SKC-A'), product('A3', 'SKC-A'), product('E1', 'SKC-A', '乙店'), product('E2', 'SKC-A', '乙店')];
  const header = report(products, kind), built = buildV4({ report: header, products });
  const archive = { ...header, templateVersion: built.templateVersion, fileName: built.fileName, fileBase64: bytesToBase64(built.bytes), fileSha256: await sha256(built.bytes) };
  const before = structuredClone(archive), original = read(built.bytes), bytes = await prepareReportDownload(archive), result = read(bytes);
  expect(merges(result.Sheets['甲店'])).toEqual(['A2:A4']); expect(merges(result.Sheets['乙店'])).toEqual(['A2:A3']);
  expect(result.SheetNames).toEqual(original.SheetNames);
  for (const store of ['甲店', '乙店']) expect(valuesBySku(result.Sheets[store])).toEqual(valuesBySku(original.Sheets[store]));
  expect(result.Sheets['甲店'].H6.v).toBe(0.07); // NOT 0.01 × 4 after row truncation.
  expect(result.Sheets['甲店'].J6.v).toBe(74.35);
  expect(result.Sheets['甲店'].C2.v).toBe('白色 $1 & <细款>');
  for (const name of original.SheetNames) {
    const a = original.Sheets[name], b = result.Sheets[name];
    for (const address of Object.keys(a).filter(address => /^[L-Z]+\d+$/.test(address))) {
      const target = name === '汇总表' && /^[LMN]\d+$/.test(address) ? address[0] + (Number(address.slice(1)) + 1) : address;
      expect(b[target]?.v).toBe(a[address]?.v);
      if (a[address]?.v != null) expect(b[target]?.t).toBe(a[address].t);
    }
  }
  expect(result.Sheets['汇总表'].L1).toBeUndefined();
  expect(result.Sheets['汇总表'].L2.v).toBe('店铺');
  expect(literalNumbers(result)).toEqual(literalNumbers(original));
  const aStyles=new TextDecoder().decode(original.files['xl/styles.xml'].content),bStyles=new TextDecoder().decode(result.files['xl/styles.xml'].content);
  const withoutCellStyles=xml=>xml.replace(/<(cellXfs|fonts|fills|borders)\b[^>]*>[\s\S]*?<\/\1>/g,'');
  expect(withoutCellStyles(bStyles)).toBe(withoutCellStyles(aStyles));
  expect(bStyles).toContain(aStyles.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)[1]);
  expect(archive).toEqual(before);
});

it('keeps repeated download presentation stable without changing current archives', async () => {
  const products = [product('ONE', 'A'), product('TWO', 'A')], header = report(products, 'pre_deduction');
  const built = buildProfitReportWorkbook({ report: header, products });
  const archive = { ...header, templateVersion: built.templateVersion, fileBase64: bytesToBase64(built.bytes), fileSha256: await sha256(built.bytes) };
  const before = structuredClone(archive), first = await prepareReportDownload(archive);
  expect(await sha256(await prepareReportDownload(archive))).toBe(await sha256(first));
  expect(archive).toEqual(before);
});
