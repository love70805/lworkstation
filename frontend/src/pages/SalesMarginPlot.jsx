import { memo } from 'react';
import { marginPath, marginTop } from '../domain/salesMarginPlot';
import { salesMarginText } from '../domain/shopProfitBreakdown';
import { trendAmount } from '../domain/salesDateComparison';

export function SingleMonthMargin({ month, row, shop, onSelect }) {
  const name = /店(?:铺)?$/.test(row.store) ? row.store : row.store + ' 店';
  return <section className="sales-single-margin" data-period-key={month.ledgerId} aria-label="月度商品利润率">
    <div><strong>{month.period}</strong><span>{shop ? name : '所选合计'}</span></div>
    <div><span>商品利润</span><strong className={Number(row.productProfitExact) < 0 ? 'is-negative' : undefined}>
      {trendAmount(row.productProfitExact, 'profitExact')}</strong></div>
    <div><span>销售原额</span><strong>{trendAmount(row.revenueExact, 'revenueExact')}</strong></div>
    <div><span>商品利润率</span><strong className={Number(row.marginExact) < 0 ? 'is-negative' : undefined}>
      {salesMarginText(row)}</strong></div>
    <div className="sales-single-actions">
      <button type="button" className="sales-open-pinned" onClick={() => onSelect(month)}>查看当月店铺</button>
      {shop && <button type="button" className="sales-open-pinned" data-chart-store={shop}
        onClick={() => onSelect(month, shop)}>查看该店商品</button>}
    </div>
  </section>;
}

export function MarginLegend({ stores, axis, scale, onPin, pinnedDate }) {
  const rate = row => trendAmount(row.marginExact, 'marginExact');
  const extremes = onPin && axis && rate(axis.lowest) !== rate(axis.highest);
  const acrossYears = extremes && axis.lowest.date.slice(0,4) !== axis.highest.date.slice(0,4);
  return <div className="sales-combo-keys">
    <span className="sales-combo-rate"><i className={stores ? 'is-point' : ''} />{stores ? '各店商品利润率' : '商品利润率'}</span>
    <span className="sales-combo-money" data-sign={stores ? 'stores' : scale.max === 0 ? 'loss' : scale.min < 0 ? 'both' : undefined}><i />商品利润（元）</span>
    {!axis && <span className="sales-combo-empty">图中暂无可计算的利润率</span>}
    {extremes && <span className="sales-margin-extremes">
      {[['最高', axis.highest], ['最低', axis.lowest]].map(([label, day]) =>
        <button key={label} type="button" aria-pressed={pinnedDate === day.date}
          title={(pinnedDate === day.date ? '取消固定 ' : '固定 ') + day.date + ' 的利润率'}
          onClick={() => onPin(pinnedDate === day.date ? null : day.date)}>
          {label} <b>{rate(day)}</b> <time dateTime={day.date}>{acrossYears ? day.date : day.date.slice(5).replace('-', '/')}</time>
        </button>)}
    </span>}
  </div>;
}

export const MarginCurve = memo(function MarginCurve({ rows, axis }) {
  if (!axis || rows.length < 2) return null;
  const path = marginPath(rows, axis);
  if (!path.includes('L')) return null;
  return <svg className="sales-margin-curve" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <path d={path} vectorEffect="non-scaling-stroke" />
  </svg>;
});

export const MarginDot = memo(function MarginDot({ row, axis, pitch }) {
  const top = marginTop(row, axis);
  const label = top != null && pitch >= 80 ? trendAmount(row.marginExact, 'marginExact') : '';
  const money = pitch >= 104 && row.productProfitExact != null ? trendAmount(row.productProfitExact, 'profitExact') : '';
  return <>
    {top != null && <span className="sales-margin-point" aria-hidden="true" style={{top:'calc(var(--margin-height) * ' + top / 100 + ')'}}>
      {label && label.length * 8 + 12 < pitch && <span className="sales-margin-column-value">{label}</span>}
    </span>}
    {money && money.length * 8 + 12 < pitch && <span aria-hidden="true" className="sales-combo-value">{money}</span>}
  </>;
});
