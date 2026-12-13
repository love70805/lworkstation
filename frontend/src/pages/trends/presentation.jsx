import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import { Exact, groupAmountText, groupedAmount } from '../../domain/profitAmounts';
import { factors } from '../../domain/profitDrivers';
import { growth } from '../../domain/productMovement';

export function periodLabel(side) {
  if (!side.range) return side.value || '—';
  const {from,through} = side.range;
  return from === through ? from : from + ' 至 ' + through.slice(5);
}

export function marginText(value, points = false) {
  if (value == null) return '—';
  const amount = new Exact(value.decimal()).abs();
  const number = value.n && amount.lt('0.005') ? '<0.01' : amount.toFixed(2,Exact.ROUND_HALF_UP);
  const prefix = value.n < 0n ? '−' : value.n > 0n && points ? '+' : '';
  return prefix + number + (points ? ' 个百分点' : '%');
}

export const sign = value => value?.n > 0n ? 'up' : value?.n < 0n ? 'down' : 'flat';
export const shopName = name => !name || /店(?:铺)?$|未分配|待查/.test(name) ? name : name + ' 店';
export function money(value, signed = false, digits = 2) {
  if (value == null) return '待核';
  const amount = new Exact(value.decimal()).abs();
  const prefix = value.n < 0n ? '−' : value.n > 0n && signed ? '+' : '';
  const number = amount.toFixed(digits, Exact.ROUND_HALF_UP);
  const text = digits === 2 ? number : number.replace(/(\.\d\d\d*?)0+$/, '$1');
  if (value.n && new Exact(number).isZero()) return prefix + '<¥' + new Exact(10).pow(-digits).toFixed();
  return prefix + '¥' + groupAmountText(text);
}
export const units = (value, signed = false) => value == null ? '—' :
  (signed && value.n > 0n ? '+' : '') + groupedAmount(value.decimal()).replace(/^-/, '−');

export function percent(change, base) {
  const rate = growth(change, base);
  if (!rate) return '—';
  if (!rate.n) return '0%';
  const amount = new Exact(rate.decimal()).abs();
  const number = amount.lt('0.05') ? '<0.1' : groupAmountText(amount.toFixed(1, Exact.ROUND_HALF_UP));
  return (rate.n > 0n ? '+' : '−') + number + '%';
}

export function Change({ value, quantity = false }) {
  return <strong className="mv-change" data-sign={sign(value)} title={value?.decimal()}>
    {quantity ? units(value,true) : money(value,true)}
  </strong>;
}
export function Rate({ value, base }) {
  if (!value || !base) return null;
  if (base.n <= 0n) return <small>{base.n ? '基数为负' : '基数为零'}</small>;
  const Icon = value.n > 0n ? ArrowUpRight : value.n < 0n ? ArrowDownRight : Minus;
  return <span className="mv-rate" data-sign={sign(value)}><Icon size={15}/>{percent(value,base)}</span>;
}

export function rowName(group, catalog) {
  if (group.type === 'deduction') return '月度扣款';
  const name = catalog?.get(group.productKey)?.name || group.skc || group.sku;
  return group.type === 'dispatch' ? (name ? name + ' · 代发' : '未分款代发') : name;
}

export function mainDetail(group) {
  const key = group.main;
  if (group.delta == null) return '成本待核';
  if (!key) return group.effects && Object.values(group.effects).some(effect => effect.n) ? '影响抵消' : '持平';
  const change = group.effects[key];
  const total = money(change, true);
  const label = factors[key];
  if (key === 'volume' && !group.unitsChange.n) return '各规格的销量分布变化';
  if (key === 'volume') return '销量 ' + units(group.prior.qty) + ' → ' + units(group.current.qty) + ' 件';
  if (key === 'added' || key === 'absent') return label;
  if (key === 'deduction') return change.n > 0n ? '扣款减少' : '扣款增加';
  if (key === 'dispatch') return '仓储节省 ' + total;
  const measure = { price: 'price', cost: 'unit', warehouse: 'rate' }[key];
  if (measure && group.lines.length === 1) {
    const { prior, current } = group.lines[0];
    return label + ' ' + money(prior[measure],false,4) + ' → ' + money(current[measure],false,4);
  }
  return label + '影响 ' + total;
}

export function MovingBar({ value, maximum }) {
  const size = maximum ? Math.min(1,Math.abs(Number(value?.decimal() ?? 0)) / maximum) : 0;
  return <span className="mv-meter" aria-hidden="true" data-sign={sign(value)}>
    <i style={{ width: (size ? Math.max(1.2,size * 49) : 0) + '%' }}/>
  </span>;
}

export function Pager({ count, page, size, setPage, label }) {
  const total = Math.ceil(count / size);
  if (total <= 1) return null;
  return <nav className="mv-pager" aria-label={label + '翻页'}>
    <button type="button" onClick={() => setPage(page - 1)} disabled={!page}>上一页</button>
    <span>{page + 1} / {total}</span>
    <button type="button" onClick={() => setPage(page + 1)} disabled={page >= total - 1}>下一页</button>
  </nav>;
}
