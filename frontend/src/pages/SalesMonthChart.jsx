import { memo, useId, useMemo, useRef, useState, useLayoutEffect } from 'react';
import { salesSegments, salesGroupedSegments, salesStoreColor, salesStoreKey, compareSalesStores, salesMonthToDateChange } from '../domain/salesChartModel';
import SalesChartTooltip, { useChartHover } from './SalesChartTooltip';
import Decimal from 'decimal.js';
import { amountText, groupedAmount, groupedCurrency } from '../domain/profitAmounts';
import { salesMarginText, salesProductProfit } from '../domain/shopProfitBreakdown';
import { trendAmount } from '../domain/salesDateComparison';
import { X } from 'lucide-react';
import TrendChartWindow, { useTrendWindow } from './TrendChartWindow';
const value = input => input == null ? '待查' : new Decimal(input).toFixed();
const statusText = day => ({ future: '未发生', unobserved: '尚未统计', uncovered:'未覆盖', unknown: '数据待查', absent_store: '所选店铺无记录' }[day?.status] || '数据待查');
const metricLabel = { marginExact: '商品利润率', revenueExact: '销售额', quantityExact: '销量', profitExact: '商品利润' };
const metricValue = (number, metric) => metric === 'profitExact' && number != null ? amountText(number) : value(number);
function axisTicks({min,max,range}, metric) {
  if (!Number.isFinite(range) || range <= 0) return [];
  const interval = new Decimal(range).div(4);
  const power = new Decimal(10).pow(interval.e);
  const size = interval.div(power).toNumber();
  const nearest = [1,2,2.5,5,10].reduce((a,b)=>Math.abs(a-size)<=Math.abs(b-size) ? a : b);
  let step = power.times(nearest);
  if (metric === 'quantityExact' && range >= 1 && step.lt(1)) step = new Decimal(1);
  const ticks = [];
  const last = new Decimal(min).div(step).ceil().toNumber();
  for (let index = new Decimal(max).div(step).floor().toNumber(); index >= last; index--) {
    const amount = step.times(index);
    const unit = amount.abs().gte(1e8) ? '亿' : amount.abs().gte(1e4) ? '万' : '';
    const label = unit ? amount.div(unit === '亿' ? 1e8 : 1e4).toDecimalPlaces(2).toFixed()+unit : amount.toFixed();
    ticks.push({label: metric === 'marginExact' ? label + '%' : label, exact:amount.toFixed(), zero:amount.isZero(), top:new Decimal(max).minus(amount).div(range).times(100).toNumber()});
  }
  return ticks;
}
function ChartAxis({ticks}) {
  return <div className="sales-chart-axis" aria-hidden="true">{ticks.map(tick=>
    <span key={tick.exact} title={tick.exact} style={{top:tick.top+'%'}}>{tick.label}</span>)}</div>;
}
function ChartGrid({ticks,zero}) {
  return <>{ticks.filter(tick=>!tick.zero).map(tick=><div key={tick.exact} className="sales-grid-line" style={{top:tick.top+'%'}} aria-hidden="true" />)}
    <div className="sales-zero-line" style={{top:zero+'%'}} aria-hidden="true" /></>;
}
function profitBreakdown(row, recorded = true) {
  const money = number => number == null ? '待核' : '¥' + metricValue(number, 'profitExact');
  return {
    contribution: money(row.profitExact),
    sales: money(row.dispatchAmountExact == null ? row.profitExact : row.salesProfitExact),
    dispatch: recorded ? '¥' + value(row.dispatchAmountExact ?? '0') : '未录入',
  };
}

