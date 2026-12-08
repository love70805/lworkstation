import { buildSalesMonth, salesScale, salesGroupedScale, salesStoreKey, salesStoreColor, salesMonthRange, salesOverviewMonths, assignSalesStoreColors, compareSalesStores } from '../domain/salesChartModel';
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
        const dispatchStores = day.dispatchStores.filter(visible);
        const selected = storeTotals(dispatchStores);
        return { ...day, dispatchStores, dispatchQuantityExact:selected.dispatchQuantityExact ?? '0', dispatchAmountExact:selected.dispatchAmountExact ?? '0' };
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
  const [preferredMetric, setPreferredMetric] = useState(initial.preferredMetric ?? (initial.showQuantity ? 'units' : 'amount'));
  const [view, setView] = useState(initial.view ?? 'daily');
  const [monthFilter, setMonthFilter] = useState(Object.hasOwn(initial, 'monthFilter') ? initial.monthFilter : initial.selection ? 'all' : null);
  const [selection, setSelection] = useState(initial.selection ?? null);
  const [monthMode, setMonthMode] = useState(initial.monthMode ?? 'comparison');
  const [chartWindow, setChartWindow] = useState(initial.chartWindow ?? null);
  const [pinnedDate, setPinnedDate] = useState(initial.pinnedDate ?? null);
  if (!workspaceColors.has(workspaceId)) workspaceColors.set(workspaceId, new Map());
  const colorAssignments = useRef(workspaceColors.get(workspaceId));
  const positions = useRef(new Map()), pendingRestore = useRef(null);
  const [includedStores, setIncludedStores] = useState(initial.includedStores);
  const [emptyLayout, setEmptyLayout] = useState(null);
  const summaryRef = useRef(null);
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
  const calendar = useMemo(() => salesMonth ? salesMonthRange([
    ...ledgers.map(item => ({ ledgerId: item.id, period: item.period })),
    { ledgerId, period: salesMonth.period },
  ]) : empty, [ledgers, ledgerId, salesMonth?.period]);
  const imported = useMemo(() => calendar.filter(month => !month.missingLedger).reverse(), [calendar]);
  const activeRange = monthFilter === 'all' || monthFilter === 'recent3' || imported.some(month => month.period === monthFilter)
    ? monthFilter : daily ? imported[0]?.period : 'recent3';
  const slots = useMemo(() => {
    if (activeRange === 'all') return calendar;
    if (activeRange === 'recent3') return calendar.slice(-3);
    return calendar.filter(month => month.period === activeRange);
  }, [calendar, activeRange]);
  const requestedIds = JSON.stringify(slots.filter(item => !item.missingLedger).map(item => item.ledgerId));
  const monthsScope = JSON.stringify([scope, requestedIds]);
  const monthsResult = useLiveQuery(async () => {
    const ledgerIds = JSON.parse(requestedIds).filter(id => id !== ledgerId);
    if (!ledgerIds.length) return null;
    try { return { scope: monthsScope, data: await readWorkspaceSalesMonths({ workspaceId, store, ledgerIds }) }; }
    catch (error) { return { scope: monthsScope, error: error.message }; }
  }, [monthsScope]);
  const history = monthsResult?.scope === monthsScope && Array.isArray(monthsResult.data) ? monthsResult.data : empty;
  const salesRange = useMemo(() => {
    const byId = new Map(history.map(item => [item.ledgerId, item]));
    byId.set(ledgerId, salesMonth);
    return slots.map(slot => {
      const month = slot.missingLedger ? slot : byId.get(slot.ledgerId);
      return month?.period === slot.period ? month : null;
    }).filter(Boolean);
  }, [slots, ledgerId, salesMonth, history]);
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
  const actualMonths = useMemo(() => rangeMonths.filter(item => !item.missingLedger), [rangeMonths]);
  const storeNames = useMemo(() => [...new Map(actualMonths.flatMap(item => item.monthlySegments ?? []).map(segment => [salesStoreKey(segment.store), segment.store])).values()].sort(compareSalesStores), [actualMonths]);
  const storeKeys = useMemo(() => storeNames.map(salesStoreKey), [storeNames]);
  const hiddenStores = useMemo(() => {
    if (includedStores === undefined) return initial.hiddenStores ?? empty;
    return includedStores === null ? empty : storeKeys.filter(key => !includedStores.includes(key));
  }, [includedStores, storeKeys, initial]);
  const visibleStoreKeys = storeKeys.filter(key => !hiddenStores.includes(key));
  const noStores = includedStores?.length === 0 || (storeNames.length > 0 && !visibleStoreKeys.length);
  const narrowed = visibleStoreKeys.length < storeNames.length;
  const visibleMonths = useMemo(() => rangeMonths.map(item => filterChartMonth(item, hiddenStores, daily)), [rangeMonths, hiddenStores, daily]);
  const plottedMonths = useMemo(() => !daily && monthMode === 'overview'
    ? salesOverviewMonths(visibleMonths) : visibleMonths, [visibleMonths, daily, monthMode]);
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
  function selectShops(keys) {
    if (keys && !keys.some(key => storeKeys.includes(key))) {
      setEmptyLayout({
        panel: chartRef.current?.closest('.sales-analytics')?.getBoundingClientRect().height,
        summary: summaryRef.current?.getBoundingClientRect().height,
      });
    }
    setIncludedStores(keys);
  }
  function changeRange(next) {
    setMonthFilter(next);
    setPinnedDate(null);
    setChartWindow(null);
    setEmptyLayout(null);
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
    return { ...detail, stores: selected, dispatchStores:knownDispatch, rows: detail.rows.filter(item => keys.has(salesStoreKey(item.store))),
      undatedDispatchQuantity:undated.toFixed(), totalsExact: detail.status === 'unknown' ? unknownTotals : knownZero ? detail.totalsExact : totalsExact,
      unlocatedCount: [...keys].reduce((sum, key) => sum + (detail.unlocatedByStore?.[key] ?? 0), 0),
      hasStoreSelection: true, missingStores: knownZero ? [] : missingStores };
  }, [details, detailScope, selection, profitData]);
  function leaveTrend(action, skc, open, ...args) {
    const row = [...(chartRef.current?.querySelectorAll('[data-skc]') ?? [])].find(el => el.dataset.skc === skc);
    const sort = chartRef.current?.querySelector('.sales-details-controls select[aria-label="排序"]')?.value;
    const restoredLists = sort ? { ...listStates, [listKey]:{ ...listStates[listKey], sort } } : listStates;
    saveTrendCheckpoint(historyEntry,scope,{ preferredMetric,view,selection,monthMode,monthFilter,chartWindow,pinnedDate,includedStores,hiddenStores,listStore,listStates:restoredLists,productView,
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
  const knownMonths = useMemo(() => visibleMonths.filter(item => !item.missingStore && item.coverage !== 'unknown'), [visibleMonths]);
  const chartAmounts = useMemo(() => narrowed ? knownMonths.flatMap(item => item.monthlySegments) : knownMonths.map(item => item.monthTotalsExact), [knownMonths, narrowed]);
  const detailAmount = chosenStore ? scopedDetail?.stores.find(item => salesStoreKey(item.store) === chosenStore) : scopedDetail?.totalsExact;
  const selectedBreakdown = chosenStore && detailAmount?.breakdown;
  const verifiedSubset = (productView === 'earning' && selectedBreakdown?.earned > 0) || (productView === 'loss' && selectedBreakdown?.lost > 0);
  const readyForProfit = scopedDetail && ['data', 'known_zero'].includes(scopedDetail.status) && detailAmount
    ? verifiedSubset || detailAmount.profitExact != null : chartAmounts.length > 0 && chartAmounts.every(item => item.profitExact != null);
  const canShowProfit = chosenStore && scopedDetail ? detailAmount?.hasPriced
    : (scopedDetail?.stores ?? chartAmounts).some(item => item.hasPriced || item.profitExact != null);
  const waitingForProfit = !profitData && previousProfitMonths.current != null && preferredMetric === 'amount';
  const selectedMetric = preferredMetric === 'amount' && !readyForProfit && !waitingForProfit ? 'revenue' : preferredMetric;
  const metric = {units:'quantityExact',revenue:'revenueExact',amount:'profitExact'}[selectedMetric];
  const scale = useMemo(() => daily ? salesScale(plottedMonths, metric)
    : salesGroupedScale(plottedMonths, metric, { monthly: true }), [daily, plottedMonths, metric]);
  const totals = useMemo(() => storeTotals(chartAmounts), [chartAmounts]);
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
  const rangeLabel = slots.length > 1 ? slots[0].period + ' 至 ' + slots.at(-1).period : slots[0]?.period;
  const totalLabel = (activeRange === 'all' ? '全部月份' : rangeLabel ?? '') + (narrowed && !noStores ? ' · 所选店铺合计' : ' 合计');
  const metrics = [
    {id:'amount',label:profitTitle,value:!profitData ? '读取中' : readyForProfit && totals.profitExact != null ? '¥'+groupedSalesValue(totals.profitExact) : '待核',disabled:!readyForProfit},
    {id:'revenue',label:'销售原额',value:totals.revenueExact == null ? '待查' : '¥'+groupedSalesValue(totals.revenueExact)},
    {id:'units',label:'销量',value:totals.quantityExact == null ? '待查' : groupedSalesValue(totals.quantityExact)+' 件'},
  ];
  const metricPicker = <label>指标<select aria-label="趋势指标" value={selectedMetric} onChange={event => setPreferredMetric(event.target.value)}>
    {metrics.map(item=><option key={item.id} value={item.id} disabled={item.disabled}>{item.label}</option>)}
  </select></label>;
  return <Panel className="sales-analytics" style={{...assignSalesStoreColors([...storeNames, ...stores], colorAssignments.current),
    minHeight: !selection && noStores ? emptyLayout?.panel : undefined}}>
    <header className="sales-analytics-heading">
      <h2>销售与利润趋势</h2>
      {selection ? <div className="sales-range-fields is-detail">{metricPicker}</div> :
        <div className="segmented-control sales-period-switch" role="group" aria-label="趋势周期">
          {[['daily','按日'],['monthly','按月']].map(([id,label])=><button type="button" key={id} value={id} aria-pressed={view===id}
            onClick={()=>{if(view!==id){setView(id);setChartWindow(null);setPinnedDate(null);setEmptyLayout(null);}}}>{label}</button>)}
        </div>}
    </header>
    {(!selection || onStoreChange) && <div className="sales-trend-controls">
      <div className="sales-range-fields">
        {!selection && <label>月份<select aria-label="趋势月份" value={activeRange ?? ''} onChange={event=>changeRange(event.target.value)}>
          {imported.map(month=><option key={month.period} value={month.period}>{month.period}</option>)}
          <option value="recent3">最近三个月</option><option value="all">全部月份</option>
        </select></label>}
        {onStoreChange && <label htmlFor={storeId}>店铺<select id={storeId} aria-label="每日销售店铺" value={store} disabled={changing}
          onChange={event => void changeStore(event.target.value)}><option value="all">全部店铺</option>{stores.map(name => <option key={name}>{name}</option>)}</select></label>}
        {!selection && !daily && <label>月图<select aria-label="月度模式" value={monthMode} onChange={event => { setMonthMode(event.target.value); setChartWindow(null); }}>
          <option value="comparison">店铺对比</option><option value="overview">仅看合计</option>
        </select></label>}
      </div>
      {!selection && <p className="sales-range-coverage" aria-live="polite">{scopeLabel}
        {slots.length > 1 && ' · 已导入 '+(slots.length - missingMonths.length)+' 个月'}</p>}
    </div>}
    {!selection && missingMonths.length > 0 && <p className="sales-profit-caption" title={missingMonths.join('、')}>
      期间有 {missingMonths.length} 个月未导入，{daily ? '日图已跳过' : '月图保留空位'}，不计入合计。
    </p>}
    {changing && <p role="status">正在切换店铺…</p>}{storeError && <p role="alert">{storeError}</p>}
    {historyPending ? (historyError ? <p role="alert">{historyError}</p> : <p role="status">正在读取已导入月份…</p>) : <>
      {profitData && Object.keys(profitData.errors).length > 0 && <p className="sales-profit-caption" role="status">利润读取提示 · {Object.values(profitData.errors)[0]}</p>}
      {!selection && <div className="sales-overview-totals" ref={summaryRef} style={{minHeight:noStores ? emptyLayout?.summary : undefined}}>
        <div className="sales-month-totals">
          <p className="sales-summary-scope">{totalLabel}</p>
          <div className="sales-metric-choices" role="group" aria-label="趋势指标">{metrics.map(item=>
            <button type="button" key={item.id} value={item.id} aria-pressed={(noStores ? preferredMetric : selectedMetric)===item.id} disabled={noStores || item.disabled}
              onClick={()=>setPreferredMetric(item.id)}><span>{item.label}</span><b>{noStores ? '—' : item.value}</b></button>)}</div>
          {!noStores && hasDispatch && knownMonths.length > 0 && <DispatchSummary totals={totals} undated={undated} multiple={actualMonths.length > 1} grouped />}
        </div>
        {!noStores && <>
          {!!unavailable && <p className="sales-profit-caption" role="status">{unavailable} 个月缺少所选店铺的销售数据，合计仅含已知月份。</p>}
          {visibleMonths.filter(item => (item.missingStore || item.coverage === 'unknown') && item.monthTotalsExact.dispatchQuantityExact > 0).map(item =>
            <p key={item.ledgerId} className="sales-profit-caption">{item.period} 已知代发节省 ¥{groupedSalesValue(item.monthTotalsExact.dispatchAmountExact)}，未计入上方合计。</p>)}
          {!profitData && !waitingForProfit && <p className="sales-profit-caption" role="status">正在核对各月成本和代发…</p>}
          {daily && actualMonths.filter(item => item.coverage === 'partial' || item.isCurrent).map(item =>
            <p key={item.ledgerId} className="sales-profit-caption">{item.period}{item.isCurrent && ' · 统计截止 ' + (item.cutoff || '尚无有效日期')}
              {item.coverage === 'partial' && ' · ' + item.unlocated + ' 条销售记录缺少有效月内添加日期，仅计入月度合计。空白日期待查。'}</p>)}
          {profitData && !readyForProfit && actualMonths.some(item => item.accountingMode) &&
            <p className="sales-profit-caption">{canShowProfit ? '部分成本待核。' : '成本待核，可先查看销售额和销量。'}</p>}
        </>}
      </div>}
      {!selection && storeNames.length > 0 && <div className="sales-store-filters">
        <div className="sales-store-legend" aria-label="店铺颜色">{storeNames.map(name => {
          const key = salesStoreKey(name), checked = !hiddenStores.includes(key);
          const current = includedStores ?? visibleStoreKeys;
          const toggle = () => selectShops(checked ? current.filter(item=>item!==key) : [...current,key]);
          return <button key={key} type="button" aria-pressed={checked} onClick={toggle}><i style={{ background: salesStoreColor(name) }} />{name}</button>;
        })}</div>
        <div className="sales-store-selection-actions"><button type="button" disabled={!narrowed} onClick={() => selectShops(null)}>全选店铺</button><button type="button" disabled={noStores} onClick={() => selectShops([])}>清空店铺</button></div>
      </div>}
    <div ref={chartRef} className="sales-analysis-body">
      {!selection && noStores ? <div className="sales-empty-chart" role="status">暂无数据</div> : !selection && waitingForProfit ? <div className="sales-chart-loading" role="status">正在核对各月成本和代发…</div> : !selection ? <div className="sales-charts-area">
        {daily ? <SalesMonthChart key={rangeLabel} showRangeShortcuts={activeRange !== 'all'} months={plottedMonths} metric={metric} scale={scale} pinnedDate={pinnedDate} onPin={setPinnedDate}
          chartWindow={chartWindow} onWindowChange={setChartWindow} onSelect={selectDay} />
          : <SalesGroupedMonthChart key={rangeLabel + monthMode} showRangeShortcuts={activeRange !== 'all'} mode={monthMode} chartWindow={chartWindow} onWindowChange={setChartWindow} months={plottedMonths} metric={metric} scale={scale}
            onSelect={(item,shop) => select({ ledgerId:item.ledgerId, period:item.period,
              ...(narrowed ? {storeKeys:visibleStoreKeys} : {}), ...(shop ? {directStore:shop} : {}) })} />}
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
