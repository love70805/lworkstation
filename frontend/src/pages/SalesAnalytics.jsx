import { buildSalesMonth, salesScale, salesGroupedScale, salesStoreKey, salesStoreColor, salesMonthRange, salesOverviewMonths, assignSalesStoreColors } from '../domain/salesChartModel';
import { SalesMonthChart, SalesGroupedMonthChart } from './SalesMonthChart';
import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Panel } from '../components/UI';
import SalesReconciliation from '../components/SalesReconciliation';
import { readLedgerSalesAnalytics, readWorkspaceSalesMonths, readLedgerPeriodSalesDetails } from '../data/repositories/salesAnalyticsRepository';
import { readSalesProfitAnalysis } from '../data/repositories/salesProfitAnalysisRepository';
import { readSalesCatalogLinks } from '../data/repositories/selectionRepository';
import { readTrendCheckpoint, saveTrendCheckpoint } from '../lib/trendNavigation';
import Decimal from 'decimal.js';
import SalesPeriodDetails, { DispatchSummary, groupedSalesValue } from './SalesPeriodDetails';
import { combinedProfit, withChartProfit, withDetailProfit } from '../domain/salesProfitAnalysis';

const Exact = Decimal.clone({ precision: 80 });
const workspaceColors = new Map();
const empty = [];
const ranges = [[1, '一个月'], [6, '半年'], [12, '一年']];
const detailKey = (period, storeKey, productView = 'skc') => JSON.stringify([period.ledgerId, period.date, storeKey, period.storeKeys, storeKey ? productView : null]);

function storeTotals(rows) {
  if (!rows.length) return { revenueExact: null, quantityExact: null, profitExact: null };
  const sum = key => rows.reduce((total, row) => total.plus(row[key] ?? 0), new Exact(0)).toFixed();
  const totals = { revenueExact: sum('revenueExact'), quantityExact: sum('quantityExact'), profitExact: combinedProfit(rows) };
  if (rows.some(row => row.dispatchAmountExact != null)) {
    totals.dispatchAmountExact = sum('dispatchAmountExact');
    totals.dispatchQuantityExact = sum('dispatchQuantityExact');
    totals.salesProfitExact = combinedProfit(rows.map(row => row.dispatchAmountExact == null ? row : { profitExact:row.salesProfitExact, profitFraction:row.salesProfitFraction }));
  }
  return totals;
}

function filterChartMonth(month, hidden, includeDays) {
  if (!month || !hidden.length || month.missingLedger || month.missingStore) return month;
  const visible = row => !hidden.includes(salesStoreKey(row.store));
  const segments = (month.monthlySegments ?? []).filter(visible);
  const undated = Object.entries(month.undatedDispatchByStore ?? {}).filter(([key]) => !hidden.includes(key));
  return { ...month, missingStore: !segments.length, monthlySegments: segments, monthTotalsExact: storeTotals(segments), undatedDispatchQuantity:undated.reduce((sum,[,qty]) => sum.plus(qty), new Exact(0)).toFixed(),
    daily: includeDays ? month.daily.map(day => {
      if (day.status !== 'data') {
        if (!day.dispatchStores) return day;
        const selected = storeTotals(day.dispatchStores.filter(visible));
        return { ...day, dispatchQuantityExact:selected.dispatchQuantityExact ?? '0', dispatchAmountExact:selected.dispatchAmountExact ?? '0' };
      }
      const selected = day.segments.filter(visible);
      // A filtered day only carries dispatch amounts from the stores still in view.
      return { ...day, dispatchAmountExact: null, dispatchQuantityExact: null, salesProfitExact: null,
        ...storeTotals(selected), segments: selected, status: selected.length ? 'data' : 'absent_store' };
    }) : month.daily,
  };
}

