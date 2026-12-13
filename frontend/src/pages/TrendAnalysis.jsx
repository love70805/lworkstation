import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChartNoAxesCombined, ChartLine, GitCompareArrows, Box, CircleHelp } from 'lucide-react';
import { Panel, Button, EmptyState } from '../components/UI';
import { useWorkspaceLedgerScope } from '../lib/useWorkspaceLedgerScope';
import { productProfitHref, readTrendCheckpoint, saveTrendCheckpoint } from '../lib/trendNavigation';
import AppShell from '../components/AppShell';
import SalesAnalytics from './SalesAnalytics';
import MovementPage, { MovementGuide } from './trends/MovementPage';
import { defaultComparison, previousPeriod } from '../domain/profitComparison';
import '../styles/profitMovement.css';

export default function TrendAnalysis() {
  return <AppShell pageClass="trend-page"><AnalysisContent /></AppShell>;
}

function AnalysisContent() {
  const { ready, context, retry } = useWorkspaceLedgerScope(undefined, { home: true });
  const navigate = useNavigate();
  const location = useLocation();
  if (!ready) return <Panel><p role="status">正在读取趋势范围…</p></Panel>;
  if (context.error) return <Panel><p role="alert">{context.error}</p>
    <Button onClick={retry}>重试</Button><Button onClick={()=>navigate('/ledger')}>月度账本</Button></Panel>;
  const { selected, ledgers, workspaceId, stores, store } = context;
  if (!selected) return <Panel><EmptyState icon={ChartNoAxesCombined} title="暂无趋势数据"
    description="导入销售台账后，可按日或按月对比各店铺的销售与利润。"
    action={<Button variant="primary" onClick={()=>navigate('/import-preview')}>导入月度台账</Button>} /></Panel>;

  const entry = location.state?.trendEntry ?? location.key;
  return <TrendWorkspace key={JSON.stringify([workspaceId, selected.id, entry])}
    {...{ entry, selected, ledgers, workspaceId, stores, store, navigate }}
    product={location.state?.fromProduct?.workspaceId === workspaceId ? location.state.fromProduct : null}/>;
}

const views = [['change', '利润变动', GitCompareArrows], ['products', '商品追踪', Box], ['charts', '趋势图表', ChartLine]];

function initialView(snapshot, selected, ledgers, product) {
  if (snapshot.movement) return snapshot.movement;
  const metric = snapshot.preferredMetric;
  const date = snapshot.selection?.date || snapshot.pinnedDate;
  const comingFromHome = !!snapshot.view;
  const target = date || selected.period;
  const hasPrevious = ledgers.some(l => l.period === previousPeriod(selected.period));
  const autoDay = !product && !date && (comingFromHome || !hasPrevious);
  return {
    view: product || metric === 'revenue' || metric === 'units' ? 'products' : metric === 'margin' ? 'charts' : 'change',
    target, autoDay,
    keys: snapshot.selection?.storeKeys ?? snapshot.includedStores ?? null,
    sort: metric === 'revenue' ? 'income' : metric === 'units' ? 'volume' : 'impact',
    mode: autoDay ? 'previous' : defaultComparison(target), basis: 'auto', query: product?.skc || '', fromProduct: product,
  };
}

function chartContext({ autoDay, target, keys }) {
  return JSON.stringify([autoDay ? target.slice(0,7) : target, Boolean(autoDay), keys && [...keys].sort()]);
}

