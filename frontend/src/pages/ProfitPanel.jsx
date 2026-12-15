import MetricAmount from '../components/MetricAmount';
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { CalendarDays, CheckCircle2, CircleDollarSign, PackageCheck, Plus, ShoppingCart, Warehouse } from "lucide-react";
import AppShell from "../components/AppShell";
import { CostMatchingContent } from "./CostMatching";
import MonthlyReportManager from "./MonthlyReportManager";
import MonthlyProfitSummary from "./MonthlyProfitSummary";
import ShopProfitRates from './ShopProfitRates';
import { monthlyProfitSummary } from "../domain/monthlyProfitSummary";
import { procurementProfitsByStore } from "../domain/storeProcurement";
import { isProcurement, matchesSalesSource, salesSourceNames } from "../domain/procurementIdentity";
import { displayMoney, groupedAmount } from "../domain/profitAmounts";
import { formatAccountingUnitCost } from "../lib/profitPrecision";
import ProfitGroups from "./ProfitGroups";
import { Badge, Button, EmptyState, Modal, PageHeader, Panel, useToast } from "../components/UI";
import ProfitScopeFilters from "../components/ProfitScopeFilters";
import CostAttention from "../components/CostAttention";
import {
  updateLedgerWarehouseRate,
} from "../data/database";
import { readCachedReportProducts } from "../data/repositories/derivedComputationService";
import { listErpCostInbox } from '../data/repositories/profitRepository';
import { presentReportProducts } from "../lib/profitPresentation";
import { canonicalPlatformSkc, canonicalPlatformSku } from "../domain/identifiers";
import { useLatestSalesImport } from "../hooks/useLatestSalesImport";
import { useErpCollectionTasks } from "../hooks/useErpCollectionTasks";
import { currentLedgerCollectionTask, erpCollectionPresentation, isCostCollectionInProgress } from "../domain/erpCollectionStatus";
import { summarizeProfitRows } from "../lib/profitPrecision";
import { countProfitIdentities, indexProfitRowsBySkc } from "../lib/profit";
import { storeIdentity, storeSkuKey } from "../domain/manualCostOverride";
import { buildProfitHref, buildProfitQuery, filterProfitRowsByScope, searchProfitRows, readProfitFilter, readProfitView, saveProfitFilter } from "../lib/profitFilter";
import ManualCostDialog from "./ManualCostDialog";
import { ledgerNextStep } from "../domain/ledgerWorkflow";
import { readProfitViewState, saveProfitViewState } from "../lib/profitViewState";

const amountHint = (row, key) => {
  const value = row[key + 'Exact'];
  const ratio = row[key + 'Fraction'];
  return ratio && String(value).length > 30 ? ratio.join(' ÷ ') : value;
};
const currency = (value) => `¥${groupedAmount(value, 2)}`;
const sameProfitLedger = (a, b) => Boolean(a?.id && b && a.id === b.id && a.workspaceId === b.workspaceId
  && a.period === b.period && a.accountingMode === b.accountingMode);
const EMPTY_PROFIT_ROWS = Object.freeze([]);
const filterIdentity = value => JSON.stringify([value.query, value.storeFilter, value.supplierSelection ?? null, value.supplierStoreSelection ?? null, value.missingOnly, value.supplierScopeError ?? '']);

const ledgerStatusLabels = {
  draft: "草稿",
  cost_pending: "待核对成本",
  approval_pending: "待确认成本",
  ready: "待确认利润",
  finalized: "可继续盘点",
  locked: "可继续盘点",
};