function ScopedSalesAnalytics({ workspaceId, ledgerId, ledgers = empty, store, stores, onStoreChange, onOpenProduct, onOpenProfit, historyEntry }) {
  const scope = JSON.stringify([workspaceId, ledgerId, store]);
  const [initial] = useState(() => readTrendCheckpoint(historyEntry,scope) ?? {});
  const pendingAnchor = useRef(initial.anchor);
  const [showQuantity, setShowQuantity] = useState(initial.showQuantity ?? false), [view, setView] = useState(initial.view ?? 'daily');
  const [selection, setSelection] = useState(initial.selection ?? null);
  const [monthMode, setMonthMode] = useState(initial.monthMode ?? 'overview');
  const [rangeLength, setRangeLength] = useState(ranges.some(([n]) => n === initial.rangeLength) ? initial.rangeLength : 6);
  const [rangeEnd, setRangeEnd] = useState(initial.rangeEnd ?? null);
  const [chartWindow, setChartWindow] = useState(initial.chartWindow ?? null);
  const [pinnedDate, setPinnedDate] = useState(initial.pinnedDate ?? null);
  if (!workspaceColors.has(workspaceId)) workspaceColors.set(workspaceId, new Map());
  const colorAssignments = useRef(workspaceColors.get(workspaceId));
  const positions = useRef(new Map()), pendingRestore = useRef(null);
  const [hiddenStores, setHiddenStores] = useState(initial.hiddenStores ?? []);
  const [listStore, setListStore] = useState(initial.listStore ?? null), [listStates, setListStates] = useState(initial.listStates ?? {});
  const [productView, setProductView] = useState(initial.productView ?? 'skc');
  const chosenStore = selection?.directStore ?? listStore;
  const [changing, setChanging] = useState(false), [storeError, setStoreError] = useState('');
  const alive = useRef(true), storeId = useId(), chartRef = useRef(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const result = useLiveQuery(async () => {
    try { return { scope, data: await readLedgerSalesAnalytics({ workspaceId, ledgerId, store }) }; }
    catch (error) { return { scope, error: error.message }; }
  }, [workspaceId, ledgerId, store]);
  const data = result?.scope === scope ? result.data : null;
  const salesMonth = useMemo(() => data ? { ...(data.chartMonth ?? buildSalesMonth(data, { store })), ledgerId } : null, [data, store, ledgerId]);
  const daily = view === 'daily';
  const choices = useMemo(() => {
    const byPeriod = new Map(ledgers.map(item => [item.period, { ledgerId: item.id, period: item.period }]));
    if (salesMonth) byPeriod.set(salesMonth.period, { ledgerId, period:salesMonth.period });
    return [...byPeriod.values()].sort((a,b) => a.period.localeCompare(b.period));
  }, [ledgers, ledgerId, salesMonth]);
  const end = choices.some(item => item.period === rangeEnd) ? rangeEnd : salesMonth?.period;
  const slots = useMemo(() => end ? salesMonthRange(choices, rangeLength, end) : [], [choices, rangeLength, end]);
  const requestedIds = JSON.stringify(slots.filter(item => !item.missingLedger).map(item => item.ledgerId));
  const monthsScope = JSON.stringify([scope, requestedIds]);
  const monthsResult = useLiveQuery(async () => {
    const ledgerIds = JSON.parse(requestedIds).filter(id => id !== ledgerId);
    if (!ledgerIds.length) return null;
    try { return { scope: monthsScope, data: await readWorkspaceSalesMonths({ workspaceId, store, ledgerIds }) }; }
    catch (error) { return { scope: monthsScope, error: error.message }; }
  }, [monthsScope]);
  const history = monthsResult?.scope === monthsScope && Array.isArray(monthsResult.data) ? monthsResult.data : empty;
  const salesRange = useMemo(() => slots.map(slot => slot.missingLedger ? slot : slot.ledgerId === ledgerId ? salesMonth
    : history.find(item => item.ledgerId === slot.ledgerId && item.period === slot.period)).filter(Boolean), [slots, ledgerId, salesMonth, history]);
  const historyPending = salesRange.length !== slots.length;
  const historyError = historyPending && monthsResult?.scope === monthsScope
    ? monthsResult.error ?? '部分月份的账本已变更，请刷新总览。' : null;

  const profitScope = JSON.stringify([monthsScope, daily]);
  const previousProfitMonths = useRef(null);
  const profitResult = useLiveQuery(async () => {
    if (!data) return null;
    const byLedger = {}, errors = {};
    for (const id of JSON.parse(requestedIds)) {
      try { byLedger[id] = await readSalesProfitAnalysis({ workspaceId, ledgerId: id, store, daily }, previousProfitMonths.current?.[id]); }
      catch (error) { errors[id] = error.message; }
    }
    previousProfitMonths.current = byLedger;
    return { scope: profitScope, byLedger, errors };
  }, [profitScope, Boolean(data)]);
  const profitData = profitResult?.scope === profitScope ? profitResult : null;
  const rangeMonths = useMemo(() => salesRange.map(item => withChartProfit(item, profitData?.byLedger[item.ledgerId])), [salesRange, profitData]);
  const actualMonths = rangeMonths.filter(item => !item.missingLedger);
  const storeNames = [...new Map(actualMonths.flatMap(item => item.monthlySegments ?? []).map(segment => [salesStoreKey(segment.store), segment.store])).values()];
  const visibleStoreKeys = storeNames.map(salesStoreKey).filter(key => !hiddenStores.includes(key));
  const noStores = storeNames.length > 0 && !visibleStoreKeys.length;
  const narrowed = visibleStoreKeys.length < storeNames.length;
  const visibleMonths = useMemo(() => rangeMonths.map(item => filterChartMonth(item, hiddenStores, daily)), [rangeMonths, hiddenStores, daily]);
  const plottedMonths = useMemo(() => {
    if (daily) return visibleMonths.slice(Math.max(0, visibleMonths.findIndex(item => !item.missingLedger)));
    // Keep even leading gaps at their calendar positions in both monthly views.
    return monthMode === 'overview' ? salesOverviewMonths(visibleMonths) : visibleMonths;
  }, [visibleMonths, daily, monthMode]);
  const selectedMonth = salesRange.find(item => item.ledgerId === selection?.ledgerId);
  const detailScope = JSON.stringify([scope, selection]);
  const needCatalog = Boolean(selection && onOpenProduct);
  const catalog = useLiveQuery(() => needCatalog ? readSalesCatalogLinks(workspaceId).catch(() => null) : null, [workspaceId, needCatalog]);
  const details = useLiveQuery(async () => {
    if (!selection) return null;
    if (selection.ledgerId.startsWith('missing:')) return { scope: detailScope, data: { period: selection.period, status: 'unknown', totalsExact: { revenueExact: null, quantityExact: null }, stores: [], rows: [] } };
    try {
      const detail = await readLedgerPeriodSalesDetails({ workspaceId, ledgerId: selection.ledgerId, store, ...(selection.date ? { date: selection.date } : {}) });
      const day = selection.date ? selectedMonth?.daily.find(item => item.date === selection.date) : null;
      if (day && !['data', 'known_zero'].includes(day.status)) return { scope: detailScope, data: { ...detail, status: 'unknown', availability: day.status, totalsExact: { revenueExact: null, quantityExact: null } } };
      return { scope: detailScope, data: detail };
    } catch (error) { return { scope: detailScope, error: error.message }; }
  }, [workspaceId, store, selection, selectedMonth]);
  const contextKey = selection ? detailKey(selection, chosenStore, productView) : 'trend';
  function remember() {
    const nodes = [];
    for (let node = chartRef.current; node; node = node.parentElement) nodes.push({ node, top: node.scrollTop, left: node.scrollLeft });
    const focus = document.activeElement;
    positions.current.set(contextKey, { x: window.scrollX, y: window.scrollY, nodes, focusLabel: focus?.getAttribute('aria-label'), storeKey: focus?.getAttribute('data-store-key'), date: focus?.getAttribute('data-date') });
  }
  function restore(key) { pendingRestore.current = key; }
  const detailReady = !selection || details?.scope === detailScope;
  useLayoutEffect(() => {
    if (pendingRestore.current !== contextKey || !detailReady) return;
    const position = positions.current.get(contextKey);
    if (!position) { pendingRestore.current = null; return; }
    const frame = requestAnimationFrame(() => {
      pendingRestore.current = null;
      const candidates = [...(chartRef.current?.querySelectorAll('button, [role="button"]') ?? [])];
      const focus = candidates.find(node => (position.date && node.getAttribute('data-date') === position.date)
        || (position.storeKey && node.getAttribute('data-store-key') === position.storeKey)
        || (position.focusLabel && node.getAttribute('aria-label') === position.focusLabel));
      focus?.focus({ preventScroll: true });
      for (const item of position.nodes) if (item.node.isConnected) { item.node.scrollTop = item.top; item.node.scrollLeft = item.left; }
      window.scrollTo(position.x, position.y);
    });
    return () => cancelAnimationFrame(frame);
  }, [contextKey, detailReady]);
  function select(next) {
    remember(); setListStore(null); setProductView('skc'); setSelection(next);
    restore(detailKey(next, next.directStore ?? null));
  }
  function selectDay(date) {
    const month = rangeMonths.find(item => item.period === date.slice(0, 7));
    if (!month || noStores) return;
    // Aggregate-only sources have no identifiable store. Keep the same store scope at month boundaries.
    const names = store === 'all' ? actualMonths.flatMap(item => item.stores ?? []) : [store];
    const visible = [...new Set(names.map(salesStoreKey))].filter(key => !hiddenStores.includes(key));
    setPinnedDate(date);
    select({ ledgerId: month.ledgerId, period: month.period, date, directStore: visible.length === 1 ? visible[0] : null,
      ...(narrowed && names.length ? { storeKeys: visible } : {}) });
  }
  function close() {
    if (!daily && selection) setChartWindow(current => ({ ...current, reveal: selection.period }));
    remember(); setSelection(null); setListStore(null); restore('trend');
  }
  function chooseStore(next, mode = 'skc') {
    remember(); setListStore(next); setProductView(mode);
    const key = detailKey(selection, next, mode);
    if (mode !== 'skc') setListStates(current => ({ ...current, [key]: {} }));
    restore(key);
  }
  function changePeriod(next) {
    remember(); pendingRestore.current = null; setSelection(next);
    if (next.date) setPinnedDate(next.date);
  }
  async function changeStore(next) {
    setSelection(null); setStoreError(''); setChanging(true);
    try { await onStoreChange(next); }
    catch (error) { if (alive.current) setStoreError(error.message || '店铺切换失败，请重试。'); }
    finally { if (alive.current) setChanging(false); }
  }
  const periods = useMemo(() => !selection ? empty : selection.date
    ? salesRange.flatMap(item => item.daily.map(day => ({ ...selection, ledgerId: item.ledgerId, period: item.period, date: day.date })))
    : salesRange.map(item => ({ ...selection, ledgerId: item.ledgerId, period: item.period })), [salesRange, selection]);
  const listKey = contextKey;
  function updateList(next) {
    setListStates(current => ({ ...current, [listKey]: { ...current[listKey], ...next } }));
  }
  const scopedDetail = useMemo(() => {
    const detail = details?.scope === detailScope ? withDetailProfit(details.data, profitData?.byLedger[selection?.ledgerId], selection?.date) : null;
    if (!detail || !selection?.storeKeys) return detail;
    const keys = new Set(selection.storeKeys);
    const selected = detail.stores.filter(item => keys.has(salesStoreKey(item.store)));
    const totalsExact = storeTotals(selected);
    const undated = [...keys].reduce((sum,key) => sum.plus(detail.undatedDispatchByStore?.[key] ?? 0),new Exact(0));
    const knownDispatch = detail.dispatchStores?.filter(item => keys.has(salesStoreKey(item.store)));
    const unknownTotals = knownDispatch ? { ...detail.totalsExact, dispatchAmountExact: storeTotals(knownDispatch).dispatchAmountExact ?? '0', dispatchQuantityExact: storeTotals(knownDispatch).dispatchQuantityExact ?? '0' } : detail.totalsExact;
    const missingStores = [...keys].filter(key => !selected.some(item => salesStoreKey(item.store) === key));
    const knownZero = detail.status === 'known_zero';
    return { ...detail, stores: selected, rows: detail.rows.filter(item => keys.has(salesStoreKey(item.store))),
      undatedDispatchQuantity:undated.toFixed(), totalsExact: detail.status === 'unknown' ? unknownTotals : knownZero ? detail.totalsExact : totalsExact,
      unlocatedCount: [...keys].reduce((sum, key) => sum + (detail.unlocatedByStore?.[key] ?? 0), 0),
      hasStoreSelection: true, missingStores: knownZero ? [] : missingStores };
  }, [details, detailScope, selection, profitData]);
  function leaveTrend(action, skc, open, ...args) {
    const row = [...(chartRef.current?.querySelectorAll('[data-skc]') ?? [])].find(el => el.dataset.skc === skc);
    const sort = chartRef.current?.querySelector('.sales-details-controls select[aria-label="排序"]')?.value;
    const restoredLists = sort ? { ...listStates, [listKey]:{ ...listStates[listKey], sort } } : listStates;
    saveTrendCheckpoint(historyEntry,scope,{ showQuantity,view,selection,monthMode,rangeLength,rangeEnd,chartWindow,pinnedDate,hiddenStores,listStore,listStates:restoredLists,productView,
      anchor:{ skc,action,top:row?.getBoundingClientRect().top,y:window.scrollY } });
    open(...args);
  }
  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    if (!anchor || !scopedDetail || !profitData || (needCatalog && catalog === undefined)) return;
    const frame = requestAnimationFrame(() => {
      pendingAnchor.current = null;
      const row = [...(chartRef.current?.querySelectorAll('[data-skc]') ?? [])].find(el => el.dataset.skc === anchor.skc);
      row?.querySelector('[data-trend-action="' + anchor.action + '"]')?.focus({preventScroll:true});
      const y = row && Number.isFinite(anchor.top) ? window.scrollY + row.getBoundingClientRect().top - anchor.top : anchor.y;
      if (Number.isFinite(y)) window.scrollTo({top:y,behavior:'instant'});
    });
    return () => cancelAnimationFrame(frame);
  }, [scopedDetail,profitData,catalog,needCatalog]);
  const knownMonths = visibleMonths.filter(item => !item.missingStore && item.coverage !== 'unknown');
  const chartAmounts = narrowed ? knownMonths.flatMap(item => item.monthlySegments) : knownMonths.map(item => item.monthTotalsExact);
  const detailAmount = chosenStore ? scopedDetail?.stores.find(item => salesStoreKey(item.store) === chosenStore) : scopedDetail?.totalsExact;
  const selectedBreakdown = chosenStore && detailAmount?.breakdown;
  const verifiedSubset = (productView === 'earning' && selectedBreakdown?.earned > 0) || (productView === 'loss' && selectedBreakdown?.lost > 0);
  const readyForProfit = scopedDetail && ['data', 'known_zero'].includes(scopedDetail.status) && detailAmount
    ? verifiedSubset || detailAmount.profitExact != null : chartAmounts.length > 0 && chartAmounts.every(item => item.profitExact != null);
  const canShowProfit = chosenStore && scopedDetail ? detailAmount?.hasPriced
    : (scopedDetail?.stores ?? chartAmounts).some(item => item.hasPriced || item.profitExact != null);
  const metric = showQuantity ? 'quantityExact' : readyForProfit ? 'profitExact' : 'revenueExact';
  const scale = useMemo(() => daily ? salesScale(plottedMonths, metric)
    : salesGroupedScale(plottedMonths, metric, { monthly: true }), [daily, plottedMonths, metric]);
  const totals = storeTotals(chartAmounts);
  const undated = knownMonths.reduce((sum, item) => sum.plus(item.undatedDispatchQuantity ?? 0), new Exact(0)).toFixed();
  const hasDispatch = selection ? (scopedDetail?.hasDispatch ?? rangeMonths.find(item => item.ledgerId === selection.ledgerId)?.hasDispatch)
    : actualMonths.some(item => item.hasDispatch);
  const profitTitle = hasDispatch ? '利润贡献' : '商品利润';
  const scopeNames = storeNames.filter(name => visibleStoreKeys.includes(salesStoreKey(name)));
  const scopeLabel = noStores ? '未选择店铺' : narrowed ? (scopeNames.length <= 3 ? '所选店铺 ' + scopeNames.join('、') : '已选 ' + scopeNames.length + ' 家店铺') : store === 'all' ? '全部店铺' : store;
  if (!result || result.scope !== scope) return <Panel>正在读取每日销售...</Panel>;
  if (result.error) return <Panel><p role="alert">{result.error}</p></Panel>;
  const missingMonths = slots.filter(item => item.missingLedger).map(item => item.period);
  const unavailable = actualMonths.length - knownMonths.length;
  const rangeLabel = rangeLength === 1 ? end : slots[0].period + ' 至 ' + end;
  const sameLedgers = rangeLength > 1 && salesMonthRange(choices, 12, end).slice(0, 6).every(item => item.missingLedger);
  const modeLabel = readyForProfit ? profitTitle : '销售额';
  function resetWindow() {
    setSelection(null); setListStore(null); setChartWindow(null); setPinnedDate(null);
  }
  const metricPicker = <label>指标<select aria-label="趋势指标" value={showQuantity ? 'units' : 'amount'}
    onChange={event => setShowQuantity(event.target.value === 'units')}>
    <option value="amount">{modeLabel}</option><option value="units">销量</option>
  </select></label>;
  return <Panel className="sales-analytics" style={assignSalesStoreColors([...storeNames, ...stores], colorAssignments.current)}>
    <header className="sales-analytics-heading">
      <h2>销售与利润趋势</h2>
      {selection ? <div className="sales-range-fields is-detail">{metricPicker}</div> : <span>{scopeLabel}</span>}
    </header>
    <div className="sales-range-fields">
      {onStoreChange && <label htmlFor={storeId}>店铺<select id={storeId} aria-label="每日销售店铺" value={store} disabled={changing}
        onChange={event => void changeStore(event.target.value)}><option value="all">全部店铺</option>{stores.map(name => <option key={name}>{name}</option>)}</select></label>}
      {!selection && <>
        <label>时间范围<select aria-label="月份范围" value={rangeLength} onChange={event => { setRangeLength(Number(event.target.value)); resetWindow(); }}>
          {ranges.map(([count, label]) => <option key={count} value={count}>{label}</option>)}
        </select></label>
        <label>截止月份<select aria-label="截止月份" value={end} onChange={event => { setRangeEnd(event.target.value); resetWindow(); }}>
          {choices.map(item => <option key={item.ledgerId} value={item.period}>{item.period}</option>)}
        </select></label>
        <label>汇总方式<select aria-label="趋势周期" value={view} onChange={event => { setView(event.target.value); setChartWindow(null); }}>
          <option value="daily">按日</option><option value="monthly">按月</option>
        </select></label>
        {metricPicker}
        {!daily && <label>图表<select aria-label="月度模式" value={monthMode} onChange={event => { setMonthMode(event.target.value); setChartWindow(null); }}>
          <option value="overview">月度总览</option><option value="comparison">店铺对比</option>
        </select></label>}
      </>}
    </div>
    {changing && <p role="status">正在切换店铺…</p>}{storeError && <p role="alert">{storeError}</p>}
    {!selection && <p className="sales-range-coverage" aria-live="polite">
      <span>{rangeLabel}</span>
      {!historyPending && <span title={missingMonths.join('、')}>已导入 {actualMonths.length} 个月{missingMonths.length > 0 && ' · 未导入 ' + missingMonths.length + ' 个月'}</span>}
      {!historyPending && sameLedgers && <span>更早的半年没有账本，半年和一年合计相同。</span>}
      {!historyPending && daily && plottedMonths.some(item => item.missingLedger) && <span>日图跳过未导入的月份。</span>}
    </p>}
    {historyPending ? (historyError ? <p role="alert">{historyError}</p> : <p role="status">正在读取所选月份…</p>) : <>
      {profitData && Object.keys(profitData.errors).length > 0 && <p className="sales-profit-caption" role="status">利润读取提示 · {Object.values(profitData.errors)[0]}</p>}
      {!selection && !noStores && <>
        <div className="sales-month-totals">
          <p className="sales-totals-line">{!knownMonths.length ? '销售原额待查 · 销量待查' : <>
            {readyForProfit && <strong>{narrowed && <span>所选店铺合计 · </span>}{profitTitle} <b>¥{groupedSalesValue(totals.profitExact)}</b></strong>}
            <span>{!readyForProfit && narrowed && '所选店铺合计 · '}销售原额 <b>¥{groupedSalesValue(totals.revenueExact)}</b></span>
            <span>销量 <b>{groupedSalesValue(totals.quantityExact)} 件</b></span>
          </>}</p>
          {hasDispatch && knownMonths.length > 0 && <DispatchSummary totals={totals} undated={undated} multiple={actualMonths.length > 1} grouped />}
        </div>
        {!!unavailable && <p className="sales-profit-caption" role="status">{unavailable} 个月缺少所选店铺的销售数据，合计仅含已知月份。</p>}
        {visibleMonths.filter(item => (item.missingStore || item.coverage === 'unknown') && item.monthTotalsExact.dispatchQuantityExact > 0).map(item =>
          <p key={item.ledgerId} className="sales-profit-caption">{item.period} 已知代发节省 ¥{groupedSalesValue(item.monthTotalsExact.dispatchAmountExact)}，未计入上方合计。</p>)}
        {!profitData && <p className="sales-profit-caption" role="status">正在核对各月成本和代发…</p>}
        {daily && actualMonths.filter(item => item.coverage === 'partial' || item.isCurrent).map(item =>
          <p key={item.ledgerId} className="sales-profit-caption">{item.period}{item.isCurrent && ' · 统计截止 ' + (item.cutoff || '尚无有效日期')}
            {item.coverage === 'partial' && ' · ' + item.unlocated + ' 条销售记录缺少有效月内添加日期，仅计入月度合计。空白日期待查。'}</p>)}
        {profitData && !readyForProfit && actualMonths.some(item => item.accountingMode) &&
          <p className="sales-profit-caption">{canShowProfit ? '部分成本待核。' : '成本待核，可先查看销售额和销量。'}</p>}
      </>}
      {!selection && storeNames.length > 0 && <div className="sales-store-filters">
        <div className="sales-store-legend" aria-label="店铺颜色">{storeNames.map(name => {
          const checked = !hiddenStores.includes(salesStoreKey(name));
          const toggle = () => setHiddenStores(current => checked ? [...current, salesStoreKey(name)] : current.filter(key => key !== salesStoreKey(name)));
          return !daily ? <label key={name}><input type="checkbox" checked={checked} onChange={toggle} /><i style={{ background: salesStoreColor(name) }} />{name}</label>
            : <button key={name} type="button" aria-pressed={checked} onClick={toggle}><i style={{ background: salesStoreColor(name) }} />{name}</button>;
        })}</div>
        <div className="sales-store-selection-actions"><button type="button" disabled={!narrowed} onClick={() => setHiddenStores([])}>全选店铺</button><button type="button" disabled={noStores} onClick={() => setHiddenStores(storeNames.map(salesStoreKey))}>清空店铺</button></div>
      </div>}
    <div ref={chartRef} className="sales-analysis-body">
      {!selection && noStores ? <p role="status">请选择至少一家店铺查看趋势。</p> : !selection ? <div className="sales-charts-area">
        {daily ? <SalesMonthChart key={rangeLabel} months={plottedMonths} metric={metric} scale={scale} pinnedDate={pinnedDate} onPin={setPinnedDate}
          chartWindow={chartWindow} onWindowChange={setChartWindow} onSelect={selectDay} />
          : <SalesGroupedMonthChart key={rangeLabel + monthMode} mode={monthMode} chartWindow={chartWindow} onWindowChange={setChartWindow} months={plottedMonths} metric={metric} scale={scale} narrowed={narrowed}
            onSelect={item => select({ ledgerId: item.ledgerId, period: item.period, ...(narrowed || monthMode === 'comparison' ? { storeKeys: visibleStoreKeys } : {}) })} />}
        {hasDispatch && <p className="sales-profit-caption">利润贡献包含商品利润和已采用的代发节省。月度扣款单独列在下方。</p>}
        {profitData && <SalesReconciliation workspaceId={workspaceId} months={knownMonths} />}
      </div> : <SalesPeriodDetails key={chosenStore ?? ''} selection={selection} data={scopedDetail} error={details?.scope === detailScope ? details.error : null}
        unitCosts={profitData?.byLedger[selection.ledgerId]?.unitCosts} catalog={catalog} onOpenProduct={onOpenProduct && ((id, stores, skc) => leaveTrend('product',skc,onOpenProduct,id,{ledgerId:selection.ledgerId,mode:profitData?.byLedger[selection.ledgerId]?.accountingMode,stores,skc}))}
        onOpenProfit={onOpenProfit && ((skc,stores) => leaveTrend('profit',skc,onOpenProfit,{ledgerId:selection.ledgerId,mode:profitData?.byLedger[selection.ledgerId]?.accountingMode,stores,skc}))}
        metric={metric} chosenStore={chosenStore} onChooseStore={chooseStore} productView={productView} state={listStates[listKey]} onStateChange={updateList}
        onBack={listStore ? () => chooseStore(null) : close} onTrend={listStore ? close : null}
        periods={periods} onPeriodChange={changePeriod} />}
    </div>
    </>}
  </Panel>;
}
export default function SalesAnalytics({ workspaceId, ledgerId, ledgers, store = 'all', stores = [], onStoreChange, onOpenProduct, onOpenProfit, historyEntry }) {
  return <ScopedSalesAnalytics key={JSON.stringify([workspaceId, ledgerId, store, historyEntry])} {...{ workspaceId, ledgerId, ledgers, store, stores, onStoreChange, onOpenProduct, onOpenProfit, historyEntry }} />;
}
