import { PROCUREMENT, isProcurement } from './procurementIdentity';
import { Exact } from './profitAmounts';
import { exactSum } from './profitReports';

export const procurementFields = {
  orderId: '报账单号', supplierNumber: '货号', platformSkc: 'SKC', platformSku: '平台SKU',
  attribute: '属性集', quantity: '商品数量', amount: '金额', sourceAddedAt: '实际结算日期',
};

export function procurementSummary(rows) {
  const byStore = new Map();
  let quantity = new Exact(0), revenue = new Exact(0);
  for (const row of rows) {
    const qty = row.quantityExact, amount = row.amountExact;
    const entry = byStore.get(row.store) ?? { store: row.store, count: 0, quantity: new Exact(0), revenue: new Exact(0) };
    entry.count++;
    entry.quantity = entry.quantity.plus(qty);
    entry.revenue = entry.revenue.plus(amount);
    byStore.set(row.store, entry);
    quantity = quantity.plus(qty);
    revenue = revenue.plus(amount);
  }
  return { count: rows.length, quantity: quantity.toFixed(), revenue: revenue.toFixed(),
    stores: [...byStore.values()].map(entry => ({ ...entry, quantity: entry.quantity.toFixed(), revenue: entry.revenue.toFixed() })) };
}

export function procurementItem(source, { store, period, suppliers }) {
  const storeName = store.trim().normalize('NFKC');
  if (!storeName) throw new Error('请为代采文件指定实际店铺。');
  const selected = new Set(suppliers);
  const rows = source.records.filter(row => row.sourceAddedDate?.slice(0, 7) === period && selected.has(row.supplierNumber))
    .map(record => {
      if (record.error) throw new Error(source.fileName + ' · ' + record.sourceSheet + ' 第 ' + record.sourceRow + ' 行：' + record.error);
      const { error, ...row } = record;
      return { ...row, store: storeName, sourceKind: PROCUREMENT, sourceFile: source.fileName,
        sourceFileHash: source.fileHash, quantity: Number(row.quantityExact), amount: Number(row.amountExact) };
    });
  if (!rows.length) throw new Error('请为 ' + source.fileName + ' 选择本月有实际结算记录的货号。');
  return { itemId: source.fileHash, fileHash: source.fileHash, fileName: source.fileName, sourceKind: PROCUREMENT,
    storeName, mapping: procurementFields, importMode: 'append', filterOptions: { supplierNumbers: [...selected].sort() },
    summary: { sourceRowCount: source.recordCount, ignoredCount: source.recordCount - rows.length, errorCount: 0 }, rows };
}

// Use the priced report rows so this breakdown follows the active cost mode.
export function procurementProfitsByStore(rows) {
  const stores = new Map();
  for (const row of rows) {
    if (!isProcurement(row)) continue;
    if (!stores.has(row.store)) stores.set(row.store, []);
    stores.get(row.store).push(row);
  }
  if (!stores.size) return null;
  return new Map([...stores].map(([store, lines]) => {
    const missing = new Set(lines.filter(line => line.unitCostExact == null).map(line => line.canonicalPlatformSku)).size;
    return [store, { missing, quantity: exactSum(lines, 'quantityExact'), revenue: exactSum(lines, 'revenueExact'),
      warehouse: exactSum(lines, 'warehouseCostExact'), cost: missing ? null : exactSum(lines, 'purchaseCostExact'),
      profit: missing ? null : exactSum(lines, 'profitExact') }];
  }));
}

export function procurementDecimal(value) {
  if (value == null || !String(value).trim()) return null;
  const raw = String(value).normalize('NFKC').trim().replace(/^[¥￥]\s*/, '');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+|\d{1,3}(?:,\d{3})+(?:\.\d+)?)(?:e[+-]?\d+)?$/i.test(raw)) return null;
  const number = new Exact(raw.replaceAll(',', ''));
  return number.isFinite() && Number.isFinite(number.toNumber()) ? number.toFixed() : null;
}