export function ProfitWorkspaceContent({ suppliedSnapshot, onReadiness, reportState, onEditSupplement, onCostDetails, detailsRequest, reviewReasons } = {}) {
  const [manualTarget, setManualTarget] = useState(null);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [revealSequence, setRevealSequence] = useState(0);
  const pendingReveal = useRef(null), handledRequest = useRef(null), detailsPanel = useRef(null);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { notify } = useToast();
  const location = useLocation();
  const requestedLedgerId = searchParams.get("ledger");
  const focus = useMemo(() => {
    const skc = searchParams.get('focusSkc')?.trim();
    const sku = searchParams.get('focusSku')?.trim();
    if (!skc && !sku) return null;
    const type = searchParams.get('saleSource');
    return { saleSource: type === 'main' || type === 'procurement' ? type : null, label:skc || sku, skcKey:skc ? canonicalPlatformSkc(skc) : null, skuKey:sku ? canonicalPlatformSku(sku) : null,
      stores:searchParams.getAll('focusStore').map(storeIdentity), mode:searchParams.get('fromMode') };
  }, [searchParams]);
  const handledFocus = useRef(null);
  const filterSearchKey = searchParams.toString();
  const initialFilterRef = useRef(null);
  if (initialFilterRef.current === null) initialFilterRef.current = readProfitFilter(searchParams, requestedLedgerId);
  const initialFilter = initialFilterRef.current;
  const snapshot = useLatestSalesImport(requestedLedgerId, suppliedSnapshot);
  const [query, setQuery] = useState(initialFilter.query);
  const deferredQuery = useDeferredValue(query);
  const [storeFilter, setStoreFilter] = useState(initialFilter.storeFilter);
  const [supplierSelection, setSupplierSelection] = useState(initialFilter.supplierSelection);
  const [supplierStoreSelection, setSupplierStoreSelection] = useState(initialFilter.supplierStoreSelection);
  const [supplierScopeError, setSupplierScopeError] = useState(initialFilter.supplierScopeError);
  const [missingOnly, setMissingOnly] = useState(initialFilter.missingOnly);
  const [warehouseRate, setWarehouseRate] = useState(0.7);
  const [rateDraft, setRateDraft] = useState("0.7");
  const [rateDialog, setRateDialog] = useState(false);
  const [shopRatesLedger, setShopRatesLedger] = useState(null);

  useEffect(() => {
    const next = readProfitFilter(searchParams, requestedLedgerId || snapshot?.ledger?.id, { workspaceId: snapshot?.ledger?.workspaceId });
    setQuery(next.query);
    setStoreFilter(next.storeFilter);
    setSupplierSelection((previous) => JSON.stringify(previous) === JSON.stringify(next.supplierSelection) ? previous : next.supplierSelection);
    setSupplierStoreSelection((previous) => JSON.stringify(previous) === JSON.stringify(next.supplierStoreSelection) ? previous : next.supplierStoreSelection);
    setMissingOnly(next.missingOnly);
    setSupplierScopeError(next.supplierScopeError);
  }, [filterSearchKey, requestedLedgerId, snapshot?.ledger?.id, snapshot?.ledger?.workspaceId]);

  useEffect(() => {
    if (snapshot?.ledger?.warehouseRate != null) {
      setWarehouseRate(snapshot.ledger.warehouseRate);
      setRateDraft(String(snapshot.ledger.warehouseRate));
    }
  }, [snapshot?.ledger?.id, snapshot?.ledger?.warehouseRate]);

  useEffect(() => {
    if (!snapshot?.ledger?.id || focus) return;
    saveProfitFilter(snapshot.ledger.id, { query, storeFilter, supplierSelection, supplierStoreSelection, missingOnly });
  }, [focus, missingOnly, query, snapshot?.ledger?.id, storeFilter, supplierSelection, supplierStoreSelection]);

  const costBySku = useMemo(() => new Map((snapshot?.costs ?? []).map(cost => [cost.canonicalPlatformSku ?? canonicalPlatformSku(cost.platformSku), cost])), [snapshot?.costs]);
  const [computed, setComputed] = useState(null);
  const [calculationStatus, setCalculationStatus] = useState("reading");
  const [retryCalculation, setRetryCalculation] = useState(0);
  useEffect(() => {
    if (!snapshot?.rows?.length) return;
    let active = true;
    readCachedReportProducts({ snapshot, warehouseRate, onStatus: status => { if (active) setCalculationStatus(status); } }).then(lines => {
      if (active) setComputed({ snapshot, warehouseRate, rows: presentReportProducts(lines, snapshot), error: null });
    }).catch(error => {
      if (active) setComputed(previous => ({ snapshot, warehouseRate, rows: sameProfitLedger(previous?.snapshot?.ledger, snapshot.ledger) ? previous.rows : [], error: error.message }));
    });
    return () => { active = false; };
  }, [snapshot, warehouseRate, retryCalculation]);
  const sameLedger = sameProfitLedger(computed?.snapshot?.ledger, snapshot?.ledger);
  const calculation = computed?.snapshot === snapshot && computed?.warehouseRate === warehouseRate ? computed : { rows: sameLedger && snapshot?.rows?.length ? computed.rows : EMPTY_PROFIT_ROWS, loading: Boolean(snapshot?.rows?.length) };
  const calculated = calculation.rows;

  const scopeRows = suppliedSnapshot?.rows ?? calculated;
  const stores = useMemo(() => [...new Set(scopeRows.map((row) => row.store).filter(Boolean))].toSorted(), [scopeRows]);
  const suppliers = useMemo(() => [...new Set(scopeRows.filter((row) => storeFilter === "all" || row.store === storeFilter).map((row) => row.supplierNumber).filter(Boolean))].toSorted(), [scopeRows, storeFilter]);
  const filterState = useMemo(() => ({ query, storeFilter, supplierSelection, supplierStoreSelection, missingOnly, ...(supplierScopeError ? { supplierScopeError } : {}) }), [missingOnly, query, storeFilter, supplierSelection, supplierStoreSelection, supplierScopeError]);
  const viewStateKey = JSON.stringify([snapshot?.ledger?.workspaceId, snapshot?.ledger?.id, filterState, ...(focus ? [focus] : [])]);
  const detailsStateKey = JSON.stringify([snapshot?.ledger?.workspaceId, snapshot?.ledger?.id, 'details']);
  useEffect(() => { setDetailsOpen(Boolean(focus) || readProfitViewState(detailsStateKey).detailsOpen !== false); }, [detailsStateKey, focus]);
  const readyForDetails = Boolean(snapshot?.ledger && calculated.length);
  useLayoutEffect(() => {
    if (!readyForDetails || focus) return;
    const position = readProfitViewState(detailsStateKey).windowScrollY;
    if (Number.isFinite(position)) window.scrollTo({ top: position, behavior: 'auto' });
    return () => saveProfitViewState(detailsStateKey, { windowScrollY: window.scrollY });
  }, [detailsStateKey, readyForDetails, focus]);
  const changeFilter = (patch) => {
    const next = { ...filterState, ...patch };
    const params = buildProfitQuery({ ledgerId: snapshot?.ledger?.id, workspaceId: snapshot?.ledger?.workspaceId, ...next, view: "detail" });
    params.set("store", next.storeFilter || "all");
    params.set("missing", next.missingOnly ? "1" : "0");
    setSearchParams(params, { replace: true, state:location.state });
  };
  const showMissingCosts = () => {
    const patch = { missingOnly: true, storeFilter: 'all', query: '', supplierSelection: null, supplierStoreSelection: null, supplierScopeError: undefined };
    pendingReveal.current = filterIdentity({ ...filterState, ...patch });
    changeFilter(patch);
    setDetailsOpen(true);
    saveProfitViewState(detailsStateKey, { detailsOpen: true });
    setRevealSequence(value => value + 1);
  };
  useEffect(() => {
    if (!detailsRequest || detailsRequest.ledgerId !== snapshot?.ledger?.id || handledRequest.current === detailsRequest) return;
    handledRequest.current = detailsRequest;
    showMissingCosts();
  }, [detailsRequest]);
  useEffect(() => {
    if (!pendingReveal.current || pendingReveal.current !== filterIdentity(filterState) || !detailsOpen || calculation.loading) return;
    const frame = requestAnimationFrame(() => {
      const panel = detailsPanel.current;
      if (!panel) return;
      pendingReveal.current = null;
      panel.querySelector('.profit-status-switch [aria-pressed="true"]')?.focus({ preventScroll: true });
      panel.scrollIntoView?.({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [filterState, detailsOpen, calculation.loading, revealSequence]);
  const scopedRows = useMemo(() => filterProfitRowsByScope(calculated, { storeFilter, supplierSelection, supplierStoreSelection, missingOnly }), [calculated, storeFilter, supplierSelection, supplierStoreSelection, missingOnly]);
  const filtered = useMemo(() => {
    if (!focus) return searchProfitRows(scopedRows, deferredQuery);
    return scopedRows.filter(row => (!focus.skcKey || (String(row.platformSkc ?? '').trim() && canonicalPlatformSkc(row.platformSkc) === focus.skcKey))
      && (!focus.skuKey || (String(row.platformSku ?? '').trim() && canonicalPlatformSku(row.platformSku) === focus.skuKey))
      && matchesSalesSource(row, focus.saleSource) && (!focus.stores.length || focus.stores.includes(storeIdentity(row.store))));
  }, [scopedRows, deferredQuery, focus]);
  useEffect(() => {
    if (!focus) { handledFocus.current = null; return; }
    if (!detailsOpen || !readyForDetails || calculation.loading || calculation.error || !detailsPanel.current) return;
    const key = JSON.stringify([location.key, requestedLedgerId, focus]);
    if (handledFocus.current === key) return;
    const frame = requestAnimationFrame(() => {
      handledFocus.current = key;
      detailsPanel.current?.querySelector('[data-profit-focus]')?.focus({preventScroll:true});
      detailsPanel.current?.scrollIntoView?.({block:'start'});
      if (focus.skuKey && filtered.length && new Set(filtered.map(row => row.store)).size === 1) {
        const row = filtered[0];
        onCostDetails?.({ store:row.store, platformSku:row.platformSku, mode:'details', ledgerId:snapshot.ledger.id, workspaceId:snapshot.ledger.workspaceId });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, detailsOpen, readyForDetails, calculation.loading, calculation.error, filtered, onCostDetails, requestedLedgerId, location.key, snapshot?.ledger]);
  const groupCache = useMemo(() => new WeakMap(), [calculated]);
  const groupedFiltered = useMemo(() => detailsOpen ? indexProfitRowsBySkc(filtered) : [], [detailsOpen, filtered]);
  const { skcCount, storeSkuCount } = useMemo(() => countProfitIdentities(filtered), [filtered]);
  const ledgerSummary = useMemo(() => summarizeProfitRows(calculated, costBySku), [calculated, costBySku]);
  const filteredSummary = useMemo(() => filtered === calculated ? ledgerSummary : summarizeProfitRows(filtered, costBySku),
    [calculated, filtered, ledgerSummary, costBySku]);
  const procurementSubtotal = useMemo(() => {
    const rows = filtered.filter(isProcurement);
    return rows.length ? summarizeProfitRows(rows, costBySku) : null;
  }, [filtered, costBySku]);
  const procurementProfits = useMemo(() => procurementProfitsByStore(calculated), [calculated]);
  useEffect(() => {
    const pending = calculation.loading || calculation.error;
    onReadiness?.({ ledgerId: snapshot?.ledger?.id, mode: snapshot?.ledger?.accountingMode,
      workspaceId: snapshot?.ledger?.workspaceId, period: snapshot?.ledger?.period, warehouseRate: snapshot?.ledger?.warehouseRate,
      productProfitExact: ledgerSummary.exactTotals.profit, profitFraction: ledgerSummary.profitFraction,
      missingCount: pending ? null : ledgerSummary.missing, procurementProfits: pending ? null : procurementProfits });
  }, [onReadiness, snapshot?.ledger, calculation.loading, calculation.error, ledgerSummary, procurementProfits]);
  const nextStep = ledgerNextStep(snapshot?.ledger, { missingCount: ledgerSummary.missing, loading: calculation.loading });
  const { revenue, totalUnits, purchaseCosts, warehouseFees, matchedProfit, missing, missingErp } = filteredSummary;
  const monthlySummary = snapshot?.ledger ? monthlyProfitSummary({ ledger: snapshot.ledger, reportState, productProfitExact: ledgerSummary.exactTotals?.profit, productProfitFraction: ledgerSummary.profitFraction, missingCostCount: calculation.loading || calculation.error ? null : ledgerSummary.missing }) : null;

  const allMissingCostsHref = buildProfitHref({ ledgerId: snapshot?.ledger?.id, view: 'cost', storeFilter: 'all', missingOnly: true });

  const columns = useMemo(() => [
    {
      accessorKey: "platformSku",
      header: "平台 SKC / SKU",
      enableSorting: false,
      size: 166,
      meta: { headerStyle: { width: "166px" } },
      cell: ({ getValue, row }) => <div>
        <strong className="mono table-code" title={getValue()}>{getValue()}</strong>
        {isProcurement(row.original) && <small className="profit-attribute">店铺代采</small>}
        {row.original.attribute && <small className="profit-attribute">{row.original.attribute}</small>}
        {row.original.orderNumber && <small className="profit-attribute">采购单号 {row.original.orderNumber}</small>}
      </div>,
    },
    {
      id: "qty", accessorFn: row => row.quantityExact ?? row.qty,
      header: "数量",
      enableSorting: false,
      size: 55,
      meta: { headerStyle: { width: "55px", textAlign: "right" }, cellStyle: { textAlign: "right" } },
      cell: ({ getValue }) => <span className="mono table-number">{groupedAmount(getValue() ?? 0)}</span>,
    },
    {
      id: "revenue", accessorFn: row => row.revenueExact ?? row.revenue,
      header: "销售金额",
      enableSorting: false,
      size: 90,
      meta: { headerStyle: { width: "90px", textAlign: "right" }, cellStyle: { textAlign: "right" } },
      cell: ({ getValue }) => <span className="mono table-number profit-revenue">{currency(getValue() ?? 0)}</span>,
    },
    {
      id: "unitCost",
      header: "采用单件成本",
      enableSorting: false,
      size: 100,
      meta: { headerStyle: { width: "100px", textAlign: "right" }, cellStyle: { textAlign: "right" } },
      cell: ({ row }) => row.original.unitCost != null ? <span title={amountHint(row.original, "unitCost")} className={`mono table-number ${row.original.costSource === "erp" ? "profit-cost-formal" : "profit-cost-reference"}`}>{formatAccountingUnitCost(row.original.unitCostExact ?? row.original.unitCost, row.original.accountingMode ?? snapshot?.ledger?.accountingMode)}{row.original.costSource === "approved_1688" ? <small>人工参考</small> : null}</span> : row.original.reference1688Cost?.unitCost != null ? <span className="mono table-number profit-cost-reference" title="1688 参考成本">{currency(row.original.reference1688Cost.unitCost)}<small>参考</small></span> : <span className="pending-text" aria-label="缺少单件成本">—</span>,
    },
    {
      id: "purchaseCost", accessorFn: row => row.purchaseCostExact ?? row.purchaseCost,
      header: "总采购成本",
      enableSorting: false,
      size: 94,
      meta: { headerStyle: { width: "94px", textAlign: "right" }, cellStyle: { textAlign: "right" } },
      cell: ({ row, getValue }) => getValue() != null ? <span title={amountHint(row.original, "purchaseCost")} className="mono table-number">{currency(getValue())}</span> : <span className="pending-text">待成本</span>,
    },
    {
      id: "warehouseCost", accessorFn: row => row.warehouseCostExact ?? row.warehouseCost,
      header: "仓储成本",
      enableSorting: false,
      size: 88,
      meta: { headerStyle: { width: "88px", textAlign: "right" }, cellStyle: { textAlign: "right" } },
      cell: ({ getValue }) => <span className="mono table-number">{currency(getValue() ?? 0)}</span>,
    },
    {
      id: "profit", accessorFn: row => row.profitExact ?? row.profit,
      header: "总利润",
      enableSorting: false,
      size: 95,
      meta: { headerStyle: { width: "95px", textAlign: "right" }, cellStyle: { textAlign: "right" } },
      cell: ({ row, getValue }) => getValue() == null ? <span className="pending-text" aria-label="待补成本后计算利润">—</span> : <strong title={amountHint(row.original, "profit")} className={`mono table-number ${Number(getValue()) < 0 ? "profit-negative" : "profit-positive"}`}>{currency(getValue())}</strong>,
    },
    {
      id: "costStatus",
      header: "成本状态",
      enableSorting: false,
      size: 142,
      meta: { headerStyle: { width: "142px", position: "sticky", right: 0, zIndex: 2, background: "var(--surface-soft)" }, cellStyle: { position: "sticky", right: 0, zIndex: 1, background: "var(--row-fill, var(--surface))" } },
      cell: ({ row }) => {
        const item = row.original;
        const cost = costBySku.get(canonicalPlatformSku(item.platformSku));
        const ignored = cost?.ignoredAnomaly || cost?.resolutions?.some(resolution => resolution.action === 'ignore_anomaly');
        const entry = reviewReasons?.get(storeSkuKey(item.store, item.platformSku));
        const priceReview = !item.finalizable && entry?.state === 'anomaly_pending';
        const mappingIssue = item.costIdentityIssue || (!item.finalizable && entry?.mappingIssue);
        const mode = !mappingIssue && item.manualCostConflict ? 'edit' : item.finalizable || priceReview || mappingIssue ? 'details' : 'edit';
        const status = mappingIssue ? '归属待核对' : item.manualCostConflict ? '人工价待确认' : item.finalizable
          ? item.costSource === 'manual_override' ? '人工更正' : ignored ? '异常已忽略' : 'ERP 已采用'
          : entry?.inlineReason ?? '原因待查';
        const action = mappingIssue ? '核对映射' : item.manualCostConflict ? '确认人工价' : item.finalizable ? '成本详情' : priceReview ? '核对采购价' : '补录成本';
        const open = () => {
          if (onCostDetails) onCostDetails({ store: item.store, platformSku: item.platformSku, mode, ledgerId: snapshot.ledger.id, workspaceId: snapshot.ledger.workspaceId });
          else setManualTarget({ ...item, mode });
        };
        return <div className="profit-status-actions"><Badge tone={item.finalizable && !ignored && !item.manualCostConflict ? 'success' : 'warning'}>{status}</Badge><button className="inline-link" onClick={open}>{action}</button></div>;
      },
    },
  ], [costBySku, onCostDetails, reviewReasons, snapshot?.ledger?.id, snapshot?.ledger?.workspaceId]);

  const applyRate = async () => {
    const next = Number(rateDraft);
    if (!Number.isFinite(next) || next < 0 || !snapshot?.ledger) return;
    try {
      if (snapshot.ledger.accountingMode) await updateLedgerWarehouseRate(snapshot.ledger.id, next, undefined, snapshot.ledger.accountingMode);
      else await updateLedgerWarehouseRate(snapshot.ledger.id, next);
      setWarehouseRate(next);
      setRateDialog(false);
      notify(`仓储费率已更新为每件 ${displayMoney(next)} 元，利润已重新计算。`);
    } catch (error) {
      notify(error.message, "error");
    }
  };

  if (snapshot === undefined) {
    return <><Panel className="route-loader">正在读取月度账本...</Panel></>;
  }

  const scopeFilters = <ProfitScopeFilters filter={filterState} stores={stores} suppliers={suppliers} workspaceId={snapshot?.ledger?.workspaceId}
    scopeRows={scopeRows} showStore={!suppliedSnapshot} onChange={patch => {
      if (patch.missingOnly === true) {
        setDetailsOpen(true);
        saveProfitViewState(detailsStateKey, { detailsOpen: true });
      }
      changeFilter(patch);
    }} />;
  if (calculation.loading && !calculated.length && !manualTarget) return <>{scopeFilters}<Panel className="route-loader" role="status">{calculationStatus.startsWith('正在') ? calculationStatus : calculationStatus === "recalculating" ? "正在后台计算本月利润…" : "正在读取本月利润…"}<progress aria-label="本月利润计算进度" /></Panel></>;
  if (calculation.error && !calculated.length) {
    return <>{scopeFilters}<Panel><div role="alert"><h2>本月利润待处理</h2><p>{calculation.error}</p><p>尚未计算商品利润，请按上方原因处理。若为来源数据错误，请核对台账；旧扣款需登记为独立扣款来源。</p></div><Button onClick={() => { setRetryCalculation(value => value + 1); }}>重新读取</Button><Button onClick={() => navigate("/ledger")}>核对月度账本</Button><Button disabled>导出利润表</Button></Panel></>;
  }
  if (!snapshot?.ledger || !snapshot.rows?.length) {
    return (
      <Panel><EmptyState icon={CalendarDays} title="还没有可核算的月度台账" description="先导入销售台账，再取得 ERP 成本。符合条件的成本会自动采用，缺失或异常可逐项核对。"
        action={<Button variant="primary" icon={Plus} onClick={() => navigate(snapshot?.ledger?.id
          ? '/import-preview?' + new URLSearchParams({ledger:snapshot.ledger.id}) : '/import-preview',
          { state:{ importReturnTo:location.pathname + location.search } })}>导入月度台账</Button>} /></Panel>
    );
  }

  return (
    <>
      {!suppliedSnapshot ? <div className="profit-section-toolbar"><p>{calculated.length} 条 SKU 明细 · 核对成本后形成月度结果</p><div className="page-actions"><Button icon={CalendarDays} onClick={() => navigate("/ledger")}>月度账本</Button></div></div> : null}

      {calculation.error ? <div role="alert" className="profit-refresh-status">读取失败：{calculation.error} 以下为上次结果，请刷新后再导出。<Button onClick={() => setRetryCalculation(value => value + 1)}>重新读取</Button></div> : null}
      {calculation.loading ? <p className="profit-refresh-status" role="status">正在更新计算，当前显示上次结果；更新完成后可导出。</p> : null}
      {query !== deferredQuery ? <p className="profit-refresh-status" role="status">正在更新搜索结果…</p> : null}
      {!suppliedSnapshot ? <section className="profit-next-step" aria-label="本月下一步">
        <div><strong>本月下一步</strong><span>{nextStep.text}</span></div>
        {nextStep.action ? <Button disabled={Boolean(calculation.loading || calculation.error)} onClick={() => navigate(nextStep.key === 'cost' ? allMissingCostsHref : buildProfitHref({ ledgerId: snapshot.ledger.id, view: 'detail' }))}>{nextStep.action}</Button> : null}
      </section> : null}
      {!suppliedSnapshot && missing ? <CostAttention missing={missing} /> : null}
      <div className="profit-overview">
      {monthlySummary ? <MonthlyProfitSummary summary={monthlySummary} ledger={snapshot.ledger} hasProcurement={Boolean(procurementProfits?.size)} onEdit={onEditSupplement}
        onShowRates={() => setShopRatesLedger(snapshot.ledger.id)} /> : null}
      <Modal open={shopRatesLedger === snapshot.ledger.id} size="large" title={snapshot.ledger.period+' · 店铺利润率'} onClose={() => setShopRatesLedger(null)}>
        <ShopProfitRates rows={calculated} store={storeFilter} state={reportState} ledger={snapshot.ledger} pending={Boolean(calculation.loading || calculation.error)} />
      </Modal>
      <section className="profit-product-summary" aria-label="商品利润小计">
      <p className="profit-subtotal-label">商品小计<span>当前筛选范围</span></p>
      <div className="profit-summary-strip profit-summary-products">
        <div className="profit-summary-item"><span><ShoppingCart size={15} aria-hidden="true" />销售金额</span><MetricAmount>{currency(filteredSummary.exactTotals?.revenue ?? revenue)}</MetricAmount><small>{groupedAmount(filteredSummary.exactTotals?.quantity ?? totalUnits)} 件</small>
          {procurementSubtotal && <small>其中代采 {currency(procurementSubtotal.exactTotals.revenue)} · {groupedAmount(procurementSubtotal.exactTotals.quantity)} 件</small>}</div>
        <div className="profit-summary-item"><span><PackageCheck size={15} aria-hidden="true" />{missing ? "已确认采购成本" : "总采购成本"}</span><MetricAmount>{missing && !filteredSummary.hasConfirmedCosts ? "待补成本" : currency(filteredSummary.exactTotals?.purchaseCost ?? purchaseCosts)}</MetricAmount><small>{missing ? "缺失成本未按零计算" : "单件成本 × 销量"}</small>
          {procurementSubtotal && <small>其中代采 {procurementSubtotal.missing ? procurementSubtotal.hasConfirmedCosts ? '已确认 '+currency(procurementSubtotal.exactTotals.purchaseCost)+'，部分待补' : '待补成本' : currency(procurementSubtotal.exactTotals.purchaseCost)}</small>}</div>
        <button className="profit-summary-item profit-summary-action" onClick={() => { setRateDraft(String(warehouseRate)); setRateDialog(true); }}><span><Warehouse size={15} aria-hidden="true" />仓储成本</span><MetricAmount>{currency(filteredSummary.exactTotals?.warehouseCost ?? warehouseFees)}</MetricAmount><small>每件 {displayMoney(warehouseRate)} 元 · 点击调整</small>
          {procurementSubtotal && <small>其中代采 {currency(procurementSubtotal.exactTotals.warehouseCost)}</small>}</button>
        <div className={`profit-summary-item profit-summary-total ${missing ? "is-pending" : ""}`}><span><CircleDollarSign size={15} aria-hidden="true" />商品利润</span><MetricAmount>{missing ? "待确认成本" : currency(filteredSummary.exactTotals?.profit ?? matchedProfit)}</MetricAmount><small>{missing ? `${missing} 条店铺 SKU 尚未确认成本` : "金额 − 采购 − 仓储"}</small>
          {procurementSubtotal && <small>其中代采 {procurementSubtotal.missing ? '待确认成本' : currency(procurementSubtotal.exactTotals.profit)}</small>}</div>
      </div>

      </section>
      </div>
      <div className="profit-detail-area" ref={detailsPanel}>
      {focus && <div className="profit-product-context" tabIndex={-1} data-profit-focus>
        <strong>{snapshot.ledger.period} 月度利润明细 · {focus.label}</strong>
        <span>{focus.stores.length ? '店铺 ' + focus.stores.join('、') : '全部店铺'}{focus.saleSource && ' · '+salesSourceNames[focus.saleSource]}</span>
        <button type="button" className="inline-link" onClick={() => changeFilter({query:'',storeFilter:'all'})}>查看全部商品</button>
      </div>}
      {scopeFilters}
      <details open={detailsOpen} onToggle={event => {
        const open = event.currentTarget.open;
        if (open !== detailsOpen) {
          setDetailsOpen(open);
          saveProfitViewState(detailsStateKey, { detailsOpen: open });
        }
      }}>
        <summary>查看利润明细与成本更正 <span>{skcCount} 个平台 SKC · {storeSkuCount} 条店铺 SKU</span></summary>
        {detailsOpen ? <section aria-label="月度利润明细" className="profit-table-panel" aria-busy={query !== deferredQuery}>
        {focus && !filtered.length && !calculation.loading ? <p className="editor-inline-note">该商品在所选店铺本月没有销售核算行。已采用的代发节省可在趋势明细中查看。</p> : null}
        <ProfitGroups key={viewStateKey} stateKey={viewStateKey} groups={groupedFiltered} groupCache={groupCache} columns={columns}
          initiallyExpanded={Boolean(focus) || missingOnly} expandRequest={focus && !calculation.loading ? viewStateKey : !calculation.loading && pendingReveal.current === filterIdentity(filterState) ? revealSequence : 0} />
      </section> : null}
      </details>
      </div>

      <Modal open={rateDialog} title="修改仓储费率" description="费率按每件售出商品计入当前月度账本，可随时调整。" onClose={() => setRateDialog(false)} footer={<><Button onClick={() => setRateDialog(false)}>取消</Button><Button variant="primary" disabled={!rateDraft || Number(rateDraft) < 0} onClick={applyRate}>应用费率</Button></>}><div className="form-field"><label htmlFor="warehouse-rate" className="required">每件仓储费率（CNY）</label><input id="warehouse-rate" className="text-input mono" type="number" inputMode="decimal" min="0" step="any" value={rateDraft} onChange={(event) => setRateDraft(event.target.value)} /></div></Modal>
      {manualTarget ? <ManualCostDialog ledger={snapshot.ledger} row={calculated.find(row => row.id === manualTarget.id) ?? manualTarget} viewFirst={manualTarget.mode === 'details'} onClose={() => setManualTarget(null)} /> : null}

    </>
  );
}

function OpeningProfitTask({ ledger }) {
  const { tasks, error } = useErpCollectionTasks(ledger.workspaceId, ledger.id);
  const owned = tasks.filter(task => task.workspaceId === ledger.workspaceId && task.ledgerId === ledger.id && task.ledgerPeriod === ledger.period && task.runMode !== 'catalog');
  const task = currentLedgerCollectionTask(owned);
  return <Panel role="status" className="profit-opening">
    {isCostCollectionInProgress(task) && !error ? <p data-profit-task-status><strong>{erpCollectionPresentation(task).title}</strong>
      {Number.isInteger(task.summary?.delivered) && Number.isInteger(task.summary?.total) ? ` · 已送达 ${task.summary.delivered} / ${task.summary.total} 个 SKC` : ''}</p> : null}
    <p>正在读取本月销售与成本，核算完成后显示利润明细。</p>
  </Panel>;
}

export function ProfitViewsContent({ monthControl = null, selectedLedger = null }) {
  const [readiness, setReadiness] = useState(null);
  const [reportState, setReportState] = useState(null);
  const [lastProcurement, setLastProcurement] = useState(null);
  const [supplementEditor, setSupplementEditor] = useState(null);
  const [costTarget, setCostTarget] = useState(null);
  const [reviewReasons, setReviewReasons] = useState(null);
  const [detailsRequest, setDetailsRequest] = useState(null);
  const [retry, setRetry] = useState(0);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const snapshot = useLatestSalesImport(params.get("ledger"), undefined, retry, true);
  const headerLedgerId = selectedLedger?.id ?? params.get('ledger');
  useEffect(() => {
    if (headerLedgerId) void listErpCostInbox({ ledgerId:headerLedgerId, displayOnly:true, statuses:[] }).catch(() => {});
  }, [headerLedgerId]);
  useEffect(() => { setSupplementEditor(null); setCostTarget(null); setLastProcurement(null); }, [snapshot?.ledger?.id, snapshot?.ledger?.workspaceId]);
  useEffect(() => {
    if (params.get('edit') !== 'deduction' || !snapshot?.ledger || snapshot.ledger.id !== params.get('ledger')) return;
    const next = new URLSearchParams(params);
    next.delete('edit');
    setParams(next, { replace: true, state: location.state });
    setSupplementEditor('missing-deductions');
  }, [params, setParams, snapshot?.ledger, location.state]);
  const filter = useMemo(() => readProfitFilter(params, snapshot?.ledger?.id, { workspaceId: snapshot?.ledger?.workspaceId }), [params, snapshot?.ledger?.id, snapshot?.ledger?.workspaceId]);
  const store = filter.storeFilter;
  const stores = useMemo(() => [...new Set((snapshot?.rows ?? []).map(row => row.store))], [snapshot?.rows]);
  const changeScope = patch => {
    const next = { ...filter, ...patch };
    const nextParams = buildProfitQuery({ ledgerId: snapshot.ledger.id, workspaceId: snapshot.ledger.workspaceId, ...next, view: "detail" });
    nextParams.set("store", next.storeFilter || "all");
    nextParams.set("missing", next.missingOnly ? "1" : "0");
    setParams(nextParams, { replace: true, state:location.state });
    saveProfitFilter(snapshot.ledger.id, next);
  };
  const ledger = snapshot?.ledger ?? selectedLedger;
  const header = ledger && <PageHeader title="利润核算" context={monthControl ? null : ledger.period}
    actions={<div className="profit-workspace-controls">
      {monthControl}
      {snapshot?.ledger && <label>店铺 <select className="select-input" aria-label="查看店铺" value={store} onChange={event => changeScope({storeFilter:event.target.value})}>
        <option value="all">全部店铺</option>{stores.map(name => <option key={name}>{name}</option>)}
      </select></label>}
      <Button icon={CalendarDays} onClick={() => navigate('/ledger')}>月度账本</Button>
    </div>} />;
  if (snapshot === undefined) return <>{header}{selectedLedger ? <OpeningProfitTask ledger={selectedLedger} /> : <Panel role="status">正在读取月度账本…<progress aria-label="读取账本" /></Panel>}</>;
  if (snapshot?.error) return <Panel><p role="alert">账本读取失败：{snapshot.error}</p><Button onClick={() => setRetry(value => value + 1)}>重新读取</Button></Panel>;
  if (!snapshot?.ledger) return <Panel><EmptyState icon={CalendarDays} title="开始本月利润核算" description="导入销售台账后，在这里采集成本、处理异常并导出利润表。" action={<Button variant="primary" onClick={() => navigate('/import-preview')}>导入月度台账</Button>} /></Panel>;
  if (store !== 'all' && !stores.includes(store)) return <Panel><p role="alert">当前账本没有此店铺。</p><Button onClick={() => changeScope({storeFilter:'all'})}>查看全部店铺</Button></Panel>;
  return <>
    {header}
    <section id="monthly-report-section" className="profit-report-section profit-report-top" tabIndex={-1} aria-label="本月报告">
      <MonthlyReportManager compact key={'report/'+snapshot.ledger.id} ledgerId={snapshot.ledger.id} workspaceId={snapshot.ledger.workspaceId}
        calculation={readiness}
        onState={setReportState} editor={supplementEditor} onEdit={setSupplementEditor} selectedStore={store} onProcurementImported={setLastProcurement}
        missingCostCount={readiness?.ledgerId === snapshot.ledger.id && readiness.mode === snapshot.ledger.accountingMode ? readiness.missingCount : null}
        procurementProfits={readiness?.ledgerId === snapshot.ledger.id && readiness.mode === snapshot.ledger.accountingMode ? readiness.procurementProfits : null}
        onOpenCosts={() => setDetailsRequest({ ledgerId: snapshot.ledger.id })} />
    </section>
    <CostMatchingContent compact suppliedSnapshot={snapshot} key={'cost/'+snapshot.ledger.id}
      validatedContext={{workspaceId:snapshot.ledger.workspaceId, ledgerId:snapshot.ledger.id, store}}
      procurement={reportState?.ledgerId === snapshot.ledger.id && reportState.workspaceId === snapshot.ledger.workspaceId ? reportState.data?.procurement : null}
      lastProcurement={lastProcurement?.ledgerId === snapshot.ledger.id && lastProcurement.workspaceId === snapshot.ledger.workspaceId ? lastProcurement : null}
      reviewTarget={costTarget} onReviewReasons={setReviewReasons} onReviewClose={() => setCostTarget(null)} />
    <ProfitWorkspaceContent suppliedSnapshot={snapshot} onReadiness={setReadiness} reportState={reportState}
      reviewReasons={reviewReasons?.ledgerId === snapshot.ledger.id && reviewReasons.workspaceId === snapshot.ledger.workspaceId ? reviewReasons.byStoreSku : null}
      onEditSupplement={setSupplementEditor} onCostDetails={setCostTarget} detailsRequest={detailsRequest} key={'profit/'+snapshot.ledger.id} />
  </>;
}

export default function ProfitPanel() {
  return <AppShell pageClass="profit-page"><ProfitViewsContent /></AppShell>;
}
