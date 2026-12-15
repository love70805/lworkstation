import { buildSalesMonth, marginChartMonths, salesBarMetric, salesScale, salesGroupedScale, salesStoreKey, salesStoreColor, salesMonthRange, salesOverviewMonths, assignSalesStoreColors, compareSalesStores } from '../domain/salesChartModel';
import { SalesMonthChart, SalesGroupedMonthChart, SalesMonthComparison } from './SalesMonthChart';
import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ChartNoAxesCombined, ArrowUpRight } from 'lucide-react';
import { Panel } from '../components/UI';
import SalesReconciliation from '../components/SalesReconciliation';
import SalesMarginTable from './SalesMarginTable';
import { salesMarginText } from '../domain/shopProfitBreakdown';
import { readLedgerSalesAnalytics, readWorkspaceSalesMonths, readLedgerPeriodSalesDetails } from '../data/repositories/salesAnalyticsRepository';
import { readSalesProfitAnalysis } from '../data/repositories/salesProfitAnalysisRepository';
import { readSalesCatalogLinks } from '../data/repositories/selectionRepository';
import { readTrendCheckpoint, saveTrendCheckpoint } from '../lib/trendNavigation';
import Decimal from 'decimal.js';
import { trendMoney } from '../domain/profitAmounts';
import SalesPeriodDetails, { DispatchSummary, groupedSalesValue } from './SalesPeriodDetails';
import { storeTotals, withChartProfit, withDetailProfit } from '../domain/salesProfitAnalysis';
import { filterChartMonth } from '../domain/salesChartScope';
import TrendProductPicker from './TrendProductPicker';
import { trendCatalog } from '../domain/trendCatalog';
import SalesDateComparison from './SalesDateComparison';

const Exact = Decimal.clone({ precision: 80 });
const workspaceColors = new Map();
const empty = [];
const detailKey = (period, storeKey, productView = 'skc') => JSON.stringify([period.ledgerId, period.date, storeKey, period.storeKeys, storeKey ? productView : null, ...(period.saleSource ? [period.saleSource] : [])]);