function TrendWorkspace({ entry, selected, ledgers, workspaceId, stores, store, navigate, product }) {
  const scope = JSON.stringify([workspaceId, selected.id, store]);
  const [snapshot] = useState(() => {
    const original = readTrendCheckpoint(entry,scope) || {};
    if (original.preferredMetric === 'margin') saveTrendCheckpoint(entry + ':charts', scope, original);
    return original;
  });
  const [options, setOptions] = useState(() => initialView(snapshot, selected, ledgers, product));
  const [guide, setGuide] = useState(false);
  const chartRef = useRef(null);
  const chartKey = entry + ':charts';
  const tabs = useRef({...snapshot.tabs});
  const pendingScroll = useRef(null);
  const remember = () => {
    if (options.view === 'charts') chartRef.current?.();
    tabs.current[options.view] = {
      options:options.autoDay && options.target.length > 7 ? {...options,autoDay:false} : options,
      y:window.scrollY, left:document.querySelector('.mv-products .mv-table-wrap')?.scrollLeft,
    };
  };
  function restorePosition() {
    const saved = pendingScroll.current;
    if (!saved) return;
    pendingScroll.current = null;
    const table = document.querySelector('.mv-products .mv-table-wrap');
    if (table && saved.left) table.scrollLeft = saved.left;
    window.scrollTo({ top:saved.y, behavior:'instant' });
  }
  // Only a plain sidebar visit can resume the last chart preference. A
  // handoff from Home, a product or an explicit period has its own scope.
  const resumeContext = useRef(!snapshot.view && !product && !snapshot.movement ? chartContext(options) : null);
  const patch = changes => {
    // An explicit cohort shortcut carries its filter to the tracker.
    if (changes?.view && changes.view !== options.view) remember();
    setOptions(old => {
      const values = typeof changes === 'function' ? changes(old) : changes;
      return values ? { ...old, ...values } : old;
    });
  };
  const trendOrigin = { entry, href:'/trends?' + new URLSearchParams({ledger:selected.id}), workspaceId };
  useLayoutEffect(() => {
    const resolved = options.autoDay && options.target.length > 7;
    saveTrendCheckpoint(entry, scope, { movement: resolved ? {...options,autoDay:false} : options, tabs:{...tabs.current} });
  }, [entry, scope, options]);
  function switchView(view, showDetails = false) {
    if (view === options.view) return;
    remember();
    const saved = tabs.current[view];
    pendingScroll.current = null;
    if (!showDetails && saved && (view !== 'charts' || readTrendCheckpoint(chartKey,scope))) {
      pendingScroll.current = saved;
      setOptions(saved.options);
      return;
    }
    if (view === 'charts') {
      const date = options.target.length > 7 ? options.target : null;
      const month = options.target.slice(0,7);
      const id = ledgers.find(item => item.period === month)?.id;
      const resume = !showDetails && resumeContext.current === chartContext(options)
        && (readTrendCheckpoint(chartKey,scope) ?? readTrendCheckpoint('home-trend:' + scope,scope));
      saveTrendCheckpoint(chartKey, scope, resume || { preferredMetric:snapshot.preferredMetric ?? 'amount', includedStores:options.keys,
        monthFilter:month, view:date ? 'daily' : 'monthly', pinnedDate:date,
        selection:showDetails && id ? { ledgerId:id, period:month, date, storeKeys:options.keys ?? undefined,
          directStore:options.keys?.length === 1 ? options.keys[0] : null } : null });
    }
    if (options.view === 'charts') {
      const chart = readTrendCheckpoint(chartKey,scope);
      const month = chart?.selection?.period ?? chart?.monthFilter;
      const target = chart?.selection?.date || chart?.pinnedDate || (ledgers.some(l => l.period === month) ? month : options.target);
      const keys = chart?.listStore || chart?.selection?.directStore;
      const next = { target, autoDay:chart?.view === 'daily' && target.length === 7,
        keys:keys ? [keys] : chart?.includedStores ?? null };
      resumeContext.current = chartContext(next);
      setOptions({ ...options, view, ...next, mode:next.autoDay ? 'previous' : defaultComparison(target), custom:null, ranges:null, page:0, factor:null, filter:'all', direction:'all',
        query:view === 'products' ? chart?.platformSkc ?? '' : '', fromProduct:null });
    } else setOptions({ ...options, view, page:0, factor:null, filter:'all', direction:'all', sort:'impact', query:'', fromProduct:null });
  }
  function openProduct(product, scope) {
    const params = new URLSearchParams({product,ledger:scope.ledgerId});
    if (scope.mode) params.set('mode',scope.mode);
    for (const name of scope.stores) params.append('store',name);
    navigate('/products/edit?' + params, {state:{trendOrigin}});
  }
  return <section className="trend-analysis-page" aria-label="趋势分析">
    <header className="mv-heading">
      <h1>趋势分析</h1>
      <div className="mv-tabs" role="group" aria-label="分析视图">
        {views.map(([key, label, Icon]) => <button key={key} type="button" aria-pressed={options.view === key}
          onClick={() => switchView(key)}><Icon size={16}/>{label}</button>)}
      </div>
      <button type="button" className="mv-help" onClick={() => setGuide(true)}><CircleHelp size={16}/>计算说明</button>
    </header>
    {options.view === 'charts'
      ? <SalesAnalytics {...{workspaceId,ledgers,stores,store}} ledgerId={selected.id} historyEntry={chartKey}
          checkpointRef={chartRef} onViewReady={restorePosition} onOpenProfit={scope => navigate(productProfitHref(scope),{state:{trendOrigin}})} onOpenProduct={openProduct}/>
      : <MovementPage {...{workspaceId, ledgers, options, patch, openProduct, restorePosition}} openChart={() => switchView('charts', true)}
          openProfit={scope => navigate(productProfitHref(scope),{state:{trendOrigin}})}/>}
    {guide && <MovementGuide onClose={() => setGuide(false)}/>}
  </section>;
}
