import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Decimal from 'decimal.js';
import { ArrowLeft, ChevronRight, X } from 'lucide-react';
import { Button } from '../components/UI';
import { salesStoreColor, salesStoreKey } from '../domain/salesChartModel';
import { revealListStart } from '../lib/pageListScroll';
import { combinedProfit, skuProfitBreakdown } from '../domain/salesProfitAnalysis';
import { amountText, groupedAmount, sumCostAmounts, trendMoney as money } from '../domain/profitAmounts';
import { linkTrendRow } from '../domain/trendCatalog';
import ProfitableSkcs from './ProfitableSkcs';
import ShopProfitTable from '../components/ShopProfitTable';
import { profitRateValue, salesMarginText, salesProductProfit, shopProfitRate, shopTotalLabel } from '../domain/shopProfitBreakdown';

const Exact = Decimal.clone({ precision: 80 });
const EMPTY_STATE = { query: '', page: 0, scrollLeft: 0, lossOnly: false };
export const showSalesValue = value => value == null ? '待查' : amountText(value);
export const groupedSalesValue = value => value == null ? '待查' : groupedAmount(value);
const tieKey = (a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
const loss = row => row.profitExact != null && new Exact(row.profitExact).lt(0);
const shopName = store => /店(?:铺)?$/.test(store) ? store : store+'店';
function periodName(value) {
  const [year,month,day] = value.split('-');
  return year+'年'+Number(month)+'月'+(day ? Number(day)+'日' : '');
}
function averagePriceText(value) {
  if (value == null) return '待查';
  const price = new Exact(value);
  const rounded = price.toDecimalPlaces(4, Exact.ROUND_HALF_UP);
  return (rounded.isZero() && !price.isZero() ? price.toSignificantDigits(2) : rounded).toFixed();
}
export function DispatchSummary({ totals, undated, multiple = false, grouped = false, recordedMonths, totalMonths }) {
  const sales = totals?.dispatchAmountExact == null ? totals?.profitExact : totals.salesProfitExact;
  const quantity = totals?.dispatchQuantityExact ?? 0;
  return <div className="sales-dispatch-summary"><span>销售商品利润 <b>{money(sales)}</b></span><span>代发仓储节省 <b>{money(totals?.dispatchAmountExact ?? 0)}</b> · {grouped ? groupedSalesValue(quantity) : quantity} 件{totalMonths > 1 && ' · 已录 '+recordedMonths+'/'+totalMonths+' 个月'}</span>{Number(undated) > 0 && <small>{multiple ? '期间' : '本月'} {undated} 件缺登记日期，仅计入月度合计。</small>}</div>;
}
const productViews = { skc: '全部商品（按 SKC）', sku: '全部 SKU', earning: '盈利 SKU', loss: '亏损 SKU', pending: '成本待核 SKU' };
function valueTotal(rows, metric) {
  return metric === 'profitExact' ? combinedProfit(rows) : rows.reduce((sum, row) => sum.plus(row[metric]), new Exact(0)).toFixed();
}
function matchesProductView(row, view) {
  if (view === 'pending') return row.profitExact == null;
  if (view === 'loss') return loss(row);
  if (view === 'earning') return row.profitExact != null && new Exact(row.profitExact).gt(0);
  return true;
}

const skcColor = key => {
  let hash = 2166136261;
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `hsl(${(hash >>> 0) % 360} 68% 48%)`;
};
function pieComposition(rows, metric, total) {
  const profit = metric === 'profitExact';
  const metricName = profit ? '利润' : metric === 'revenueExact' ? '销售额' : '销量';
  const losses = profit ? rows.filter(loss) : [];
  const empty = { metricName, slices: [], losses };
  if (total == null || !rows.length || rows.some(row => row[metric] == null)) return empty;
  const sum = profit ? combinedProfit(rows) : rows.reduce((value, row) => value.plus(row[metric]), new Exact(0));
  if (!new Exact(total).eq(sum)) return empty;
  if (!profit && rows.some(row => new Exact(row[metric]).lt(0))) return empty;

  const positive = rows.filter(row => new Exact(row[metric]).gt(0));
  const lossPie = profit && !positive.length && losses.length > 0;
  const members = lossPie ? losses : positive;
  if (!members.length) return empty;
  const basis = profit ? new Exact(combinedProfit(members)).abs() : new Exact(total);
  let angle = -Math.PI / 2;
  const point = value => [100 + 90 * Math.cos(value), 100 + 90 * Math.sin(value)].join(',');
  const slices = members.map(row => {
    const share = new Exact(row[metric]).abs().div(basis);
    const start = angle;
    angle += share.toNumber() * Math.PI * 2;
    const path = 'M100,100 L' + point(start) + ' A90,90 0 ' + (share.gt(0.5) ? 1 : 0) + ',1 ' + point(angle) + ' Z';
    return { row, path, percent: share.times(100).toDecimalPlaces(1).toFixed() };
  });
  return { metricName: lossPie ? '亏损额' : profit && losses.length ? '盈利额' : metricName, slices, losses };
}

function StoreComposition({ rows, total, status, metric, chosenStore, skuView, activateStore, highlightRow, highlighted }) {
  const products = Boolean(chosenStore), profit = metric === 'profitExact';
  const { metricName, slices, losses } = useMemo(() => pieComposition(rows, metric, total), [rows, metric, total]);
  const [showRanking, setShowRanking] = useState(false);
  const dense = products && slices.length > 24;
  const ranked = useMemo(() => dense && showRanking ? [...slices].sort((a,b) =>
    new Exact(b.row[metric]).abs().cmp(new Exact(a.row[metric]).abs()) || tieKey(a.row,b.row)
  ).slice(0,6) : [], [slices, dense, showRanking, metric]);
  const label = item => products ? [item.productName, skuView && item.specifications, skuView ? item.platformSku || 'SKU 待查' : item.platformSkc || item.platformSkus?.join('、') || 'SKC 待补充'].filter(Boolean).join(' · ') : item.store;
  const choose = item => products ? highlightRow(item.key) : activateStore(item);
  const selected = rows.find(row => row.key === highlighted);
  const selectedSlice = slices.find(slice => slice.row.key === highlighted);
  const storePreview = !products && selected;
  const lossTotal = losses.length ? combinedProfit(losses) : null;
  let selectionNote = '点击扇区定位商品';
  if (selectedSlice) selectionNote = '选中商品占' + metricName + '的 ' + selectedSlice.percent + '%';
  else if (profit && selected?.profitExact != null) {
    selectionNote = loss(selected) && lossTotal != null ? '选中商品占亏损额的 ' + new Exact(selected.profitExact).div(lossTotal).times(100).toDecimalPlaces(1).toFixed() + '%'
      : '选中商品利润 ' + money(selected.profitExact);
  }
  const category = products ? (skuView ? 'SKU' : 'SKC') : '店铺';
  const heading = profit ? (metricName === '亏损额' ? '亏损构成' : metricName === '盈利额' ? '盈利构成' : '利润构成') : category + ' 构成';
  const positiveLeader = products && profit ? slices.reduce((best, {row}) => new Exact(row.profitExact).gt(best?.profitExact ?? 0) ? row : best, null) : null;
  const lossLeader = products ? losses.reduce((worst, row) => !worst || new Exact(row.profitExact).lt(worst.profitExact) ? row : worst, null) : null;
  const link = (caption, row) => <button type="button" aria-label={caption + '，' + label(row)} onClick={() => choose(row)}>{caption}</button>;
  return <aside className="sales-period-composition" aria-label={heading}>
    <h3>{heading}</h3>
    {slices.length ? <svg className="sales-store-pie" viewBox="0 0 200 200" role="group" aria-label={metricName + category + '构成'}>
      {slices.map(({ row, path, percent }) => {
        const name = label(row) + ' ' + (profit ? money(row[metric]) : showSalesValue(row[metric])) + '，占' + metricName + ' ' + percent + '%';
        const props = { fill: products ? skcColor(row.key) : salesStoreColor(row.store), role: 'button', tabIndex: 0,
          'aria-label': name, 'aria-pressed': highlighted === row.key, onClick: () => choose(row),
          onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!event.repeat) choose(row); } } };
        return slices.length === 1 ? <circle key={row.key} cx="100" cy="100" r="90" {...props}><title>{name}</title></circle>
          : <path key={row.key} d={path} {...props}><title>{name}</title></path>;
      })}
    </svg> : <p className="sales-pie-fallback" role="status">{status === 'unknown' ? '数据待查，暂无可用占比。' : profit
      ? (total != null && new Exact(total).isZero() && rows.every(row => row.profitExact != null && new Exact(row.profitExact).isZero()) ? '商品利润为 0，暂无金额占比。' : '暂无可核实的利润占比。')
      : '含负值、合计非正或构成不完整，不绘制扇形占比。'}</p>}
    {!products && slices.length > 0 && <ul className="sales-share-legend" aria-label={metricName + '店铺占比'}>
      {slices.map(({row,percent}) => <li key={row.key}>
        <button type="button" onClick={()=>choose(row)} aria-label={'查看' + shopName(row.store) + '，占' + metricName + ' ' + percent + '%'}>
          <i className="sales-row-swatch" style={{background:salesStoreColor(row.store)}} />
          <span title={row.store}>{row.store}</span><b>{percent}%</b>
        </button>
      </li>)}
    </ul>}
    {(products || storePreview || lossTotal != null) && <div className="sales-composition-notes">
      {storePreview && <div className="sales-store-preview">
        <div role="status"><strong>{shopName(storePreview.store)}</strong><br />
          {metric === 'quantityExact' ? showSalesValue(storePreview[metric]) + ' 件' : money(storePreview[metric])}{selectedSlice && ' · 占' + metricName + ' ' + selectedSlice.percent + '%'}
        </div>
        <div className="sales-composition-links"><button type="button" data-store-key={salesStoreKey(storePreview.store)} onClick={() => activateStore(storePreview)}>查看商品明细<ChevronRight size={14} aria-hidden="true" /></button></div>
      </div>}
      {products && slices.length > 0 && <p className="sales-chart-note">{selectionNote}</p>}
      {lossTotal != null ? <p>{products ? '亏损合计' : '亏损店铺合计'} <b className="sales-loss">{money(lossTotal)}</b></p> : null}
      {profit && (positiveLeader || lossLeader) ? <div className="sales-composition-links">{positiveLeader && link('利润最高', positiveLeader)}{lossLeader && link('亏损最多', lossLeader)}</div> : null}
      {products && profit && selected?.profitExact != null && new Exact(selected.quantityExact).gt(0) ? <p>选中商品每件利润 <b>{money(new Exact(selected.salesProfitExact ?? selected.profitExact).div(selected.quantityExact))}</b></p> : null}
    </div>}
    {dense && <button type="button" className="sales-composition-toggle" aria-expanded={showRanking}
      onClick={()=>setShowRanking(value => !value)}>{showRanking ? '收起占比前六' : '查看占比前六'}</button>}
    {ranked.length > 0 && <ol className="sales-contribution-ranks" aria-label={metricName + '占比前六'}>
      {ranked.map(({row,percent}) => <li key={row.key}><button type="button" aria-pressed={highlighted===row.key}
        title={label(row)} onClick={()=>choose(row)}><span>{label(row)}</span><strong>{percent}%</strong>
        <i aria-hidden="true"><i style={{width:percent+'%'}} /></i></button></li>)}
    </ol>}
  </aside>;
}

