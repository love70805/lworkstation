import { dispatchReceiptLayout, supplementHeaders } from './monthlySupplements';
import { Exact, exactSum } from './profitReports';
import { decimalSource } from './salesAnalytics';
import { isReceiptDateHeader } from './dispatchPeriods';

// Compare the same detail rows only. A merged order total or a missing
// receipt has no place in the difference between the two quantity columns.
export function dispatchReceiptReview(source, added, ignored) {
  const headers = supplementHeaders(source, source.headerRow);
  const layout = dispatchReceiptLayout(headers);
  if (!layout?.receipts.includes(Number(source.mapping.quantity))) return null;
  const timestamp = headers.findIndex(isReceiptDateHeader);
  const datedMerges = new Set();
  if (timestamp >= 0) {
    for (const {s,e} of source.merges ?? []) {
      if (s.c !== timestamp || e.c !== timestamp || !String(source.cells[s.r]?.[timestamp] ?? '').trim()) continue;
      for (let index = s.r + 1; index <= e.r && index < source.cells.length; index++) datedMerges.add(index);
    }
  }
  const issues = [];
  let zero = 0, changed = 0, comparable = 0, missing = 0, blankDates = 0;
  let delta = new Exact(0);
  function skcQuantity(row) {
    const raw = source.cells[row.recordRow - 1]?.[layout.skc];
    const value = decimalSource(raw, null);
    return value !== null && /^\d+$/.test(value) ? value : null;
  }
  for (const row of added) {
    if (row.quantityExact === '0') zero++;
    const index = row.recordRow - 1;
    if (timestamp >= 0 && !datedMerges.has(index) && !String(source.cells[index]?.[timestamp] ?? '').trim()) blankDates++;
    const skc = skcQuantity(row);
    if (skc === null) continue;
    comparable++;
    if (skc === row.quantityExact) continue;
    changed++;
    delta = delta.plus(row.quantityExact).minus(skc);
    issues.push({row, skc});
  }
  for (const row of ignored) {
    if (row.reason !== 'missing_quantity') continue;
    missing++;
    issues.push({row, skc:skcQuantity(row)});
  }
  issues.sort((a,b) => a.row.sourceRow - b.row.sourceRow);
  return {count:added.length, quantity:exactSum(added,'quantityExact'), zero, changed, comparable, missing, blankDates, delta:delta.toFixed(), issues};
}