export function salesPair(day, metric, hasDispatch = day?.dispatchAmountExact != null, recorded = day?.dispatchRecorded ?? true) {
  if (day?.revenueExact == null) return statusText(day) + (day?.dispatchAmountExact != null ? ' · 已知代发节省 ¥' + value(day.dispatchAmountExact) : '');
  if (metric === 'marginExact') return '商品利润率 ' + salesMarginText(day)
    + ' · 商品利润 ' + trendAmount(salesProductProfit(day), 'profitExact')
    + ' · 销售原额 ' + trendAmount(day.revenueExact, 'revenueExact');
  if (metric !== 'profitExact') return `销售原额 ¥${value(day.revenueExact)} · 销量 ${value(day.quantityExact)} 件`;
  if (!hasDispatch) return day.profitExact == null ? '商品利润待核' : '商品利润 ¥' + metricValue(day.profitExact, metric);
  const { contribution, sales, dispatch } = profitBreakdown(day,recorded);
  return '利润贡献 ' + contribution + ' · 销售商品利润 ' + sales + ' · 代发节省 ' + dispatch;
}

function DispatchProfitSummary({ totals, stores, percentages, recorded = true }) {
  const total = profitBreakdown(totals,recorded);
  const showShare = percentages?.size > 0;
  return <><table className="sales-tooltip-breakdown" aria-label="利润贡献明细">
    <thead><tr><th scope="col">店铺</th><th scope="col">利润贡献</th><th scope="col">销售商品利润</th><th scope="col">代发节省</th>{showShare && <th scope="col">占比</th>}</tr></thead>
    <tbody><tr className="sales-tooltip-total"><th scope="row">合计</th><td>{total.contribution}</td><td>{total.sales}</td><td>{total.dispatch}</td>{showShare && <td />}</tr></tbody>
    <tbody className="sales-tooltip-stores">{stores.map(row => {
      const { contribution, sales, dispatch } = profitBreakdown(row,recorded);
      return <tr key={row.key}><th scope="row"><i style={{ background: salesStoreColor(row.store) }} />{row.store}</th><td>{contribution}</td><td>{sales}</td><td>{dispatch}</td>
        {showShare && <td>{percentages.has(row.key) ? percentages.get(row.key) + '%' : '—'}</td>}</tr>;
    })}</tbody>
  </table><span className="sales-tooltip-compact-summary">{salesPair(totals, 'profitExact', true, recorded)}</span></>;
}

function MarginTooltip({ day }) {
  return <table className="sales-tooltip-breakdown" aria-label="商品利润率明细">
    <thead><tr><th scope="col">店铺</th><th scope="col">商品利润</th><th scope="col">销售原额</th><th scope="col">利润率</th></tr></thead>
    <tbody>{[day, ...day.marginStores].map((row, index) =>
      <tr key={index ? row.key : 'total'} className={index ? undefined : 'sales-tooltip-total'}>
        <th scope="row">{index ? <><i style={{background:salesStoreColor(row.store)}}/>{row.store}</> : '合计'}</th>
        <td>{trendAmount(salesProductProfit(row), 'profitExact')}</td>
        <td>{trendAmount(row.revenueExact, 'revenueExact')}</td>
        <td>{salesMarginText(row)}</td>
      </tr>)}</tbody>
  </table>;
}

// Moving between dates changes the hover card, not the hundreds of store stacks.
const DayStack = memo(function DayStack({ day, metric, zero }) {
  if (day[metric] == null && !day.plotted.length) {
    return <span className="sales-unknown-mark" style={{ top: Math.min(zero, 94) + '%' }}>·</span>;
  }
  // Round only the outside of each stack. Interior boundaries stay flush.
  const top = day.plotted.findLast(item => Number(item[metric]) > 0);
  const bottom = day.plotted.findLast(item => Number(item[metric]) < 0);
  return day.plotted.map(segment => {
    const amount = Number(segment[metric]);
    return <span key={segment.key} data-cap={segment === top ? "top" : segment === bottom ? "bottom" : undefined}
      className={'sales-stack-segment' + (amount < 0 ? ' is-negative' : amount === 0 ? ' is-zero' : '')}
      style={{ top: segment.top + '%', height: segment.height + '%', background: metric === 'marginExact'
        ? (amount < 0 ? 'var(--danger)' : 'var(--sales-overview, #3b82f6)') : salesStoreColor(segment.store) }}>
      {amount === 0 && <span className="sales-zero-tick" />}
    </span>;
  });
});

