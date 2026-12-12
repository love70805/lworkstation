// Share locale formatters across the visible SKU rows. Only independent ERP
// reference prices use four places. Numeric inputs and exports stay intact.
const cny = digits => new Intl.NumberFormat("zh-CN", {
  style: "currency", currency: "CNY", minimumFractionDigits: digits, maximumFractionDigits: digits,
});
const amount = cny(2), reference = cny(4);
export const money = (value, digits = 2) => (digits === 4 ? reference : amount).format(Number(value ?? 0));
export const percent = value => value == null ? "--" : `${Number(value).toFixed(1)}%`;