function ScopedSalesAnalytics({ workspaceId, ledgerId, ledgers = empty, store, stores, onStoreChange, onOpenProduct, onOpenProfit, historyEntry, checkpointRef, onInitialTrend, onViewReady, onExplore }) {
  const scope = JSON.stringify([workspaceId, ledgerId, store]);
  const home = Boolean(onExplore);
  const homePreference = checkpointRef && (home ? 'home-day:' : 'home-trend:') + scope;
  const [initial] = useState(() => readTrendCheckpoint(historyEntry,scope) ?? readTrendCheckpoint(homePreference,scope) ?? {});
  const needCatalog = !home && Boolean(onOpenProduct);
  const links = useLiveQuery(() => needCatalog ? readSalesCatalogLinks(workspaceId, { withDetails:true }).catch(() => null) : null,
    [workspaceId, needCatalog]);
  const catalog = useMemo(() => trendCatalog(needCatalog ? links : null), [needCatalog,links]);
  const [platformSkc, setProduct] = useState(needCatalog ? initial.platformSkc ?? null : null);
  const [productQuery, setProductQuery] = useState(initial.productQuery ?? '');
  const productFilter = platformSkc ? { platformSkc } : {};
  const dataScope = platformSkc ? JSON.stringify([scope, platformSkc]) : scope;
  const pendingAnchor = useRef(initial.anchor);
  const [preferredMetric, setPreferredMetric] = useState(initial.preferredMetric ?? (initial.showQuantity ? 'units' : null));
  const [view, setView] = useState(home ? 'daily' : initial.view ?? 'daily');
  const [monthFilter, setMonthFilter] = useState(Object.hasOwn(initial, 'monthFilter') ? initial.monthFilter : initial.selection ? 'all' : null);
  const [selection, setSelection] = useState(home ? null : initial.selection ?? null);
  const [monthMode, setMonthMode] = useState(initial.monthMode ?? 'comparison');
  const [chartWindow, setChartWindow] = useState(initial.chartWindow ?? null);
  const [marginFocus, setMarginFocus] = useState(initial.marginFocus ?? null);
  const [marginPage, setMarginPage] = useState(initial.marginPage ?? 0);
  const [expandedMarginShops, setExpandedMarginShops] = useState(initial.expandedMarginShops ?? []);
  const [pinnedDate, setPinnedDate] = useState(initial.pinnedDate ?? null);
  const [monthPin, setMonthPin] = useState(initial.monthPin ?? null);
  if (!workspaceColors.has(workspaceId)) workspaceColors.set(workspaceId, new Map());
  const colorAssignments = useRef(workspaceColors.get(workspaceId));
  const positions = useRef(new Map()), pendingRestore = useRef(null);
  const [includedStores, setIncludedStores] = useState(initial.includedStores);
  const [heldLayout, setHeldLayout] = useState(null);
  const summaryRef = useRef(null);
  const [listStore, setListStore] = useState(initial.listStore ?? null), [listStates, setListStates] = useState(initial.listStates ?? {});
  const [productView, setProductView] = useState(initial.productView ?? 'skc');
  const chosenStore = selection?.directStore ?? listStore;
  const [changing, setChanging] = useState(false), [storeError, setStoreError] = useState('');
  const alive = useRef(true), storeId = useId(), chartRef = useRef(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const result = useLiveQuery(async () => {
    try { return { scope:dataScope, data: await readLedgerSalesAnalytics({ workspaceId, ledgerId, store, ...productFilter }) }; }
    catch (error) { return { scope:dataScope, error: error.message }; }
  }, [dataScope]);
  const data = result?.scope === dataScope ? result.data : null;
  const salesMonth = useMemo(() => data ? { ...(data.chartMonth ?? buildSalesMonth(data, { store })), ledgerId } : null, [data, store, ledgerId]);
  const daily = view === 'daily';
  // The workspace has already checked the ledger's owner and period. Start
  // the daily profit read alongside sales instead of waiting for all rows.
  const period = salesMonth?.period ?? (daily ? ledgers.find(item => item.id === ledgerId)?.period : null);
  const calendar = useMemo(() => period ? salesMonthRange([
    ...ledgers.map(item => ({ ledgerId: item.id, period: item.period })),
    { ledgerId, period },
  ]) : empty, [ledgers, ledgerId, period]);
  const imported = useMemo(() => calendar.filter(month => !month.missingLedger).reverse(), [calendar]);
  const activeRange = home ? period : monthFilter === 'all' || monthFilter === 'recent3' || imported.some(month => month.period === monthFilter)
    ? monthFilter : daily ? imported[0]?.period : 'recent3';
  const slots = useMemo(() => {
    if (activeRange === 'all') return calendar;
    if (activeRange === 'recent3') return calendar.slice(-3);
    return calendar.filter(month => month.period === activeRange);
  }, [calendar, activeRange]);
  const currentSlotIndex = !daily && slots[0]?.period === salesMonth?.today?.slice(0,7) ? calendar.indexOf(slots[0]) : -1;
  const precedingSlot = currentSlotIndex > 0 && !calendar[currentSlotIndex-1].missingLedger ? calendar[currentSlotIndex-1] : null;
  const requestedIds = JSON.stringify([...(precedingSlot ? [precedingSlot] : []),...slots].filter(item => !item.missingLedger).map(item => item.ledgerId));
  const monthsScope = JSON.stringify([dataScope, requestedIds]);
  const monthsResult = useLiveQuery(async () => {
    const ledgerIds = JSON.parse(requestedIds).filter(id => id !== ledgerId);
    if (!ledgerIds.length) return null;
    try { return { scope: monthsScope, data: await readWorkspaceSalesMonths({ workspaceId, store, ledgerIds, ...productFilter },
      () => alive.current && currentMonths.current === monthsScope) }; }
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

  const comparisonLedgers = useMemo(() => {
    const ids = new Set();
    if (daily) return ids;
    salesRange.forEach((month,index) => {
      const previous = salesRange[index-1] ?? precedingSlot;
      if (!month.isCurrent || !month.cutoff || !previous || previous.missingLedger) return;
      ids.add(month.ledgerId); ids.add(previous.ledgerId);
    });
    return ids;
  },[salesRange,precedingSlot,daily]);
  const profitScope = JSON.stringify([monthsScope, daily, [...comparisonLedgers]]);
  const previousProfitMonths = useRef(null);
  const currentRequest = useRef(profitScope);
  const currentMonths = useRef(monthsScope);
  useLayoutEffect(() => { currentMonths.current = monthsScope; }, [monthsScope]);
  useLayoutEffect(() => { currentRequest.current = profitScope; }, [profitScope]);
  const profitResult = useLiveQuery(async () => {
    if (!period) return null;
    const byLedger = {}, errors = {};
    const queue = JSON.parse(requestedIds).values();
    async function readNext() {
      // Bound concurrent reads so one month can be priced while another is
      // reading sales. Superseded views must not enqueue the remaining months.
      for (const id of queue) {
        if (!alive.current || currentRequest.current !== profitScope) return;
        try {
          byLedger[id] = await readSalesProfitAnalysis({
            workspaceId, ledgerId: id, store, ...productFilter, daily:daily || comparisonLedgers.has(id),
          }, previousProfitMonths.current?.[id]);
        } catch (error) { errors[id] = error.message; }
      }
    }
    await Promise.all([readNext(), readNext()]);
    if (!alive.current || currentRequest.current !== profitScope) return null;
    previousProfitMonths.current = byLedger;
    return { scope: profitScope, byLedger, errors };
  }, [profitScope, period]);
  const profitData = profitResult?.scope === profitScope ? profitResult : null;
  const settled = Boolean(result?.error || historyError || (data && !historyPending && profitData));
  useEffect(() => {
    if (!onInitialTrend || !settled) return;
    const frame = requestAnimationFrame(onInitialTrend);
    return () => cancelAnimationFrame(frame);
  }, [settled, onInitialTrend]);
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
  // A shorter window can contain only the shops that were explicitly selected.
  // Keep their identities when reading the reference month outside the plot.
  const requestedShops = includedStores ?? (narrowed ? visibleStoreKeys : null);
  const precedingMonth = useMemo(() => {
    if (!precedingSlot) return null;
    const raw = precedingSlot.ledgerId === ledgerId ? salesMonth : history.find(item=>item.ledgerId===precedingSlot.ledgerId);
    if (!raw) return null;
    const month = withChartProfit(raw,profitData?.byLedger[precedingSlot.ledgerId]);
    const hidden = Array.isArray(includedStores) ? month.monthlySegments.map(row=>salesStoreKey(row.store)).filter(key=>!includedStores.includes(key)) : hiddenStores;
    return filterChartMonth(month,hidden,true);
  },[precedingSlot,ledgerId,salesMonth,history,profitData,includedStores,hiddenStores]);
  const visibleMonths = useMemo(() => rangeMonths.map(item => filterChartMonth(item, hiddenStores, daily || comparisonLedgers.has(item.ledgerId))), [rangeMonths, hiddenStores, daily, comparisonLedgers]);
  const plottedMonths = useMemo(() => !daily && monthMode === 'overview'
    ? salesOverviewMonths(visibleMonths) : visibleMonths, [visibleMonths, daily, monthMode]);
  const selectedMonth = useMemo(() => {
    const month = rangeMonths.find(item => item.ledgerId === selection?.ledgerId);
    if (chosenStore && month?.monthlySegments.some(row => row.key === 'legacy-total')) return null;
    return chosenStore ? filterChartMonth(month,storeKeys.filter(key=>key!==chosenStore),daily) :
      visibleMonths.find(item => item.ledgerId === selection?.ledgerId);
  },[rangeMonths,visibleMonths,selection?.ledgerId,chosenStore,storeKeys,daily]);
  const detailScope = JSON.stringify([dataScope, selection]);
  const details = useLiveQuery(async () => {
    if (!selection) return null;
    if (selection.ledgerId.startsWith('missing:')) return { scope: detailScope, data: { period: selection.period, status: 'unknown', totalsExact: { revenueExact: null, quantityExact: null }, stores: [], rows: [] } };
    try {
      const scope = { workspaceId, ledgerId: selection.ledgerId, ...productFilter, store:selection.saleSource && selection.directStore || store, ...(selection.saleSource && {saleSource:selection.saleSource}) };
      const [detail, sourceProfit] = await Promise.all([
        readLedgerPeriodSalesDetails({ ...scope, ...(selection.date && {date:selection.date}) }),
        selection.saleSource ? readSalesProfitAnalysis({ ...scope, daily:Boolean(selection.date), includeDispatch:false }) : null,
      ]);
      return { scope: detailScope, data: detail, sourceProfit };
    } catch (error) { return { scope: detailScope, error: error.message }; }
  }, [dataScope, selection]);
  const contextKey = selection ? detailKey(selection, chosenStore, productView) : 'trend';
  function remember() {
    const nodes = [];
    for (let node = chartRef.current; node; node = node.parentElement) nodes.push({ node, top: node.scrollTop, left: node.scrollLeft });
    const focus = document.activeElement;
    const marginScroll = chartRef.current?.querySelector('.sales-margin-scroll')?.scrollLeft;
    positions.current.set(contextKey, { x: window.scrollX, y: window.scrollY, nodes, marginScroll, focusLabel: focus?.getAttribute('aria-label'), storeKey: focus?.getAttribute('data-store-key'), date: focus?.getAttribute('data-date') });
  }
  function restore(key) { pendingRestore.current = key; }
  const detailReady = !selection || details?.scope === detailScope;
  useLayoutEffect(() => {
    if (settled && detailReady && (!needCatalog || links !== undefined)) onViewReady?.();
  }, [settled, detailReady, needCatalog, links, onViewReady]);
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
      const marginScroll = chartRef.current?.querySelector('.sales-margin-scroll');
      if (marginScroll && position.marginScroll != null) marginScroll.scrollLeft = position.marginScroll;
      for (const item of position.nodes) if (item.node.isConnected) { item.node.scrollTop = item.top; item.node.scrollLeft = item.left; }
      window.scrollTo(position.x, position.y);
    });
    return () => cancelAnimationFrame(frame);
  }, [contextKey, detailReady]);
  function select(next) {
    remember(); setListStore(null); setProductView('skc'); setSelection(next);
    restore(detailKey(next, next.directStore ?? null));
  }
  function holdChartLayout() {
    // Reserve the plot while history and profit finish loading, without pinning open details.
    if (selection) return setHeldLayout(null);
    if (!settled) return;
    setHeldLayout({
      panel: chartRef.current?.closest('.sales-analytics')?.getBoundingClientRect().height,
      summary: summaryRef.current?.getBoundingClientRect().height,
    });
  }
  function selectShops(keys) {
    if (selection) clearDetail();
    if (keys && !keys.some(key => storeKeys.includes(key))) holdChartLayout();
    if (marginFocus?.shop != null && keys && !keys.includes(marginFocus.shop)) { setMarginFocus(null); setMarginPage(0); }
    if (monthPin && keys && !keys.includes(monthPin.shop)) setMonthPin(null);
    setIncludedStores(keys);
  }
  function toggleMarginShop(shop) {
    setExpandedMarginShops(shops => shops.includes(shop) ? shops.filter(item => item !== shop) : [...shops,shop]);
  }
  function clearDetail() {
    setSelection(null); setListStore(null); setProductView('skc');
  }
  function changeProduct(next) {
    if (next === platformSkc) return;
    holdChartLayout(); clearDetail();
    setMonthPin(null); setProduct(next); setListStates({}); setMarginPage(0); setMarginFocus(null);
    setExpandedMarginShops([]); positions.current.clear();
  }
  function changeRange(next) {
    holdChartLayout();
    clearDetail();
    setMonthPin(null); setMonthFilter(next);
    setMarginFocus(null);
    setMarginPage(0);
    setPinnedDate(null);
    setChartWindow(null);
  }
  function explore(next, metricChoice = preferredMetric) {
    checkpoint();
    onExplore({ preferredMetric:metricChoice, view:'daily', monthFilter:period, chartWindow,
      selection:next, pinnedDate:next?.date ?? pinnedDate, includedStores, hiddenStores });
  }
  function selectDay(date) {
    const month = rangeMonths.find(item => item.period === date.slice(0, 7));
    if (!month || noStores) return;
    // Aggregate-only sources have no identifiable store. Keep the same store scope at month boundaries.
    const scopeKeys = requestedShops ?? (storeKeys.length ? visibleStoreKeys : store === 'all' ? [] : [salesStoreKey(store)]);
    setPinnedDate(date);
    const next = { ledgerId: month.ledgerId, period: month.period, date, directStore: scopeKeys.length === 1 ? scopeKeys[0] : null,
      ...(requestedShops ? { storeKeys: scopeKeys } : {}) };
    if (home) explore(next);
    else select(next);
  }
  function close() {
    if (!daily && selection) setChartWindow(current => ({ ...current, reveal: selection.period }));
    remember(); clearDetail(); restore('trend');
    if (!positions.current.has('trend')) {
      const panel = chartRef.current?.closest('.sales-analytics');
      panel?.scrollIntoView?.({block:'start'});
      panel?.querySelector('button[aria-pressed=true]')?.focus({preventScroll:true});
    }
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
    else if (monthPin && next.directStore === monthPin.shop) setMonthPin({ ledgerId: next.ledgerId, shop: monthPin.shop });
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
    if (details?.scope !== detailScope || !details.data) return null;
    let source = details.data;
    const day = selection.date && selectedMonth?.daily.find(item => item.date === selection.date);
    if (day?.status === 'known_zero' || (day?.status === 'data' && day.segments.length && day.segments.every(row => row.dispatchOnly))) {
      source = {...source,status:'known_zero',availability:'known_zero',stores:[],rows:[],skuRows:[],totalsExact:{revenueExact:'0',quantityExact:'0',profitExact:'0',count:0}};
    } else if (day && day.status !== 'data') {
      source = {...source,status:'unknown',availability:day.status,stores:[],rows:[],skuRows:[],totalsExact:{revenueExact:null,quantityExact:null}};
    }
    const amounts = selection.saleSource ? details.sourceProfit : profitData?.byLedger[selection.ledgerId];
    const saleOnly = preferredMetric === 'margin' && amounts?.dispatch ? {...amounts, dispatch:null} : amounts;
    const detail = withDetailProfit(source, saleOnly, selection.date);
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
      undatedDispatchQuantity:undated.toFixed(), totalsExact: detail.status === 'unknown' ? unknownTotals : knownZero ? {...detail.totalsExact,profitExact:'0'} : totalsExact,
      unlocatedCount: [...keys].reduce((sum, key) => sum + (detail.unlocatedByStore?.[key] ?? 0), 0),
      hasStoreSelection: true, missingStores: knownZero ? [] : missingStores };
  }, [details, detailScope, selection, profitData, selectedMonth, preferredMetric]);
  function checkpoint(anchor) {
    saveTrendCheckpoint(historyEntry,scope,{ preferredMetric,view,selection,monthMode,monthFilter,chartWindow,platformSkc,productQuery,marginPage,marginFocus,expandedMarginShops,pinnedDate,monthPin,includedStores,hiddenStores,listStore,listStates,productView,anchor });
  }
  useEffect(() => {
    if (homePreference) saveTrendCheckpoint(homePreference, scope, {
      preferredMetric, view, monthMode, monthFilter, chartWindow, platformSkc, marginPage, pinnedDate, includedStores,
    });
  }, [homePreference, scope, preferredMetric, view, monthMode, monthFilter, chartWindow, platformSkc, marginPage, pinnedDate, includedStores]);
  useLayoutEffect(() => {
    if (!checkpointRef) return;
    checkpointRef.current = () => checkpoint();
    return () => {checkpointRef.current = null;};
  });
  function findAnchor(skc, action) {
    return [...(chartRef.current?.querySelectorAll('[data-skc]') ?? [])]
      .find(el => el.dataset.skc === skc && el.querySelector('[data-trend-action="' + action + '"]'));
  }
  function leaveTrend(action, skc, open, ...args) {
    const row = document.activeElement?.closest('[data-skc]') ?? findAnchor(skc, action);
    checkpoint({skc,action,top:row?.getBoundingClientRect().top,y:window.scrollY});
    open(...args);
  }
  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    if (!anchor || !scopedDetail || !profitData || (needCatalog && links === undefined)) return;
    const frame = requestAnimationFrame(() => {
      pendingAnchor.current = null;
      const row = findAnchor(anchor.skc, anchor.action);
      row?.querySelector('[data-trend-action="' + anchor.action + '"]')?.focus({preventScroll:true});
      const y = row && Number.isFinite(anchor.top) ? window.scrollY + row.getBoundingClientRect().top - anchor.top : anchor.y;
      if (Number.isFinite(y)) window.scrollTo({top:y,behavior:'instant'});
    });
    return () => cancelAnimationFrame(frame);
  }, [scopedDetail,profitData,links,needCatalog]);
  const knownMonths = useMemo(() => visibleMonths.filter(item => !item.missingStore && item.coverage !== 'unknown'), [visibleMonths]);
  const chartAmounts = useMemo(() => narrowed ? knownMonths.flatMap(item => item.monthlySegments) : knownMonths.map(item => item.monthTotalsExact), [knownMonths, narrowed]);
  // A drilldown may have full costs while another day or shop in the plot
  // still needs review. Never let its status replace the chart-wide status.
  const readyForProfit = chartAmounts.length > 0 && chartAmounts.every(item => item.profitExact != null);
  const canShowProfit = chartAmounts.some(item => item.hasPriced || item.profitExact != null);
  const hasProfitAnalysis = actualMonths.some(item => item.accountingMode) || !!scopedDetail?.hasProfitAnalysis;
  const waitingForProfit = !profitData && previousProfitMonths.current != null && preferredMetric !== 'units' && preferredMetric !== 'revenue';
  const selectedMetric = preferredMetric ?? (hasProfitAnalysis || waitingForProfit ? 'amount' : 'revenue');
  const marginView = selectedMetric === 'margin';
  const metric = {units:'quantityExact',revenue:'revenueExact',amount:'profitExact',margin:'profitExact'}[selectedMetric];
  const plotMetric = marginView ? 'marginExact' : metric;
  const series = useMemo(() => marginView ? marginChartMonths(plottedMonths, daily) : plottedMonths, [marginView, plottedMonths, daily]);
  const barMetric = salesBarMetric(plotMetric);
  const scale = useMemo(() => daily ? salesScale(series, barMetric)
    : salesGroupedScale(series, barMetric, { monthly: true }), [daily, series, barMetric]);
  const totals = useMemo(() => storeTotals(chartAmounts), [chartAmounts]);
  const undated = knownMonths.reduce((sum, item) => sum.plus(item.undatedDispatchQuantity ?? 0), new Exact(0)).toFixed();
  const hasDispatch = actualMonths.some(item=>item.hasDispatch);
  const profitTitle = hasDispatch ? '利润贡献' : '商品利润';
  const showPlot = !selection || !marginView;
  const date = selection?.date ?? (!selection && daily ? pinnedDate : null);
  const comparison = date && !selection?.saleSource && !noStores ? <SalesDateComparison
    {...{date,workspaceId,store,calendar,platformSkc}} metric={plotMetric} months={rangeMonths}
    keys={chosenStore ? [chosenStore] : selection?.storeKeys ?? requestedShops}/> : null;
  const scopeNames = storeNames.filter(name => visibleStoreKeys.includes(salesStoreKey(name)));
  const absentShops = requestedShops?.filter(key=>!storeKeys.includes(key)) ?? [];
  const scopeLabel = noStores ? '未选择店铺' : requestedShops ? (scopeNames.length <= 3 ? '所选店铺 ' + scopeNames.join('、') : '已选 ' + scopeNames.length + ' 家店铺') : store === 'all' ? '' : store;
  if (!result || result.scope !== dataScope || (platformSkc && needCatalog && links === undefined) || (onInitialTrend && !settled)) return <Panel style={{minHeight:heldLayout?.panel}}>正在读取每日销售...</Panel>;
  if (result.error) return <Panel><p role="alert">{result.error}</p>{platformSkc && <button type="button" onClick={()=>changeProduct(null)}>返回全部商品</button>}</Panel>;
  const missingMonths = slots.filter(item => item.missingLedger).map(item => item.period);
  const coverageLabel = [scopeLabel, slots.length > 1 && '已导入 '+(slots.length - missingMonths.length)+' 个月'].filter(Boolean).join(' · ');
  const unavailable = actualMonths.length - knownMonths.length;
  const rangeLabel = slots.length > 1 ? slots[0].period + ' 至 ' + slots.at(-1).period : slots[0]?.period;
  const totalLabel = (activeRange === 'all' ? '全部月份' : rangeLabel ?? '') + (requestedShops && !noStores ? ' · 所选店铺合计' : ' 合计');
  const metrics = [
    {id:'amount',label:profitTitle,raw:readyForProfit ? totals.profitExact : null,value:!profitData ? '读取中' : readyForProfit && totals.profitExact != null ? trendMoney(totals.profitExact) : '待核',disabled:!hasProfitAnalysis && !canShowProfit && preferredMetric !== 'amount'},
    {id:'revenue',label:'销售原额',raw:totals.revenueExact,value:totals.revenueExact == null ? '待查' : trendMoney(totals.revenueExact)},
    {id:'units',label:'销量',value:totals.quantityExact == null ? '待查' : groupedSalesValue(totals.quantityExact)+' 件'},
    {id:'margin',label:'商品利润率',value:profitData ? salesMarginText(totals) : '读取中'},
  ];
  const metricPicker = <label>指标<select aria-label="趋势指标" value={selectedMetric} onChange={event => setPreferredMetric(event.target.value)}>
    {metrics.map(item=><option key={item.id} value={item.id} disabled={item.disabled}>{item.label}</option>)}
  </select></label>;
  const Title = home ? 'h2' : 'h1';
  const incomplete = knownMonths.filter(item=>item.incompleteSource);
  const incompleteNames = incomplete.map(item=>item.period).join('、');
  const reserved = !selection && (!settled || noStores) && !historyError ? heldLayout : null;
  return <Panel className={'sales-analytics ' + (home ? 'is-home' : 'is-analysis')} style={{...assignSalesStoreColors([...storeNames, ...stores], colorAssignments.current),
    minHeight: reserved?.panel}}>
    <header className="sales-analytics-heading">
      <Title><ChartNoAxesCombined size={home ? 19 : 24} aria-hidden="true" />{home ? '销售与利润趋势' : '趋势分析'}</Title>
      {needCatalog && <TrendProductPicker products={catalog} value={platformSkc} query={productQuery} setQuery={setProductQuery} loading={links === undefined} error={links === null}
        onChange={changeProduct} onOpen={(id, skc) => {
          checkpoint();
          const current = selectedMonth ?? knownMonths.at(-1);
          onOpenProduct(id, {ledgerId:current?.ledgerId ?? ledgerId, mode:current?.accountingMode, stores:scopeNames, skc});
        }} />}
      {home ? <button className="sales-explore" type="button" onClick={()=>explore()}>趋势分析<ArrowUpRight size={16} aria-hidden="true" /></button> :
        <div className="sales-heading-controls">
          {!daily && <div className="sales-range-fields is-detail"><label>月图<select aria-label="月度模式" value={monthMode}
            onChange={event => { clearDetail(); setMonthPin(null); setMonthMode(event.target.value); setChartWindow(null); }}>
            <option value="comparison">店铺对比</option><option value="overview">仅看合计</option>
          </select></label></div>}
          <div className="sales-range-fields is-detail"><label>图表范围<select aria-label="趋势月份" value={activeRange ?? ''} onChange={event=>changeRange(event.target.value)}>
            {imported.map(month=><option key={month.period} value={month.period}>{month.period}</option>)}
            <option value="recent3">最近三个月</option><option value="all">全部月份</option>
          </select></label></div>
          <div className="segmented-control sales-period-switch" role="group" aria-label="趋势周期">
            {[['daily','按日'],['monthly','按月']].map(([id,label])=><button type="button" key={id} value={id} aria-pressed={view===id}
              onClick={()=>{if(view!==id){holdChartLayout();clearDetail();setView(id);setMonthPin(null);setChartWindow(null);setMarginPage(0);setPinnedDate(null);}}}>{label}</button>)}
          </div>
        </div>}
    </header>
    {onStoreChange && <div className="sales-trend-controls">
      <div className="sales-range-fields"><label htmlFor={storeId}>店铺<select id={storeId} aria-label="每日销售店铺" value={store} disabled={changing}
        onChange={event => void changeStore(event.target.value)}><option value="all">全部店铺</option>{stores.map(name => <option key={name}>{name}</option>)}</select></label></div>
    </div>}
    {showPlot && missingMonths.length > 0 && <p className="sales-profit-caption" title={missingMonths.join('、')}>
      期间有 {missingMonths.length} 个月未导入，{daily ? '日图已跳过' : '月图保留空位'}，不计入合计。
    </p>}
    {changing && <p role="status">正在切换店铺…</p>}{storeError && <p role="alert">{storeError}</p>}
    {historyPending ? (historyError ? <p role="alert">{historyError}</p> : <p role="status">正在读取已导入月份…</p>) : <>
      {profitData && Object.keys(profitData.errors).length > 0 && <p className="sales-profit-caption" role="status">利润读取提示 · {Object.values(profitData.errors)[0]}</p>}
      {showPlot && <div className="sales-overview-totals" ref={summaryRef} style={{minHeight:reserved?.summary}}>
        <div className="sales-month-totals">
          <div className="sales-summary-heading">
            <p className="sales-summary-scope">{totalLabel}{marginView && (scopeLabel ? ' · 综合' : ' · 全部店铺综合')}</p>
            {coverageLabel && <span className="sales-range-coverage" aria-live="polite">{coverageLabel}</span>}
          </div>
          <div className="sales-metric-choices" role="group" aria-label={selection ? '图表指标' : '趋势指标'}>{metrics.map(item=>
            <button type="button" key={item.id} value={item.id} aria-pressed={selectedMetric===item.id} disabled={noStores || item.disabled}
              onClick={()=>setPreferredMetric(item.id)}><span>{item.label}</span><b className={!noStores && (item.id === 'margin' || item.id === 'amount') && /^¥?-/.test(item.value) ? 'is-negative' : undefined} title={!noStores && item.raw != null ? String(item.raw) : undefined}>{noStores ? '—' : item.value}</b></button>)}</div>
          {!noStores && marginView && <p className="sales-profit-caption sales-margin-hint">商品利润率 = 商品利润 ÷ 销售原额，不含代发节省和独立扣款。{daily ? '悬停查看各店。' : '销售原额为零时不计算利润率。'}</p>}
          {!noStores && !marginView && hasDispatch && knownMonths.length > 0 && <DispatchSummary totals={totals} undated={undated} multiple={actualMonths.length > 1} grouped
            recordedMonths={knownMonths.filter(month=>month.hasDispatch).length} totalMonths={knownMonths.length} />}
        </div>
        {!noStores && <>
          {!!unavailable && <p className="sales-profit-caption" role="status">{unavailable} 个月{platformSkc ? '未见该款销售记录' : '缺少所选店铺的销售数据'}，合计仅含已知月份。</p>}
          {visibleMonths.filter(item => (item.missingStore || item.coverage === 'unknown') && item.monthTotalsExact.dispatchQuantityExact > 0).map(item =>
            <p key={item.ledgerId} className="sales-profit-caption">{item.period} 已知代发节省 ¥{groupedSalesValue(item.monthTotalsExact.dispatchAmountExact)}，未计入上方合计。</p>)}
          {!profitData && !waitingForProfit && <p className="sales-profit-caption" role="status">正在核对各月成本和代发…</p>}
          {incomplete.length > 0 && <p className="sales-profit-caption" title={incompleteNames}>
            {incomplete.length > 3 ? incomplete.length + ' 个月' : incompleteNames} · 部分来源，仅合计已导入记录。</p>}
          {knownMonths.filter(item => item.unlocated || item.isCurrent).map(item =>
            <p key={item.ledgerId} className="sales-profit-caption">{item.period}{item.isCurrent && ' · 统计截止 ' + (item.cutoff || '尚无有效日期')}
              {!daily && !marginView && item.isCurrent && <SalesMonthComparison month={item} previous={visibleMonths[visibleMonths.indexOf(item)-1] ?? precedingMonth} metric={metric} keys={requestedShops} />}
              {!!item.unlocated && ' · ' + item.unlocated + ' 条销售记录缺少有效月内添加日期，仅计入月度合计。空白日期待查。'}</p>)}
          {profitData && !readyForProfit && actualMonths.some(item => item.accountingMode) &&
            <p className="sales-profit-caption">{canShowProfit ? '部分成本待核。' : '成本待核，可先查看销售额和销量。'}</p>}
        </>}
      </div>}
      {showPlot && absentShops.length>0 && <p className="sales-profit-caption" role="status">
        {absentShops.join('、')} 在当前范围内没有记录。合计仅含有记录的店铺。
      </p>}
      {showPlot && (storeNames.length > 0 || requestedShops) && <div className="sales-store-filters">
        <div className="sales-store-legend" aria-label="店铺颜色">{storeNames.map(name => {
          const key = salesStoreKey(name), checked = !hiddenStores.includes(key);
          const current = includedStores ?? visibleStoreKeys;
          const toggle = () => selectShops(checked ? current.filter(item=>item!==key) : [...current,key]);
          return <button key={key} type="button" aria-pressed={checked} onClick={toggle}><i style={{ background: salesStoreColor(name) }} />{name}</button>;
        })}</div>
        <div className="sales-store-selection-actions"><button type="button" disabled={!requestedShops} onClick={() => selectShops(null)}>全选店铺</button><button type="button" disabled={noStores} onClick={() => selectShops([])}>清空店铺</button></div>
      </div>}
    <div ref={chartRef} className="sales-analysis-body">
      {showPlot && (noStores ? <div className="sales-empty-chart" role="status">暂无数据</div> : waitingForProfit ? <div className="sales-chart-loading" role="status">正在核对各月成本和代发…</div> : <div className="sales-charts-area">
        {daily ? <SalesMonthChart key={rangeLabel} showRangeShortcuts={activeRange !== 'all'} months={series} metric={plotMetric} scale={scale} pinnedDate={pinnedDate} onPin={selection ? null : setPinnedDate} comparison={comparison} detailOpen={Boolean(selection)}
          chartWindow={chartWindow} onWindowChange={setChartWindow} onSelect={selectDay} />
          : <SalesGroupedMonthChart key={rangeLabel + monthMode} showRangeShortcuts={activeRange !== 'all'} mode={monthMode} chartWindow={chartWindow} onWindowChange={setChartWindow} months={series} metric={plotMetric} scale={scale}
            monthPin={selection ? null : monthPin}
            onPin={next => { if (selection) clearDetail(); setMonthPin(next); }}
            onSelect={(item,shop) => {
              if (!shop) setMonthPin(null);
              select({ ledgerId:item.ledgerId, period:item.period,
                ...(requestedShops ? {storeKeys:requestedShops} : {}), ...(shop ? {directStore:shop} : {}) });
            }} />}
        {!home && marginView && <SalesMarginTable months={visibleMonths} stores={scopeNames} daily={daily} focus={marginFocus} onFocus={setMarginFocus} page={marginPage} onPage={setMarginPage}
          expandedShops={expandedMarginShops} onToggleShop={toggleMarginShop}
          onSelect={item => select(requestedShops ? {...item, storeKeys:requestedShops} : item)} />}
        {!home && !selection && !platformSkc && profitData && <SalesReconciliation workspaceId={workspaceId} months={knownMonths} />}
      </div>)}
      {selection && <SalesPeriodDetails comparison={comparison} metricPicker={metricPicker} key={chosenStore ?? ''} selection={selection} data={scopedDetail} error={details?.scope === detailScope ? details.error : null}
        unitCosts={profitData?.byLedger[selection.ledgerId]?.unitCosts} catalog={catalog} onOpenProduct={onOpenProduct && ((id, stores, skc, action = 'product') => leaveTrend(action,skc,onOpenProduct,id,{ledgerId:selection.ledgerId,mode:profitData?.byLedger[selection.ledgerId]?.accountingMode,stores,skc}))}
        onOpenProfit={onOpenProfit && ((skc,stores) => leaveTrend('profit',skc,onOpenProfit,{ledgerId:selection.ledgerId,...(selection.saleSource && {saleSource:selection.saleSource}),mode:profitData?.byLedger[selection.ledgerId]?.accountingMode,stores,skc}))}
        metric={metric} marginView={marginView} chosenStore={chosenStore} onChooseStore={chooseStore} productView={productView} state={listStates[listKey]} onStateChange={updateList}
        onBack={listStore ? () => chooseStore(null) : close} onTrend={listStore ? close : null}
        periods={periods} onPeriodChange={changePeriod} />}
    </div>
    </>}
  </Panel>;
}
export default function SalesAnalytics({ workspaceId, ledgerId, ledgers, store = 'all', stores = [], onStoreChange, onOpenProduct, onOpenProfit, historyEntry, checkpointRef, onInitialTrend, onViewReady, onExplore }) {
  return <ScopedSalesAnalytics key={JSON.stringify([workspaceId, ledgerId, store, historyEntry])} {...{ workspaceId, ledgerId, ledgers, store, stores, onStoreChange, onOpenProduct, onOpenProfit, historyEntry, checkpointRef, onInitialTrend, onViewReady, onExplore }} />;
}