function StoreTrendRates({row, profit}) {
  const store = row.store;
  const sources = row.salesSources;
  const total = { kind:'total', label:shopTotalLabel(store), revenueExact:row.revenueExact, profitExact:profit };
  const sections = [
    ...(sources.main ? [{...sources.main, kind:'main', label:store}] : []),
    {...sources.procurement, kind:'procurement', label:store+'代采'},
  ];
  return <ShopProfitTable initiallyExpanded profitLabel="商品利润" groups={[{store,hasProcurement:true,sections,total}]}/>;
}

export default function SalesPeriodDetails({ comparison, metricPicker, selection, data, error, metric, marginView, chosenStore, onChooseStore, productView, state, onStateChange, onBack, onTrend, periods, onPeriodChange, unitCosts, catalog, onOpenProduct, onOpenProfit }) {
  const { date, period } = selection;
  const label = date || period;
  const headingRef = useRef(null), sectionRef = useRef(null);
  const [reservedHeight, setReservedHeight] = useState(0);
  const headingId = useId();
  const selectedTotals = chosenStore && data?.status !== 'unknown' ? data?.stores.find(item => salesStoreKey(item.store) === chosenStore) : null;
  const hasShopSales = selectedTotals?.hasPriced != null && !selectedTotals.dispatchOnly;
  const splitShop = !selection.saleSource && hasShopSales && Boolean(selectedTotals.salesSources?.procurement);
  const salesProfit = salesProductProfit(selectedTotals);
  const loading = !data && !error;
  const periodTotalLabel = chosenStore ? '店铺合计' : (date ? '当日' : '当月') + (data?.hasStoreSelection ? '所选店铺合计' : '全部店铺合计');
  const totals = data?.status === 'unknown' ? null : chosenStore ? selectedTotals ?? (data?.status === 'known_zero' ? data.totalsExact : null) : data?.totalsExact;
  const firstReveal = useRef(true);
  useLayoutEffect(() => {
    if (loading || !firstReveal.current) return;
    firstReveal.current = false;
    headingRef.current?.focus({ preventScroll: true });
    const section = sectionRef.current;
    if (section && (section.getBoundingClientRect().top > 120 || section.getBoundingClientRect().top < 45)) {
      section.scrollIntoView?.({block:'start'});
    }
  }, [loading]);

  function switchPeriod(next) {
    if (!next) return;
    // A shorter loading or empty state must leave enough document height for this scroll position.
    const scroller = document.scrollingElement ?? document.documentElement;
    const belowViewport = Math.max(0, scroller.scrollHeight - (document.documentElement.clientHeight || window.innerHeight) - scroller.scrollTop);
    setReservedHeight(Math.max(0, Math.ceil(sectionRef.current.getBoundingClientRect().height - belowViewport)));
    onPeriodChange(next);
  }

  return <section ref={sectionRef} className="sales-day-details sales-period-details" aria-labelledby={headingId} style={reservedHeight ? { minHeight: reservedHeight } : undefined}
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); onBack(); } }}>
    <div className="sales-detail-toolbar">
      <nav className="sales-detail-path" aria-label="分析路径">
        <Button onClick={onBack}><ArrowLeft size={16} />{onTrend ? '返回店铺' : '返回趋势'}</Button>
        {onTrend ? <button type="button" className="sales-trend-shortcut" onClick={onTrend} aria-label="直接返回趋势">趋势</button> : null}
      </nav>
      <div className="sales-period-navigation">
        <div className="sales-range-fields is-detail">{metricPicker}</div>
        <select aria-label={date ? '选择日期' : '选择月份'} value={label} onChange={event => switchPeriod(periods.find(item => (item.date || item.period) === event.target.value))}>
          {periods.map(item => <option key={item.date || item.period} value={item.date || item.period}>{item.date || item.period}{item.ledgerId.startsWith('missing:') && ' · 未导入'}</option>)}
        </select>
      </div>
    </div>
    <div className="sales-details-heading"><div>
      <h3 id={headingId} ref={headingRef} tabIndex={-1} aria-live="polite">{periodName(label)} · {selection.saleSource === 'procurement' ? '代采 · ' : selection.saleSource === 'main' ? '主店 · ' : ''}{chosenStore ? shopName(selectedTotals?.store ?? chosenStore)+'商品明细' : '店铺明细'}</h3>
      {data && <p className={chosenStore ? 'sales-selected-store-totals' : undefined}>{periodTotalLabel} · {metric === 'profitExact' && <>{data.hasDispatch ? '利润贡献' : '商品利润'} <b>{money(totals?.profitExact)}</b> · </>}
        销售原额 <b>{totals?.revenueExact == null ? '待查' : money(totals.revenueExact)}</b> · 销量 <b>{totals?.quantityExact == null ? '待查' : showSalesValue(totals.quantityExact) + ' 件'}</b>
        {hasShopSales && !splitShop && <> · 商品利润率 <b>{shopProfitRate(salesProfit,selectedTotals.revenueExact)}</b></>}</p>}
      {data?.hasDispatch && <DispatchSummary totals={totals ?? (chosenStore ? data.dispatchStores?.find(row => salesStoreKey(row.store) === chosenStore) : data.totalsExact)} undated={chosenStore ? data.undatedDispatchByStore?.[chosenStore] : data.undatedDispatchQuantity} />}
    </div>{data && comparison}</div>
    {splitShop && <StoreTrendRates row={selectedTotals} profit={salesProfit}/>}
    {loading ? <div className="sales-details-loading" aria-busy="true"><p role="status">正在读取 {label} {chosenStore ? '商品' : '店铺'}明细...</p></div>
      : error ? <p role="alert">{error}</p>
      : <SalesDetailList key={date ?? selection.ledgerId} {...{ data, metric, marginView, chosenStore, selectedTotals, onChooseStore, productView, state, onStateChange, unitCosts, catalog, onOpenProduct, onOpenProfit }} />}
  </section>;
}