function useChartWidth(root) {
  const [width, setWidth] = useState(900);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(root.current); return () => observer.disconnect();
  }, [root]);
  return width;
}

// Thin the calendar labels as the number of months grows. The chart keeps
// every column, including those too narrow for their own tick.
function monthLabels(groups, pitch) {
  const width = groups.reduce((sum, group) => sum + (group.size ?? 1) * pitch, 0);
  const spansYears = groups[0]?.period.slice(0, 4) !== groups.at(-1)?.period.slice(0, 4);
  let left = 0, used = -8;
  return groups.map(({ period, size = 1, gap }) => {
    const space = size * pitch, center = left + space / 2;
    left += space;
    const full = space >= 66 || spansYears;
    const showGap = gap && space >= 150;
    const half = showGap ? 68 : full ? 29 : 14;
    if (center - half < used + 6 || center + half > width) return '';
    used = center + half;
    return (full ? period : Number(period.slice(-2)) + '月') + (showGap ? ' · 前有缺月' : '');
  });
}

function MonthSummary({ month }) {
  const totals = month?.monthTotalsExact;
  if (!totals || month.missingLedger || month.missingStore || month.coverage === 'unknown' || totals.revenueExact == null) return null;
  return <div className="sales-view-month">
    <strong>{month.period} 月度合计</strong>
    {totals.profitExact != null && <span>{month.hasDispatch ? '利润贡献' : '商品利润'} <b>{groupedCurrency(totals.profitExact)}</b></span>}
    <span>销售原额 <b>{groupedCurrency(totals.revenueExact)}</b></span>
    <span>销量 <b>{groupedAmount(totals.quantityExact)} 件</b></span>
  </div>;
}