function BreakdownAmount({ row, mode, activateStore }) {
  const summary = row.breakdown;
  const earning = mode === 'earning';
  const count = earning ? summary?.earned : summary?.lost;
  const amount = earning ? summary?.earningExact : summary?.lossExact;
  return count ? <button className={'sales-amount-link' + (earning ? '' : ' sales-loss')} type="button"
    aria-label={shopName(row.store) + '，查看' + productViews[mode] + '，' + count + ' 个'}
    aria-description={money(amount)} title={amount ?? undefined}
    onClick={event => { event.stopPropagation(); activateStore(row, mode); }}>
    <span>{money(amount)}</span><small>{count} 个 SKU</small>
  </button> : amount == null ? '待核' : money(amount);
}

function SalesDetailList({ data, metric, marginView, chosenStore, selectedTotals, onChooseStore, productView, state, onStateChange, unitCosts, catalog, onOpenProduct, onOpenProfit }) {
  const { query, page, scrollLeft, lossOnly: savedLossOnly } = { ...EMPTY_STATE, ...state };
  const skuView = Boolean(chosenStore && productView !== 'skc');
  const isSkuSubset = skuView && ['earning', 'loss', 'pending'].includes(productView);
  const hasSkuDetail = Boolean(selectedTotals?.skuRows);
  const comparison = !chosenStore && metric === 'profitExact' && data.stores?.some(item => item.breakdown);
  const quantityFirst = metric === 'quantityExact';
  const lossOnly = Boolean(chosenStore && data.hasProfitAnalysis && savedLossOnly && !skuView);
  const savedSort = state?.sort;
  const defaultSort = marginView && data.hasProfitAnalysis ? 'marginLow' : productView === 'loss' && metric === 'profitExact' ? 'lossFirst' : metric;
  const requestedSort = savedSort ?? defaultSort;
  const sort = !data.hasProfitAnalysis && ['profitExact','lossFirst','marginLow','marginHigh'].includes(requestedSort) ? 'revenueExact' :
    requestedSort === 'skuLoss' && !comparison ? defaultSort : requestedSort;
  const searchId = useId(), sortId = useId(), searchRef = useRef(null), tableRef = useRef(null);
  const previousPage = useRef(page);
  const [highlighted, setHighlighted] = useState(null);
  const storeRows = useMemo(() => {
    if (!chosenStore) return data.stores ?? [];
    const rows = skuView ? (selectedTotals?.skuRows ?? []).filter(row => matchesProductView(row, productView))
      : data.rows.filter(row => salesStoreKey(row.store) === chosenStore);
    return rows.map(row => linkTrendRow(row, catalog));
  }, [data.rows, data.stores, chosenStore, skuView, selectedTotals, productView, catalog]);
  const scopeBreakdown = useMemo(() => comparison && storeRows.every(row => row.breakdown)
    ? skuProfitBreakdown(storeRows.flatMap(row => row.skuRows)) : null, [comparison, storeRows]);
  const subsetAmounts = useMemo(() => {
    if (!isSkuSubset || !storeRows.length) return null;
    return {
      revenue: valueTotal(storeRows, 'revenueExact'),
      warehouse: valueTotal(storeRows, 'warehouseCostExact'),
      purchase: storeRows.every(row => row.purchaseCostExact != null) ? sumCostAmounts(storeRows, 'purchaseCostExact').decimal() : null,
      profit: combinedProfit(storeRows),
    };
  }, [storeRows, isSkuSubset]);
  const sortedRows = useMemo(() => {
    const ascending = ['lossFirst','skuLoss','marginLow'].includes(sort);
    const byRate = sort === 'marginLow' || sort === 'marginHigh';
    const value = row => byRate ? profitRateValue(salesProductProfit(row),row.revenueExact) :
      sort === 'skuLoss' ? row.breakdown?.lossExact : row[sort === 'lossFirst' ? 'profitExact' : sort];
    return storeRows.toSorted((a, b) => {
      const left = value(a), right = value(b);
      if ((left == null) !== (right == null)) return left == null ? 1 : -1;
      return (ascending ? 1 : -1) * new Exact(left ?? 0).cmp(right ?? 0) || tieKey(a, b);
    });
  }, [storeRows, sort]);
  const filtered = useMemo(() => {
    const search = query.trim().normalize('NFKC').toLocaleLowerCase();
    const rows = lossOnly ? sortedRows.filter(loss) : sortedRows;
    return search ? rows.filter(row => [row.platformSkc || 'SKC 待补充', row.platformSku, row.store, row.archiveSearch, ...(row.platformSkus ?? [])].some(value => value && String(value).normalize('NFKC').toLocaleLowerCase().includes(search))) : rows;
  }, [sortedRows, query, lossOnly]);
  const pageSize = chosenStore ? 5 : 8;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize)), current = Math.min(page, pages - 1);
  const countUnit = skuView ? '个 SKU' : chosenStore ? '款商品' : '家店铺';
  const isFiltered = Boolean(query.trim() || lossOnly);
  const pageRows = data.status === 'unknown' ? [] : filtered.slice(current * pageSize, (current + 1) * pageSize);
  useLayoutEffect(() => { if (page !== current) onStateChange({ page: current }); }, [page, current, onStateChange]);
  useLayoutEffect(() => { if (tableRef.current) tableRef.current.scrollLeft = scrollLeft; }, [scrollLeft]);
  useLayoutEffect(() => {
    if (previousPage.current !== current) revealListStart(tableRef.current);
    previousPage.current = current;
  }, [current]);
  const pendingProductFocus = useRef(null);
  function focusProductRow(button) {
    button?.focus({ preventScroll: true });
    button?.closest('tr').scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  function highlightRow(key) {
    const filteredIndex = filtered.findIndex(row => row.key === key);
    const index = filteredIndex >= 0 ? filteredIndex : sortedRows.findIndex(row => row.key === key);
    if (index < 0) return;
    setHighlighted(key);
    const targetPage = Math.floor(index / pageSize);
    if (filteredIndex >= 0 && targetPage === current) {
      if (chosenStore) focusProductRow(tableRef.current?.querySelectorAll('.sales-product-entry')[index % pageSize]);
      return;
    }
    if (chosenStore) pendingProductFocus.current = key;
    else previousPage.current = targetPage;
    onStateChange(filteredIndex >= 0 ? { page: targetPage } : { query: '', lossOnly: false, page: targetPage, scrollLeft: 0 });
  }
  useLayoutEffect(() => {
    if (pendingProductFocus.current !== highlighted || !highlighted) return;
    pendingProductFocus.current = null;
    focusProductRow(tableRef.current?.querySelector('.sales-product-entry[aria-pressed="true"]'));
  }, [highlighted, current, query]);
  function activateStore(row, mode = 'skc') {
    if (highlighted === row.key) onChooseStore(salesStoreKey(row.store), mode);
    else highlightRow(row.key);
  }
  function selectRow(event, row) {
    event.currentTarget.querySelector('button').focus({ preventScroll: true });
    if (chosenStore) setHighlighted(row.key);
    else activateStore(row);
  }
  return <>
    {data.status !== 'unknown' && data.missingStores?.length > 0 ? <p role="status">{data.missingStores.join('、')} {data.date ? '当日' : '本月'}无销售记录。合计仅含有记录的店铺。</p> : null}
    {data.unlocatedCount ? <p role="status">{data.date ? '仅含已定位到当天的记录；另有' : '本月包含'} {data.unlocatedCount} 条未定位到日期的记录。</p> : null}
    <div className={'sales-period-layout' + (chosenStore ? ' is-products' : '')}>
      <StoreComposition key={JSON.stringify([chosenStore,skuView,metric])} rows={data.status === 'unknown' ? [] : storeRows} total={skuView ? valueTotal(storeRows, metric) : (chosenStore ? selectedTotals : data.totalsExact)?.[metric]} status={data.status}
        {...{ metric, chosenStore, skuView, activateStore, highlightRow, highlighted }} />
      <div className="sales-period-products">
        <div className="sales-list-heading">
          <h3>{chosenStore ? shopName(selectedTotals?.store ?? chosenStore) + ' · ' + (skuView ? productViews[productView] : '商品明细') : (data.hasStoreSelection ? '当期所选店铺' : '当期全部店铺')}</h3>
          {data.status !== 'unknown' && <output className="sales-result-count">{isFiltered ? `匹配 ${filtered.length}/${storeRows.length}` : `共 ${storeRows.length}`} {countUnit}</output>}
        </div>
        {scopeBreakdown && <p className="sales-list-scope">{scopeBreakdown.pending > 0 && '已核部分 · '}盈利 SKU 合计 {money(scopeBreakdown.earningExact)} · 亏损 SKU 合计 <b className="sales-loss">{money(scopeBreakdown.lossExact)}</b>{scopeBreakdown.pending > 0 && ' · ' + scopeBreakdown.pending + ' 个 SKU 待核'}</p>}
        {subsetAmounts ? <p className="sales-list-scope">{productViews[productView]} 合计 · 销售原额 {money(subsetAmounts.revenue)} · 采购成本 {money(subsetAmounts.purchase)} · 仓储费 {money(subsetAmounts.warehouse)} · 商品利润 {money(subsetAmounts.profit)}</p>
          : chosenStore && selectedTotals && data.hasProfitAnalysis && !isSkuSubset && <p className="sales-list-scope">店铺采购成本 {money(selectedTotals.purchaseCostExact)} · 仓储费 {money(selectedTotals.warehouseCostExact)}</p>}
        {data.status === 'unknown' ? <p role="status">{data.availability === 'future' ? '该日期尚未发生，未按零计算。' : data.availability === 'unobserved' ? '该日期尚未统计，未按零计算。' : data.availability === 'uncovered' ? '该日期未覆盖，销售额与销量待查。' : '期间数据待查，空白未按零计算。'}</p> : <>
          {data.status === 'known_zero' ? <p>{data.date ? '当天' : '本月'}已知销售额与销量为 0，无商品记录。</p> : null}
          <div className="sales-details-controls">
            <div className="sales-detail-search">
              <label htmlFor={searchId}>{chosenStore ? '查找商品' : '查找店铺'}</label>
              <input id={searchId} ref={searchRef} value={query} placeholder={chosenStore ? '商品名、规格、SKC 或 SKU' : '店铺名称'} onChange={event => onStateChange({ query: event.target.value, page: 0, scrollLeft: 0 })} />
              {query && <button type="button" className="icon-button" aria-label="清空搜索" title="清空搜索" onClick={() => {
                onStateChange({ query: '', page: 0, scrollLeft: 0 });
                searchRef.current?.focus({ preventScroll: true });
              }}><X size={16} aria-hidden="true" /></button>}
            </div>
            <label htmlFor={sortId}>排序<select id={sortId} aria-label="排序" value={sort} onChange={event => onStateChange({ sort: event.target.value, page: 0, scrollLeft: 0 })}>{data.hasProfitAnalysis ? <>
              <option value="profitExact">利润从高到低</option><option value="lossFirst">利润从低到高</option>
              <option value="marginLow">利润率从低到高</option><option value="marginHigh">利润率从高到低</option>
            </> : null}{comparison && <option value="skuLoss">SKU 亏损额从多到少</option>}<option value="revenueExact">销售额从高到低</option><option value="quantityExact">销量从高到低</option></select></label>
            {chosenStore && !hasSkuDetail && !skuView && data.hasProfitAnalysis && <Button aria-pressed={Boolean(lossOnly)} onClick={() => onStateChange({ lossOnly: !lossOnly, page: 0, scrollLeft: 0 })}>只看亏损</Button>}
          </div>
          <div className={'sales-day-table' + (data.hasProfitAnalysis ? ' has-profit-columns' : '')} ref={tableRef} onScroll={event => onStateChange({ scrollLeft: event.currentTarget.scrollLeft })}>
            <table>
              <thead><tr><th>{chosenStore ? (skuView ? 'SKU / SKC' : 'SKC / SKU') : '店铺'}</th>
                {comparison ? <><th>盈利 SKU</th><th>亏损 SKU</th><th>{data.hasDispatch && !skuView ? '利润贡献' : '商品利润'}</th></> : data.hasProfitAnalysis ? <>
                  <th>{quantityFirst ? '销量' : '销售原额'}<small>{quantityFirst ? '销售原额' : '销量'}{chosenStore && ' · 均价'}</small></th>
                  <th>采购成本<small>仓储费</small></th><th>{data.hasDispatch && !skuView ? '利润贡献' : '商品利润'}</th>
                </> : <><th>{quantityFirst ? '销量' : '销售原额'}</th><th>{quantityFirst ? '销售原额' : '销量'}</th>{chosenStore && <th>均价</th>}</>}
                {data.hasProfitAnalysis && <th scope="col" className="sales-margin-col">商品利润率</th>}
              </tr></thead>
              <tbody>{pageRows.map(row => <tr key={row.key} onClick={event => selectRow(event, row)} data-highlighted={highlighted === row.key || undefined}
                onKeyDown={event => { if (!chosenStore && event.key === 'Enter' && event.repeat) event.preventDefault(); }}>
                <td>{chosenStore
                  ? <><button className="sales-product-entry" type="button" aria-pressed={highlighted === row.key}>
                    <strong><i className="sales-row-swatch" style={{ background: skcColor(row.key) }} /><span>{row.productName || (skuView ? row.platformSku || 'SKU 待查' : row.platformSkc || 'SKC 待补充')}</span></strong>
                    {row.specifications && <small className="trend-specs" title={row.specifications}>{row.specifications}</small>}
                    {row.productName && <small>{skuView ? row.platformSku : row.platformSkc}</small>}
                    <small>{skuView ? row.platformSkc || 'SKC 待补充' : row.platformSkus?.join('、') || (row.dispatchOnly ? '仅有代发记录' : 'SKU 待查')}</small>
                  </button>
                  {row.productId && onOpenProduct && <span data-skc={row.platformSkc}>
                    <button type="button" data-trend-action="archive" className="inline-link trend-archive-link"
                      aria-label={'查看商品档案 ' + (skuView ? row.platformSku : row.platformSkc)}
                      onClick={event => { event.stopPropagation(); onOpenProduct(row.productId,[row.store],row.platformSkc,'archive'); }}>商品档案 ↗</button>
                  </span>}</>
                  : <button className="sales-store-entry" type="button" data-store-key={salesStoreKey(row.store)} aria-pressed={highlighted === row.key}>
                    <i className="sales-row-swatch" style={{ background: salesStoreColor(row.store) }} />{row.store} ›
                  </button>}{comparison && <small>{groupedSalesValue(row.quantityExact)} 件 · {money(row.revenueExact)}</small>}</td>
                {comparison ? <>
                  <td><BreakdownAmount row={row} mode="earning" activateStore={activateStore} /></td>
                  <td><BreakdownAmount row={row} mode="loss" activateStore={activateStore} /></td>
                  <td title={row.profitExact ?? undefined} className={'sales-profit-cell' + (loss(row) ? ' sales-loss' : '')}>{money(row.profitExact)}{row.dispatchQuantityExact && <small>代发 {money(row.dispatchAmountExact)}</small>}
                    {row.breakdown?.pending > 0 && <small><button className="sales-amount-link" type="button" aria-label={shopName(row.store) + '，查看待核 SKU'} onClick={event => { event.stopPropagation(); activateStore(row, 'pending'); }}>{row.breakdown.pending} 个待核</button></small>}</td>
                </> : data.hasProfitAnalysis ? <>
                  <td>{quantityFirst ? showSalesValue(row.quantityExact)+' 件' : money(row.revenueExact)}<small>{quantityFirst ? money(row.revenueExact) : showSalesValue(row.quantityExact)+' 件'}{chosenStore && <span title={row.averagePriceExact ?? '待查'}> · {row.averagePriceExact == null ? '待查' : '¥' + averagePriceText(row.averagePriceExact)}</span>}</small></td>
                  <td>{money(row.purchaseCostExact)}<small>{money(row.warehouseCostExact)}</small></td>
                  <td title={row.profitExact ?? undefined} className={'sales-profit-cell' + (loss(row) ? ' sales-loss' : '')}>{money(row.profitExact)}{row.dispatchQuantityExact && <small>代发 {money(row.dispatchAmountExact)}</small>}</td>
                </> : <>
                  <td>{quantityFirst ? showSalesValue(row.quantityExact) : money(row.revenueExact)}</td><td>{quantityFirst ? money(row.revenueExact) : showSalesValue(row.quantityExact)}</td>
                  {chosenStore && <td title={row.averagePriceExact ?? '待查'}>{averagePriceText(row.averagePriceExact)}</td>}
                </>}
                {data.hasProfitAnalysis && <td className="sales-margin-col" title="销售商品利润 ÷ 销售原额">{salesMarginText(row)}</td>}
              </tr>)}</tbody>
            </table>
          </div>
          {!filtered.length && data.status !== 'known_zero' ? <p>{skuView && !storeRows.length && selectedTotals ? '该店本期没有' + productViews[productView] + '。' : chosenStore && !storeRows.length ? '该店在此期间无商品记录，不能据此认定销售为零。' : lossOnly ? '当前范围没有匹配的已核亏损项。' : query ? '没有匹配的结果，可清空搜索。' : '当前范围无销售明细。'}</p> : null}
          {pages > 1 && <div className="sales-pagination"><Button disabled={!current} onClick={() => onStateChange({ page: current - 1 })}>上一页</Button><span>第 {current + 1}/{pages} 页 · 每页 {pageSize} 项</span><Button disabled={current + 1 >= pages} onClick={() => onStateChange({ page: current + 1 })}>下一页</Button></div>}
        </>}
      </div>
    </div>
    {data.status === 'data' && data.hasProfitAnalysis && !skuView && <ProfitableSkcs hasDispatch={data.hasDispatch} rows={chosenStore ? storeRows : data.rows} {...{ unitCosts, catalog, onOpenProduct, onOpenProfit, state, onStateChange }} />}
  </>;
}