export function SalesMonthChart({ month, months, metric, scale, onSelect, onPin, pinnedDate, comparison, detailOpen, chartWindow, onWindowChange, showRangeShortcuts }) {
  const root = useRef(null);
  const id = useId();
  const { anchor, entryRatio, events } = useChartHover();
  const source = useMemo(() => months ?? [month], [months, month]);
  const hasDispatch = source.some(item => item.hasDispatch);
  const all = useMemo(() => source.flatMap((item, index) => item.daily.map(day => ({
    ...day, period: item.period, dispatchRecorded:!!item.hasDispatch, gap: source[index - 1]?.missingLedger,
    ...(item.missingStore && day.dispatchAmountExact == null ? {
      status:'absent_store', revenueExact:null, quantityExact:null, profitExact:null, segments:[],
    } : {}),
  }))), [source]);
  const pin = all.findIndex(item => item.date === pinnedDate);
  const view = useTrendWindow({ root, count: all.length, latestSize: source.at(-1)?.daily.length, pin, chartWindow, onWindowChange });
  const { size: dayCapacity, start: first } = view;
  const pitch = (useChartWidth(root) - 60) / Math.max(dayCapacity, 1);
  const dense = pitch < 9;
  const days = useMemo(() => all.slice(first, first + dayCapacity).map(day => {
    const plotted = day.status === 'data' ? salesSegments(day, metric, scale) : [];
    const stores = (day.marginStores ?? plotted).map(segment => `${segment.store} ${salesPair(segment, metric, hasDispatch, day.dispatchRecorded)}${segment.percent != null ? `，占比 ${segment.percent}%` : ''}`);
    return { ...day, plotted, label: [day.date + '：' + salesPair(day, metric, hasDispatch), ...stores].join('；') };
  }), [all, first, dayCapacity, hasDispatch, metric, scale]);
  const groups = [];
  days.forEach(day => {
    if (groups.at(-1)?.period !== day.period) groups.push({ period: day.period, size: 0, gap: day.gap });
    groups.at(-1).size++;
  });
  const labels = monthLabels(groups, pitch);
  const multi = groups.length > 1;
  const active = !view.dragging && anchor?.isConnected && days.find(day => day.date === anchor.dataset.date);
  const pinned = days.find(day => day.date === pinnedDate);
  const pinnedSummary = pinned ?? all[pin];
  const showBreakdown = hasDispatch && metric === 'profitExact' && active?.status === 'data' && active.revenueExact != null;
  const firstDay = days[0]?.date, lastDay = days.at(-1)?.date;
  const unit = metric === 'marginExact' ? '利润率' : metric === 'quantityExact' ? '件' : '元';
  const ticks = useMemo(()=>axisTicks(scale,metric),[scale,metric]);
  function handleChartKey(event) {
    if (event.key === 'Escape' && pinnedSummary) onPin?.(null);
    const bar = event.target.closest('[data-date]');
    if (!bar || !['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const next = { Home: bar.parentElement.firstElementChild, End: bar.parentElement.lastElementChild,
      ArrowLeft: bar.previousElementSibling, ArrowRight: bar.nextElementSibling }[event.key];
    next?.focus();
  }
  return <section ref={root} tabIndex={-1} className={'sales-chart-panel sales-stack-chart' + (multi ? ' is-multi-month' : '') + (dense ? ' is-dense-daily' : '') + (pitch >= 16 ? ' is-closeup' : '')}
    data-period={groups[0]?.period} aria-label={firstDay + ' 至 ' + lastDay + ' 销售图'}
    onKeyDown={handleChartKey}>
    <div className="sales-month-labels" aria-hidden="true">
      <span>{unit}</span>
      <div>{groups.map(({period, size}, i) => <span key={period} style={{flex:size}}>{labels[i]}</span>)}</div>
    </div>
    <div className="sales-daily-chart" aria-label={'每日' + (hasDispatch && metric === 'profitExact' ? '利润贡献' : metricLabel[metric])}>
      <ChartAxis ticks={ticks} />
      <div className="sales-chart-plot" data-pan={view.dragging ? 'active' : view.size < view.count ? 'ready' : undefined}>
        <ChartGrid ticks={ticks} zero={scale.zero} /><div className="sales-chart-bars">
        {days.map((day,index) => {
          const d = Number(day.date.slice(-2)), boundary = index && d === 1;
          const major = multi ? [1,6,11,16,21,26].includes(d) || (day.date === lastDay && d >= 30)
            : d % 5 === 1 || day.date === lastDay;
          return <button key={day.date} type="button" data-date={day.date} data-trend-index={first + index}
            tabIndex={dense && (pinned ?? days[0]) !== day ? -1 : 0}
            className={'sales-daily-bar' + (day.status === 'known_zero' ? ' is-empty' : '') + (active === day ? ' is-selected' : '') + (boundary ? ' is-month-start' : '')}
            aria-pressed={pinned === day} aria-label={day.label} aria-describedby={!detailOpen && pinned === day ? id : undefined}
            onClick={() => onPin && pinned !== day ? onPin(day.date) : onSelect?.(day.date)} {...events}>
            <DayStack day={day} metric={metric} zero={scale.zero} />
            {!dense && <small className={major ? 'sales-date-major' : ''}>{day.date.slice(8)}</small>}
          </button>;
        })}
      </div></div>
    </div>
    <TrendChartWindow view={view} showRangeShortcuts={showRangeShortcuts} first={firstDay} last={lastDay} />
    {!multi && source.length > 1 && <MonthSummary month={source.find(item => item.period === groups[0]?.period)} />}
    {!detailOpen && pinnedSummary && <div className="sales-pin-line">
      <div id={id} className="sales-pin-value" aria-live="polite">
        <span><time>{pinnedSummary.date}{!pinned && '（已固定，图外）'}</time> · {metric === 'profitExact' && pinnedSummary.dispatchRecorded ? '利润贡献' : metricLabel[metric]}</span>
        <strong title={pinnedSummary[metric] ?? undefined}>{pinnedSummary.revenueExact == null ? statusText(pinnedSummary)
          : metric === 'marginExact' ? salesMarginText(pinnedSummary) : trendAmount(pinnedSummary[metric],metric)}</strong>
      </div>
      {comparison}
      <div className="sales-pin-actions">
        <button type="button" className="sales-open-pinned" onClick={() => onSelect(pinnedDate)}>查看明细</button>
        <button type="button" aria-label="取消固定" title="取消固定" onClick={() => onPin(null)}><X size={16}/></button>
      </div>
      {metric === 'marginExact' && pinnedSummary.revenueExact != null && <small className="sales-pin-breakdown">
        商品利润 {trendAmount(salesProductProfit(pinnedSummary), 'profitExact')} · 销售原额 {trendAmount(pinnedSummary.revenueExact,'revenueExact')}
      </small>}
      {metric === 'profitExact' && hasDispatch && <small className="sales-pin-breakdown">
        {pinnedSummary.revenueExact == null ? salesPair(pinnedSummary,metric,hasDispatch) :
          <>销售商品利润 {trendAmount(pinnedSummary.dispatchAmountExact == null ? pinnedSummary.profitExact : pinnedSummary.salesProfitExact,metric)} · 代发节省 {pinnedSummary.dispatchRecorded ? trendAmount(pinnedSummary.dispatchAmountExact ?? 0,metric) : '未录入'}</>}
      </small>}
    </div>}
    {active && <SalesChartTooltip anchor={anchor} entryRatio={entryRatio}><div className="sales-hover-summary" role="status">
      <strong>{active.date}</strong>
      {metric === 'marginExact' && active.status === 'data' ? <MarginTooltip day={active}/> : showBreakdown ? <DispatchProfitSummary totals={active} stores={active.segments} recorded={active.dispatchRecorded}
        percentages={new Map(active.plotted.filter(segment => segment.percent != null).map(segment => [segment.key, segment.percent]))} /> : <>
        <span>{active.status === 'known_zero' ? (hasDispatch ? '当日无销售或已登记的代发记录' : '当日无销售记录') : salesPair(active, metric)}</span>
        {active.plotted.map(segment => <small key={segment.key}><i style={{ background: salesStoreColor(segment.store) }} />{segment.store} · {salesPair(segment, metric)}{segment.percent != null ? ` · ${segment.percent}%` : ''}</small>)}
      </>}
    </div></SalesChartTooltip>}
  </section>;
}

function hoveredMonthColumn(event) {
  return event.target.closest('[data-chart-store]') ?? event.currentTarget;
}

export function SalesMonthComparison({ month, previous, metric }) {
  const comparison = salesMonthToDateChange(month, previous, metric);
  if (!comparison) return null;
  const unit = metric === 'quantityExact' ? ' 件' : ' 元';
  const name = metric === 'profitExact' && month.hasDispatch ? '利润贡献' : metricLabel[metric];
  const change = comparison.change == null ? '数据不足' : (Number(comparison.change)>0?' +':' ')+groupedAmount(comparison.change)+unit;
  return ' · '+name+'较上月同期（1–'+comparison.end+'日）'+change;
}

export function SalesGroupedMonthChart({ months, metric, scale, hiddenStores = [], onSelect, mode = 'comparison', chartWindow, onWindowChange, showRangeShortcuts }) {
  const root = useRef(null), width = useChartWidth(root);
  const { anchor, entryRatio, events } = useChartHover(hoveredMonthColumn);
  const names = [...new Map(months.flatMap(month => month.monthlySegments ?? []).map(item=>[salesStoreKey(item.store),item.store])).values()]
    .filter(name => !hiddenStores.includes(salesStoreKey(name))).sort(compareSalesStores);
  const pin = months.findIndex(item => item.period === chartWindow?.reveal);
  const view = useTrendWindow({ root, count: months.length, monthly: true, latestSize:3, pin, chartWindow, onWindowChange });
  const activeKey = !view.dragging && anchor?.isConnected && anchor.closest('[data-period-key]')?.dataset.periodKey;
  const visible = months.slice(view.start, view.start + view.size), active = visible.find(month => month.ledgerId === activeKey);
  const knownMonth = active && !active.missingStore && active.coverage !== 'unknown' && active.monthTotalsExact?.revenueExact != null;
  const storeRows = (active?.monthlySegments ?? []).filter(segment => !hiddenStores.includes(salesStoreKey(segment.store)));
  const activeStore = anchor?.dataset.chartStore && storeRows.find(row=>salesStoreKey(row.store)===anchor.dataset.chartStore);
  const showBreakdown = knownMonth && active.hasDispatch && metric === 'profitExact';
  const single = visible.length === 1;
  const pitch = Math.max(1, width - 74) / Math.max(visible.length, 1);
  const labels = monthLabels(visible, pitch);
  const spacing = {
    '--sales-group-gap': Math.min(6, pitch * 0.12) + 'px',
    '--sales-store-gap': Math.min(3, pitch * 0.24 / (names.length + 1)) + 'px',
    '--sales-column-zoom': view.max / (view.size || 1),
  };
  const ticks = useMemo(()=>axisTicks(scale,metric),[scale,metric]);
  return <section ref={root} tabIndex={-1} className={'sales-chart-panel sales-grouped-chart' + (single ? ' is-single-month' : ' is-multi-month') + (single && mode !== 'overview' && width / Math.max(names.length, 1) < 65 ? ' is-dense-month' : '')} aria-label="月度销售图">
    <div className="sales-month-labels" aria-hidden="true"><span>{metric === 'marginExact' ? '利润率' : metric === 'quantityExact' ? '件' : '元'}</span></div>
    <div className="sales-daily-chart" aria-label={'月度' + (metric === 'profitExact' && months.some(month => month.hasDispatch) ? '利润贡献' : metricLabel[metric])}>
      <ChartAxis ticks={ticks} />
      <div className="sales-chart-plot sales-month-plot" data-pan={view.dragging ? 'active' : view.size < view.count ? 'ready' : undefined}><div className="sales-month-track"><ChartGrid ticks={ticks} zero={scale.zero} />
        <div className="sales-month-groups" style={spacing}>{visible.map((month, index) => {
          const unknown = month.missingStore || month.coverage === 'unknown';
          const actual = unknown ? [] : salesGroupedSegments({ ...month.monthTotalsExact, segments: month.monthlySegments ?? [] }, metric, scale);
          const byStore = new Map(actual.map(item=>[salesStoreKey(item.store),item]));
          const recorded = new Map((month.monthlySegments ?? []).map(item=>[salesStoreKey(item.store),item]));
          const segments = names.map(name => byStore.get(salesStoreKey(name)) ?? recorded.get(salesStoreKey(name)) ?? { key: salesStoreKey(name), store: name, [metric]: null });
          const monthLabel = month.period + '：' + (month.missingLedger ? '未导入' : unknown ? '数据待查' : salesPair(month.monthTotalsExact, metric, month.hasDispatch)) + (month.isCurrent && month.cutoff ? ' · 截至 '+month.cutoff : '');
          return <div key={month.ledgerId} role="group" data-period-key={month.ledgerId} data-trend-index={view.start + index} data-missing={month.missingLedger || undefined} className={'sales-month-group' + (active === month ? ' is-selected' : '')} aria-label={monthLabel}
            onClick={event=>onSelect(month,event.target.closest('[data-chart-store]')?.dataset.chartStore)} {...events}>
            <button type="button" className="sales-month-open" aria-label={monthLabel+'，查看当月店铺'}><span>{labels[index]}{labels[index] && month.isCurrent && month.cutoff && pitch>110 ? ' · 截至'+Number(month.cutoff.slice(-2))+'日' : ''}{!unknown && metric==='profitExact' && month.monthTotalsExact.profitExact==null && pitch>70 ? ' · 待核' : ''}</span></button>
            {month.missingLedger ? <span className="sales-no-ledger">{pitch < 16 ? '' : pitch < 45 ? '缺' : '未导入'}</span> :
            <span className="sales-month-columns">{segments.map(segment => {
              const canOpen = mode==='comparison' && segment.revenueExact!=null && segment.key!=='legacy-total';
              const Column = canOpen ? 'button' : 'span';
              return <Column className="sales-month-column" key={segment.key}
                {...(canOpen ? {type:'button','data-chart-store':salesStoreKey(segment.store),'aria-label':month.period+' · '+segment.store+' · '+salesPair(segment,metric,month.hasDispatch)+'，查看该店商品'} : {})}>
              {segment[metric] == null
                ? <span className="sales-unknown-mark" style={{ top: Math.min(scale.zero, 94) + '%' }}>·</span>
                : <>
                  <span className={'sales-grouped-segment' + (Number(segment[metric]) < 0 ? ' is-negative' : '')} style={{ top: segment.top + '%', height: segment.height + '%', background: mode === 'overview' ? metric === 'marginExact' && Number(segment[metric]) < 0 ? 'var(--danger)' : 'var(--sales-overview, #3b82f6)' : salesStoreColor(segment.store) }} />
                  {metric === 'marginExact' && pitch / Math.max(1, names.length) > 74 &&
                    <span className="sales-margin-column-value" style={{top:(Number(segment[metric]) < 0 ? segment.top + segment.height : segment.top) + '%'}}>{salesMarginText(segment)}</span>}
                  {Number(segment[metric]) === 0 && <span className="sales-zero-tick" style={{ top: scale.zero + '%' }} />}
                </>}
              {single && mode !== 'overview' ? <span className="sales-column-name">{segment.store}</span> : null}
            </Column>;})}</span>}
            {unknown && !month.missingLedger && !segments.length ? <span className="sales-unknown-mark" style={{ top: Math.min(scale.zero, 94) + '%' }}>·</span> : null}
          </div>;
        })}</div>
      </div></div>
    </div>
    <TrendChartWindow view={view} showRangeShortcuts={showRangeShortcuts} first={visible[0]?.period} last={visible.at(-1)?.period} />
    {visible.length === 1 && months.length > 1 && <MonthSummary month={visible[0]} />}
    {active && <SalesChartTooltip anchor={anchor} entryRatio={entryRatio}><div className="sales-hover-summary" role="status">
      <strong>{active.period}{activeStore ? ' · '+activeStore.store : ''}</strong>
      {activeStore ? <><span>{salesPair(activeStore,metric,active.hasDispatch)}</span>
        {metric==='profitExact' && <span>{salesPair(activeStore,'revenueExact')}</span>}</> : showBreakdown ? <DispatchProfitSummary totals={active.monthTotalsExact} stores={mode === 'overview' ? [] : storeRows} /> : <>
        <span>{active.missingLedger ? '未导入账本，不计入合计。' : active.missingStore || active.coverage === 'unknown' ? '数据待查，未按零计算。' : salesPair(active.monthTotalsExact, metric)}</span>
        {mode !== 'overview' && storeRows.map(segment => <small key={segment.key}><i style={{ background: salesStoreColor(segment.store) }} />{segment.store} · {salesPair(segment, metric)}</small>)}
      </>}
      {active.unlocated ? <span>{active.unlocated} 条记录未定位到日期，已计入本月。</span> : null}
    </div></SalesChartTooltip>}
  </section>;
}
