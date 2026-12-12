import ErpAnomalyActions from '../components/ErpAnomalyActions';
import { useCostEditingGuard } from '../hooks/useCostEditingGuard';
import { useErpInboxEvidence } from '../hooks/useErpInboxEvidence';
import { assertLedgerCostEditingReady } from '../data/repositories/erpCostEditingGuard';
import CostAttention from '../components/CostAttention';
import { revealErpCollectionProgress } from '../components/ErpBackgroundNotice';
import { registerCostCatalogCompanion } from "../data/repositories/erpCatalogRepository";
import { erpLedgerVersion } from '../domain/erpLedgerVersion';
import { runDerivedComputation } from '../data/repositories/derivedComputationService';
import { canReviewErpCostRound, currentLedgerCollectionTask, erpCollectionPresentation, hasFinishedCostAttemptWithIssues, holdsErpCostRequest, isActiveErpCollection, isCostCollectionInProgress } from '../domain/erpCollectionStatus';
import { useErpCollectionTasks } from '../hooks/useErpCollectionTasks';
import ErpCollectionProgress from '../components/ErpCollectionProgress';
import CostCollectionHistory from '../components/CostCollectionHistory';
import { formatAccountingUnitCost } from "../lib/profitPrecision";
import PurchaseEvidenceDetails from '../components/PurchaseEvidenceDetails';
import { erpAdoptionReadiness } from "../domain/erpAdoptionReadiness";
import { ERP_COST_BATCH_VERSION } from "../domain/erpCostBatchEnvelope";
import { cancelAutoErpRequest, ensureAutoErpRequest, erpRequestScopeKey } from "../lib/autoErpRequest";
import { prepareCostRecollection, runCostRecollection } from '../lib/erpCostRecollection';
import { createManualOverrideLookup, manualCostConflicts, storeSkuKey } from "../domain/manualCostOverride";
import { buildLedgerSkuIdentityIndex, resolveLedgerCostDecision, describeLedgerCostIdentityIssue } from '../domain/ledgerCostIdentity';
import { costEvaluationPeriod } from '../domain/inventoryAccounting';
import ErpCollectionLauncher from '../components/ErpCollectionLauncher';
import ErpCostRecollectionDialog from '../components/ErpCostRecollectionDialog';
import ManualCostDialog from "./ManualCostDialog";
import WarehouseHistoryDialog from './WarehouseHistoryDialog';
import { getProfitPageCostEvidence, readErpHistoryMappings } from '../data/repositories/profitRepository';
import { profitCostWithinPeriod } from '../domain/profitPageProjection';
import CostMatchGroupRows, { CostMatchTableHeader } from "./CostMatchGroupRows";
import { ErpPendingSkuList } from './ErpInboxReviewPanel';
import { buildErpInboxReview, readErpInboxReviewEvidence } from '../lib/erpInboxReview';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams, useLocation } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { AlertCircle, CheckCircle2, ClipboardPaste, FileJson, FileUp, Inbox, Info, ListChecks, PlugZap, Upload, Warehouse } from "lucide-react";
import AppShell from "../components/AppShell";
import DataTable from "../components/DataTable";
import ErpAssistantSetup from "../components/ErpAssistantSetup";
import ErpResponseDetails from '../components/ErpResponseDetails';
import ProfitScopeFilters from "../components/ProfitScopeFilters";
import { isDesktopRuntime } from "../lib/desktopRuntime";
import { Badge, Button, EmptyState, Modal, PageHeader, Panel, useToast } from "../components/UI";
import { getErpCostInbox, getLatestErpCostRequest, listErpCostInbox, listErpCostRequests, markErpCostInboxStatus, processErpCostInboxAdoption, rejectErpCostInboxBatches, saveErpCostRequest, savePublishedErpCostBatch, switchLoadedErpCostInbox, voidPublishedErpCostBatch } from "../data/database";
import { reconcileErpCostRows } from "../domain/erpCosts";
import { upsertCostResolution } from "../domain/erpCostResolution";
import { collectErpPlatformSkcs } from "../domain/erpQueryScope";
import { missingErpCostScope, needsNarrowerCostRequest, retryErpCostScope } from '../domain/erpCostSupplement';
import { procurementCostScopes } from '../domain/procurementCostScope';
import { isProcurement } from '../domain/procurementIdentity';
import ProcurementCostNotice from './ProcurementCostNotice';
import { buildErpInboxQueue, ERP_INBOX_MATCH_REASONS } from "../domain/erpInboxMatching";
import { canonicalPlatformSkc, canonicalPlatformSku } from "../domain/identifiers";
import { useLatestSalesImport } from "../hooks/useLatestSalesImport";
import { useLedgerIdentity } from "../hooks/useLedgerIdentity";
import { buildErpCostTemplate, parseErpCostInput } from "../lib/erpCostImport";
import { countProfitIdentities, groupImportedSales } from "../lib/profit";
import { registerErpBridgeRequest, controlErpCollectionTask } from "../lib/erpInboxTransport";
import { buildProfitHref, buildProfitQuery, filterProfitRowsByScope, searchProfitRows, readProfitFilter, saveProfitFilter } from "../lib/profitFilter";
import { buildErpInboxHistory, matchesCostQuery, groupAuxiliaryCostRows, groupCostMatchesBySkc, isUnmappedCostMatch, rejectErpInboxBatchesForCostMatching, switchLoadedErpInboxDraft, withLedgerAttributes } from "../lib/costMatching";
import { clearCostDraft, invalidateLegacyCostDrafts, readRestorableCostDraft, writeCostDraft } from "../lib/costMatchingDraft";
import { recoverCompleteErpCostDrafts } from "../lib/erpLegacyDraftRecovery";
import { ERP_ADOPTION_ITEM_LABELS, describeErpAdoptionReason, groupAdoptionExceptions, summarizeAdoptionForDisplay } from "../lib/erpAdoptionPresentation";
import { CostMatchingDeleteBatchDialog, CostMatchingInboxQueueDialog, CostMatchingVoidBatchDialog } from "./CostMatchingInboxDialogs";

const currency = (value) => value.toLocaleString("zh-CN", { style: "currency", currency: "CNY", minimumFractionDigits: 2 });
const costViewCache = new Map();

export function CostMatchingContent({ validatedContext, onPublished, suppliedSnapshot, compact = false, reviewTarget = null, onReviewClose, onReviewReasons, procurement, lastProcurement }) {
  const snapshot = useLatestSalesImport(validatedContext?.ledgerId, suppliedSnapshot);
  if (snapshot === undefined) return <Panel>正在验证成本核对范围...</Panel>;
  if (!validatedContext?.ledgerId || snapshot?.ledger?.id !== validatedContext.ledgerId || snapshot?.ledger?.workspaceId !== validatedContext.workspaceId || (validatedContext.store !== "all" && !snapshot.rows.some((row) => row.store === validatedContext.store))) return <Panel><p role="alert">账本或店铺不属于当前工作区，请重新选择。</p></Panel>;
  return <CostMatchingBody key={`${validatedContext.workspaceId}/${validatedContext.ledgerId}`} validatedContext={validatedContext} onPublished={onPublished} suppliedSnapshot={snapshot} compact={compact} reviewTarget={reviewTarget} onReviewClose={onReviewClose} onReviewReasons={onReviewReasons}
    procurement={procurement} lastProcurement={lastProcurement}/>;
}

export default function CostMatching() {
  return <AppShell pageClass="cost-page"><CostMatchingBody /></AppShell>;
}
async function sha256Text(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((item) => item.toString(16).padStart(2, "0")).join("");
}

async function readCostFileText(file) {
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (!["xlsx", "xls"].includes(extension)) return file.text();

  const XLSX = await import("xlsx");
  const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: false });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error("成本工作簿中没有可读取的工作表。");
  return XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName], { FS: "\t", RS: "\n" });
}

function ReceiptEvidence({ summary, children }) {
  return children(useErpInboxEvidence(summary));
}

function describeProfitFilter(filter) {
  const parts = [];
  if (filter.query) parts.push(`搜索“${filter.query}”`);
  if (filter.storeFilter !== "all") parts.push(`店铺：${filter.storeFilter}`);
  if (Array.isArray(filter.supplierSelection)) parts.push(filter.supplierSelection.length ? `供方货号：${filter.supplierSelection.length} 个` : "未选择供方货号");
  if (filter.missingOnly) parts.push("只看缺成本");
  return parts.length ? parts.join(" · ") : "全部利润明细";
}

function EvidencePreview({ variants }) {
  const unmapped = variants.filter(isUnmappedCostMatch);
  if (unmapped.length === 0) return null;
  return (
    <div className="cost-evidence-inline">
      {unmapped.map((item) => {
        const records = Array.isArray(item.purchaseRecords) ? item.purchaseRecords : [];
        const excluded = Array.isArray(item.excludedRecords) ? item.excludedRecords : [];
        return <details key={`${item.canonicalPlatformSku || item.sourceWarehouseSku}-evidence`}>
          <summary>查看 {item.sourceWarehouseSku || "未映射仓库 SKU"} 原始证据</summary>
          <div className="cost-evidence-inline-body">
            <span>平台 SKU：{item.sourcePlatformSku || "未映射"} · 平台 SKC：{item.platformSkc || "未映射"}</span>
            <span>证据引用：{item.raw?.evidenceRef || item.evidenceRef || "缺失"}</span>
            <span>采购记录 {records.length} 条 · 排除记录 {excluded.length} 条 · 警告 {Array.isArray(item.sourceWarnings) ? item.sourceWarnings.length : 0} 条</span>
            {records.slice(0, 3).map((record) => <small key={record.recordId || `${record.purchaseDate}-${record.unitPrice}`}>采购 {record.recordId || "未知记录"} · {record.purchaseDate || "日期未知"} · {record.unitPrice == null ? "单价未知" : currency(record.unitPrice)}</small>)}
            {excluded.slice(0, 3).map((record) => <small key={record.recordId || `excluded-${record.purchaseDate}`}>排除 {record.recordId || "未知记录"} · {(record.exclusionReasons || []).join("；") || "原因未知"}</small>)}
          </div>
        </details>;
      })}
    </div>
  );
}

const COST_HISTORY_VISIBILITY = 'lworkstation:show-cost-history';

function CostMatchingBody({ validatedContext, onPublished, suppliedSnapshot, compact = false, reviewTarget = null, onReviewClose, onReviewReasons, procurement, lastProcurement }) {
  const desktop = isDesktopRuntime();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { notify } = useToast();
  const [historyVisible, setHistoryVisible] = useState(() => {
    try { return window.localStorage.getItem(COST_HISTORY_VISIBILITY) === '1'; } catch { return false; }
  });
  function changeHistoryVisibility(visible) {
    setHistoryVisible(visible);
    try { window.localStorage.setItem(COST_HISTORY_VISIBILITY, visible ? '1' : '0'); } catch { /* Use the current view if storage is unavailable. */ }
  }
  const fileInputRef = useRef(null);
  const ledgerId = validatedContext?.ledgerId ?? searchParams.get("ledger");
  const filterSearchKey = searchParams.toString();
  const snapshot = useLatestSalesImport(ledgerId, suppliedSnapshot);
  const manualFor = useMemo(() => createManualOverrideLookup(snapshot?.approvals), [snapshot?.approvals]);
  const manualConflicts = useMemo(() => manualCostConflicts(snapshot?.approvals, snapshot?.ledger), [snapshot?.approvals, snapshot?.ledger]);
  const queryLedgerId = ledgerId ?? snapshot?.ledger?.id;
  const profitFilter = useMemo(() => ({ ...readProfitFilter(searchParams, ledgerId || snapshot?.ledger?.id, { workspaceId: snapshot?.ledger?.workspaceId }), ...(validatedContext ? { storeFilter: validatedContext.store } : {}) }), [filterSearchKey, ledgerId, validatedContext, snapshot?.ledger?.id, snapshot?.ledger?.workspaceId]);
  const profitHref = useMemo(() => buildProfitHref({ ledgerId, workspaceId: snapshot?.ledger?.workspaceId, ...profitFilter }), [ledgerId, profitFilter, snapshot?.ledger?.workspaceId]);
  const importSearch = useMemo(() => {
    const next = new URLSearchParams(searchParams);
    if (ledgerId) next.set("ledger", ledgerId);
    return next.toString();
  }, [filterSearchKey, ledgerId]);
  const openLedgerImport = () => navigate(`/import-preview${importSearch ? `?${importSearch}` : ""}`, { state: { importReturnTo: `/profit${importSearch ? `?${importSearch}` : ""}` } });
  const viewKey = `${validatedContext?.workspaceId ?? ""}/${ledgerId ?? ""}/${profitFilter.storeFilter}`;
  const initialView = useMemo(() => {
    const saved = costViewCache.get(viewKey);
    return saved?.filterHref === profitHref ? saved : null;
  }, [viewKey, profitHref]);
  const tableHandleRef = useRef(null);
  const rememberTable = useCallback(handle => { if (handle) tableHandleRef.current = handle; }, []);
  const viewStateRef = useRef(null);
  const allInboxRecords = useLiveQuery(() => queryLedgerId ? listErpCostInbox({ ledgerId: queryLedgerId, statuses: ["pending", "loaded", "applied", "rejected", "voided"], displayOnly: true }) : [], [queryLedgerId]);
  const loadedRequests = useLiveQuery(() => queryLedgerId ? listErpCostRequests(queryLedgerId) : [], [queryLedgerId]);
  const requestRecords = useMemo(() => loadedRequests ?? [], [loadedRequests]);
  const latestRequest = requestRecords[0] ?? null;
  const collection = useErpCollectionTasks(snapshot?.ledger?.workspaceId, snapshot?.ledger?.id);
  const costGuard = useCostEditingGuard(snapshot?.ledger?.workspaceId, snapshot?.ledger?.id);
  const [recollectionTarget, setRecollectionTarget] = useState(null);
  const [recollectionIntent, setRecollectionIntent] = useState(null);
  const [recollectionBusy, setRecollectionBusy] = useState(false);
  const [recollectionError, setRecollectionError] = useState('');
  const recollectionBusyRef = useRef(false), recollectionScopeRef = useRef(null), recollectionAliveRef = useRef(true);
  const retrySupplement = useRef(null);
  useEffect(() => { recollectionAliveRef.current = true; return () => { recollectionAliveRef.current = false; }; }, []);
  const selectedRecollection = recollectionTarget?.workspaceId === snapshot?.ledger?.workspaceId && recollectionTarget?.ledgerId === snapshot?.ledger?.id ? recollectionTarget : null;
  const previousAttempt = retrySupplement.current;
  const latestTask = collection.tasks[0];
  const replacingTask = latestTask?.status === 'stopped' && previousAttempt?.task && previousAttempt.task.taskId === latestTask.taskId
    && !previousAttempt.result?.ok ? previousAttempt.task : null;
  const collectionTask = selectedRecollection
    ? collection.tasks.find(task => task.requestId === selectedRecollection.id) ?? null
    : replacingTask ? latestTask : currentLedgerCollectionTask(collection.tasks);
  const recollectionAwaitingTask = Boolean(selectedRecollection && !collectionTask);
  const location = useLocation();
  useEffect(() => {
    if (location.hash !== '#erp-collection-progress' || !collectionTask) return;
    const frame = requestAnimationFrame(revealErpCollectionProgress);
    return () => cancelAnimationFrame(frame);
  }, [location.hash, collectionTask?.taskId]);
  const activeCollection = isActiveErpCollection(collectionTask) ? collectionTask : null;
  // The service stops the old task before registering a narrower retry. Keep
  // that request's scope through the intermediate update (and a launch retry).
  const progressTask = replacingTask && collectionTask === latestTask ? replacingTask : collectionTask;
  const finishedWithIssues = hasFinishedCostAttemptWithIssues(progressTask);
  // Keep the finished request available for a targeted retry or optional material lookup.
  const optionalCatalog = collectionTask?.catalogMode === 'on_demand' && collectionTask.status === 'cost_complete'
    && collectionTask.batches.some(batch => batch.catalogStatus !== 'completed');
  const keepRequest = finishedWithIssues || progressTask !== collectionTask || optionalCatalog || holdsErpCostRequest(collectionTask);
  const scopeCollection = activeCollection ?? (keepRequest ? progressTask : null);
  const collectionRequest = scopeCollection ? requestRecords.find(request => request.id === scopeCollection.requestId) ?? null : null;
  const ledgerVersion = useMemo(() => erpLedgerVersion(snapshot?.batches), [snapshot?.batches]);
  const collectionScopeChanged = Boolean(scopeCollection && (scopeCollection.ledgerVersion !== ledgerVersion || scopeCollection.ledgerPeriod !== snapshot?.ledger?.period));
  const [collectionBusy, setCollectionBusy] = useState(false);
  const [drainingTask, setDrainingTask] = useState(null);
  const [collectionError, setCollectionError] = useState('');
  const locked = false;
  const ledgerLocked = false;
  const [sourceText, setSourceText] = useState("");
  const [sourceName, setSourceName] = useState("clipboard.tsv");
  const [parsedRows, setParsedRows] = useState(null);
  const [batchEnvelope, setBatchEnvelope] = useState(null);
  const [resolutions, setResolutions] = useState([]);
  const [parseError, setParseError] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [registrationState, setRegistrationState] = useState({ status: "idle", message: "" });
  const [registrationRetry, setRegistrationRetry] = useState(0);
  const [incomingCandidate, setIncomingCandidate] = useState(null);
  const [manualTarget, setManualTarget] = useState(null);
  const [erpAssistantOpen, setErpAssistantOpen] = useState(false);
  const [manualInputOpen, setManualInputOpen] = useState(false);
  const [warehouseHistoryOpen, setWarehouseHistoryOpen] = useState(false);
  const [warehouseHistoryFile, setWarehouseHistoryFile] = useState(null);
  const [inboxQueueOpen, setInboxQueueOpen] = useState(false);
  const [inboxOverviewRevision, setInboxOverviewRevision] = useState(0);
  const openInboxOverview = () => { setInboxOverviewRevision(value => value + 1); setInboxQueueOpen(true); };
  const [costRequestId, setCostRequestId] = useState(null);
  const [costRequest, setCostRequest] = useState(null);
  const [loadedInboxId, setLoadedInboxId] = useState(null);
  const [selectedPendingInboxIds, setSelectedPendingInboxIds] = useState(() => new Set());
  const [deleteBatchIds, setDeleteBatchIds] = useState([]);
  const [deletingBatches, setDeletingBatches] = useState(false);
  const [voidDraft, setVoidDraft] = useState(null);
  const [voidingBatch, setVoidingBatch] = useState(false);
  const [resultHighlighted, setResultHighlighted] = useState(false);
  const [expandedUnmappedGroups, setExpandedUnmappedGroups] = useState(() => new Set(initialView?.expandedGroups ?? []));
  viewStateRef.current = { filterHref: profitHref, expandedGroups: [...expandedUnmappedGroups] };
  useLayoutEffect(() => () => {
    costViewCache.delete(viewKey);
    costViewCache.set(viewKey, { ...viewStateRef.current, table: tableHandleRef.current?.getViewState() });
    if (costViewCache.size > 20) costViewCache.delete(costViewCache.keys().next().value);
  }, [viewKey]);
  const restoredDraftLedgerRef = useRef(null);
  const draftReadyLedgerRef = useRef(null);
  const [draftReadyLedger, setDraftReadyLedger] = useState(null);
  const previousRegistrationRef = useRef(null);
  const registrationStartedRef = useRef(false);
  const currentRegistrationScopeRef = useRef(null);
  const unloadedInboxIdsRef = useRef(new Set());
  const inboxLoadRef = useRef(null);
  const ledgerIdentityRef = useLedgerIdentity(snapshot?.ledger?.id);
  const effectiveRequestId = selectedRecollection?.id ?? costRequestId ?? latestRequest?.id ?? null;
  const requestForImport = requestRecords.find((request) => request.id === batchEnvelope?.requestId) ?? costRequest ?? latestRequest ?? null;
  const workspaceInboxRecords = useMemo(() => (allInboxRecords ?? []).filter((record) => (
    !snapshot?.ledger?.workspaceId || record.workspaceId === snapshot.ledger.workspaceId
  )), [allInboxRecords, snapshot?.ledger?.workspaceId]);
  const inboxRecords = useMemo(() => workspaceInboxRecords.filter((record) => ["pending", "loaded"].includes(record.status)), [workspaceInboxRecords]);
  const processedInboxRecords = useMemo(() => buildErpInboxHistory(workspaceInboxRecords, snapshot?.ledger?.id), [snapshot?.ledger?.id, workspaceInboxRecords]);
  const loadedInbox = useMemo(() => inboxRecords.find((record) => record.id === loadedInboxId) ?? null, [inboxRecords, loadedInboxId]);
  const sourceInbox = useMemo(() => workspaceInboxRecords.find(record => record.batchId === batchEnvelope?.batchId && record.ledgerId === snapshot?.ledger?.id) ?? null, [workspaceInboxRecords, batchEnvelope?.batchId, snapshot?.ledger?.id]);
  const currentInbox = loadedInbox ?? sourceInbox;
  const latestAdoptionInbox = useMemo(() => workspaceInboxRecords.filter(record => record.ledgerId === snapshot?.ledger?.id && (record.adoption?.version || record.adoptionFailure)).toSorted((a, b) => Date.parse(b.receivedAt ?? b.adoption?.processedAt) - Date.parse(a.receivedAt ?? a.adoption?.processedAt))[0] ?? null, [workspaceInboxRecords, snapshot?.ledger?.id]);
  const reviewAdoption = currentInbox ? currentInbox.adoption : latestAdoptionInbox?.adoption;
  const reviewAdoptionInbox = currentInbox ?? latestAdoptionInbox;
  const reviewAdoptionFailure = ['pending', 'loaded'].includes(reviewAdoptionInbox?.status) ? reviewAdoptionInbox?.adoptionFailure : null;
  const adoptionNotice = summarizeAdoptionForDisplay(reviewAdoption, { status: (currentInbox ?? latestAdoptionInbox)?.status, failure: reviewAdoptionFailure });
  const otherAdoptionFailure = currentInbox && latestAdoptionInbox?.id !== currentInbox.id && Date.parse(latestAdoptionInbox?.receivedAt) > Date.parse(currentInbox.receivedAt) && ['pending', 'loaded'].includes(latestAdoptionInbox?.status) ? latestAdoptionInbox?.adoptionFailure : null;
  const adoptionItemsBySku = useMemo(() => new Map((reviewAdoption?.items ?? []).map(item => [item.canonicalPlatformSku, item])), [reviewAdoption]);
  const rawExceptionGroups = useMemo(() => groupAdoptionExceptions(reviewAdoption), [reviewAdoption]);

  const persistedCostRows = useMemo(() => snapshot?.costs ?? [], [snapshot?.costs]);
  const effectiveCostRows = useMemo(() => {
    if (parsedRows !== null) {
      const incoming = new Set(parsedRows.filter((row) => row.platformSku).map((row) => canonicalPlatformSku(row.platformSku)));
      return [...persistedCostRows.filter((row) => !incoming.has(canonicalPlatformSku(row.platformSku))), ...parsedRows];
    }
    if (sourceText.trim()) return [];
    return persistedCostRows.length > 0 ? persistedCostRows : null;
  }, [parsedRows, persistedCostRows, sourceText]);

  useEffect(() => {
    invalidateLegacyCostDrafts();
  }, []);

  useEffect(() => {
    const currentLedgerId = snapshot?.ledger?.id;
    if (!currentLedgerId || restoredDraftLedgerRef.current === currentLedgerId) return;
    restoredDraftLedgerRef.current = currentLedgerId;
    draftReadyLedgerRef.current = null;
    setDraftReadyLedger(null);
    setSourceText(""); setParsedRows(null); setBatchEnvelope(null); setLoadedInboxId(null); setCostRequest(null); setCostRequestId(null);
    let cancelled = false;
    const restore = async () => {
      // Run the same safe migration here before the draft TTL can discard an
      // old complete batch when the app opens directly on this page.
      try { await recoverCompleteErpCostDrafts({ workspaceId: snapshot.ledger.workspaceId }); }
      catch { /* The background inbox cycle remains the recovery path. */ }
      const draft = await readRestorableCostDraft(currentLedgerId, { getInbox: getErpCostInbox });
      if (cancelled) return;
      draftReadyLedgerRef.current = currentLedgerId;
      setDraftReadyLedger(currentLedgerId);
      if (!draft) return;
      setSourceText(draft.sourceText);
      setSourceName(draft.sourceName || "已恢复成本草稿");
      setParsedRows(Array.isArray(draft.parsedRows) ? draft.parsedRows : null);
      setBatchEnvelope(draft.batchEnvelope ?? null);
      setResolutions(Array.isArray(draft.resolutions) ? draft.resolutions : []);
      setLoadedInboxId(draft.loadedInboxId ?? null);
      setParseError("");
      notify("已恢复本账本上次未发布的成本核对草稿。", "success");
    };
    void restore();
    return () => { cancelled = true; };
  }, [notify, snapshot?.ledger?.id]);

  useEffect(() => {
    const currentLedgerId = snapshot?.ledger?.id;
    if (!currentLedgerId || draftReadyLedgerRef.current !== currentLedgerId) return;
    if (!sourceText.trim()) { clearCostDraft(currentLedgerId); return; }
    writeCostDraft(currentLedgerId, { sourceText, sourceName, parsedRows, batchEnvelope, resolutions, loadedInboxId });
  }, [batchEnvelope, loadedInboxId, parsedRows, resolutions, snapshot?.ledger?.id, sourceName, sourceText]);

  const salesLines = useMemo(() => snapshot?.pageSales?.lines ?? (snapshot?.rows ? groupImportedSales(snapshot.rows) : []), [snapshot?.rows, snapshot?.pageSales]);
  const ledgerIdentities = useMemo(() => buildLedgerSkuIdentityIndex(snapshot?.rows), [snapshot?.rows]);
  const formalCostsBySku = useMemo(() => new Map((snapshot?.costs ?? []).map(row => [
    canonicalPlatformSku(row.platformSku), row,
  ])), [snapshot?.costs]);
  const formalSalesLines = useMemo(() => salesLines.map((row) => {
      const scope = { workspaceId: snapshot?.ledger?.workspaceId, ledgerId: snapshot?.ledger?.id, period: costEvaluationPeriod(snapshot?.ledger), store: row.store, platformSku: row.platformSku };
      const erpCost = formalCostsBySku.get(row.canonicalPlatformSku);
      const manualOverride = manualFor(scope);
      const decision = resolveLedgerCostDecision({ ...scope, accountingMode: snapshot?.ledger?.accountingMode, identity: ledgerIdentities.get(row.canonicalPlatformSku), erpCost, manualOverride }, snapshot?.profitPage ? profitCostWithinPeriod : undefined);
      return { ...row, erpCost, manualOverride, manualCostConflict: manualConflicts.get(storeSkuKey(row.store, row.platformSku)), decision, finalizable: decision.eligibleForExactProfit, costIdentityIssue: decision.identityIssue ?? null };
    }), [formalCostsBySku, salesLines, ledgerIdentities, snapshot?.ledger, snapshot?.profitPage, manualFor, manualConflicts]);
  const supplierSelectionKey = JSON.stringify([profitFilter.supplierSelection, profitFilter.supplierStoreSelection]);
  const scopedSalesLines = useMemo(() => filterProfitRowsByScope(formalSalesLines, profitFilter), [formalSalesLines, profitFilter.storeFilter, supplierSelectionKey, profitFilter.missingOnly]);
  const filteredSalesLines = useMemo(() => {
    const ledgerMatches = new Set(searchProfitRows(scopedSalesLines, profitFilter.query));
    const evidenceMatches = new Set((effectiveCostRows ?? []).filter(row => matchesCostQuery(row, profitFilter.query)).map(row => canonicalPlatformSku(row.platformSku)));
    return scopedSalesLines.filter(row => ledgerMatches.has(row) || evidenceMatches.has(row.canonicalPlatformSku));
  }, [scopedSalesLines, profitFilter.query, effectiveCostRows]);
  const conflictingLedgerSkus = useMemo(() => new Set([...ledgerIdentities].filter(([, identity]) => identity.platformSkcs.size > 1).map(([sku]) => sku)), [ledgerIdentities]);
  const scopeHasIdentityConflict = filteredSalesLines.some((row) => conflictingLedgerSkus.has(row.canonicalPlatformSku));
  const stores = useMemo(() => [...new Set(formalSalesLines.map((row) => row.store).filter(Boolean))].toSorted(), [formalSalesLines]);
  const suppliers = useMemo(() => [...new Set(formalSalesLines.filter((row) => profitFilter.storeFilter === "all" || row.store === profitFilter.storeFilter).map((row) => row.supplierNumber).filter(Boolean))].toSorted(), [formalSalesLines, profitFilter.storeFilter]);
  const changeScope = (patch) => {
    const next = { ...profitFilter, ...patch };
    const nextParams = buildProfitQuery({ ledgerId: snapshot?.ledger?.id ?? ledgerId, workspaceId: snapshot?.ledger?.workspaceId, ...next, view: searchParams.get("view") });
    nextParams.set("store", next.storeFilter || "all");
    nextParams.set("missing", next.missingOnly ? "1" : "0");
    setSearchParams(nextParams, { replace: true });
    saveProfitFilter(snapshot?.ledger?.id ?? ledgerId, next);
  };
  const expectedSkus = useMemo(() => {
    const unique = new Map();
    filteredSalesLines.forEach((row) => {
      const key = canonicalPlatformSku(row.platformSku);
      if (!unique.has(key)) unique.set(key, { platformSku: row.platformSku, platformSkc: row.platformSkc, store: row.store });
    });
    return [...unique.values()];
  }, [filteredSalesLines]);
  const erpQueryScope = useMemo(() => collectErpPlatformSkcs(filteredSalesLines), [filteredSalesLines]);
  const { platformSkcs, missingCount: missingPlatformSkcCount } = erpQueryScope;
  const recollectionInput = useMemo(() => {
    const parents = new Set(platformSkcs.map(canonicalPlatformSkc));
    return { ledger: snapshot?.ledger, platformSkcs, ledgerVersion,
      expectedSkus: expectedSkus.filter(item => String(item.platformSkc ?? '').trim() && parents.has(canonicalPlatformSkc(item.platformSkc))) };
  }, [snapshot?.ledger, platformSkcs, expectedSkus, ledgerVersion]);
  const recollectionScopeKey = useMemo(() => JSON.stringify([erpRequestScopeKey(recollectionInput), filterSearchKey]), [recollectionInput, filterSearchKey]);
  const recollectReady = !locked && !scopeHasIdentityConflict && !collection.loading && !collection.error && platformSkcs.length > 0 && recollectionInput.expectedSkus.length > 0;
  const displayPlatformSkcs = platformSkcs;
  const displaySkuSet = useMemo(() => new Set(filteredSalesLines.map(row => row.canonicalPlatformSku)), [filteredSalesLines]);
  const filteredMissing = useMemo(() => missingErpCostScope(filteredSalesLines), [filteredSalesLines]);
  const filteredCollectible = useMemo(() => collectionTask?.batches?.length
    ? missingErpCostScope(filteredSalesLines, {batches:collectionTask.batches, inboxes:workspaceInboxRecords}) : filteredMissing,
  [collectionTask, filteredSalesLines, filteredMissing, workspaceInboxRecords]);
  const procurementVersion = useMemo(() => erpLedgerVersion((snapshot?.batches ?? []).filter(isProcurement)), [snapshot?.batches]);
  const procurementCosts = useMemo(() => {
    if (!procurement?.sources?.length || procurement.version !== procurementVersion) return [];
    const request = requestRecords.find(record => record.id === collectionTask?.requestId);
    return procurementCostScopes(procurement.sources, formalSalesLines, {request, batches:collectionTask?.batches, inboxes:workspaceInboxRecords});
  },[procurement, procurementVersion, formalSalesLines, requestRecords, collectionTask, workspaceInboxRecords]);
  const procurementChoices = useMemo(() => new Map(procurementCosts.filter(source => !source.loading && source.scope.expectedSkus.length).map(source => {
    const input = {ledger:snapshot.ledger, ledgerVersion, ...source.scope};
    return [source.id, { input, key:JSON.stringify([snapshot.ledger.accountingMode, erpRequestScopeKey(input)]) }];
  })), [procurementCosts,snapshot?.ledger,ledgerVersion]);
  const procurementReady = !locked && !collection.loading && !collection.error;
  const remaining = useMemo(() => scopeCollection && collectionRequest
    ? missingErpCostScope(formalSalesLines, {request: collectionRequest, batches: scopeCollection.batches, inboxes: workspaceInboxRecords})
    : filteredCollectible, [scopeCollection, collectionRequest, formalSalesLines, filteredCollectible, workspaceInboxRecords]);
  const staged = scopeCollection?.batches?.some(batch => !batch.deliveryId && batch.status === 'collected' && batch.resultDeliveryId);
  const narrowOnContinue = Boolean(scopeCollection && needsNarrowerCostRequest(collectionRequest, scopeCollection.batches, remaining));
  const costScopeEmpty = !remaining.expectedSkus.length && !staged;
  const retryScope = useMemo(() => hasFinishedCostAttemptWithIssues(scopeCollection) && collectionRequest?.expectedSkus?.length
    ? retryErpCostScope(collectionRequest, scopeCollection.batches, remaining) : remaining,
  [collectionRequest, scopeCollection, remaining]);
  const retryScopeEmpty = !retryScope.expectedSkus.length && !staged;
  const retryAvailable = Boolean(!locked && !collection.loading && !collection.error && collectionRequest && !collectionScopeChanged
    && erpCollectionPresentation(progressTask).canRetry && (!finishedWithIssues || !costGuard.blocked) && !retryScopeEmpty);
  const canChooseScope = !recollectionAwaitingTask && (recollectReady || retryAvailable);
  recollectionScopeRef.current = recollectReady || retryAvailable ? recollectionScopeKey : null;
  const supplementKey = erpRequestScopeKey({ledger:snapshot?.ledger, ledgerVersion, ...remaining});
  const retryKey = retryScope === remaining ? supplementKey : erpRequestScopeKey({ledger:snapshot?.ledger, ledgerVersion, ...retryScope});
  const supplementRef = useRef(null);
  supplementRef.current = { cost: supplementKey, retry: retryKey, requestId: scopeCollection?.requestId };
  const registrationSkcs = collectionRequest?.platformSkcs ?? remaining.platformSkcs;
  const registrationExpected = collectionRequest?.expectedSkus ?? remaining.expectedSkus;
  const registrationScope = erpRequestScopeKey({ ledger: snapshot?.ledger, platformSkcs: registrationSkcs, expectedSkus: registrationExpected, ledgerVersion });
  currentRegistrationScopeRef.current = locked || (!activeCollection && scopeHasIdentityConflict) ? null : registrationScope;
  const registrationReady = !scopeHasIdentityConflict && registrationState.status === "registered" && registrationState.scope === registrationScope;
  useEffect(() => {
    if (locked || scopeHasIdentityConflict || !snapshot?.ledger || !platformSkcs.length) return;
    const timer = window.setInterval(() => setRegistrationRetry((value) => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [registrationScope, locked, scopeHasIdentityConflict]);
  useEffect(() => {
    if (recollectionBusyRef.current || recollectionIntent?.run?.request) return;
    if (collection.loading || collection.error) return;
    if (scopeCollection && (collectionScopeChanged || locked)) {
      void controlErpCollectionTask(scopeCollection.taskId, { workspaceId: scopeCollection.workspaceId, action: 'stop' })
        .then(() => { setCollectionError('台账已重新导入，旧任务已停止，请按当前范围重新采集。'); collection.refresh(); })
        .catch(error => setCollectionError(error.message));
      return;
    }
    if (scopeCollection) {
      previousRegistrationRef.current = null;
      if (!collectionRequest) {
        setRegistrationState({ status:'task_active', message:'原采集任务保留原有范围，正在核对任务记录。' });
        return;
      }
      setRegistrationState({ status: 'registered', scope: registrationScope, message: '原任务范围已固定；查看筛选不改变采集范围。' });
      if (!sourceText.trim() && !loadedInboxId) { setCostRequestId(scopeCollection.requestId); setCostRequest(collectionRequest); }
      return;
    }
    const previous = previousRegistrationRef.current;
    const noScope = !registrationSkcs.length;
    const conflict = !activeCollection && scopeHasIdentityConflict;
    let cancelled = false;
    const handleError = (error, label) => {
      if (cancelled) return;
      if (error.code === 'ERP_TASK_ACTIVE') {
        setRegistrationState({ status:'task_active', scope:registrationScope, message:'已有采集任务使用原范围，可以在任务记录里查看进度。' });
        collection.refresh();
      } else setRegistrationState({ status:'failed', scope:registrationScope, message:label+'：'+error.message });
    };
    if (previous?.request && previous.ledger.id === snapshot?.ledger?.id && (previous.scope !== registrationScope || locked || conflict || noScope)) {
      previousRegistrationRef.current = null;
      if (!collection.tasks.some(task => task.requestId === previous.request.id && holdsErpCostRequest(task))) {
        void cancelAutoErpRequest(previous.ledger, { request:previous.request, register:registerErpBridgeRequest,
          isCurrent:() => !recollectionBusyRef.current && currentRegistrationScopeRef.current !== previous.scope })
          .catch(error => handleError(error,'取消旧关联失败'));
      }
    }
    if (!snapshot?.ledger || locked || conflict || noScope) {
      if (!sourceText.trim() && !loadedInboxId) { setCostRequestId(null); setCostRequest(null); }
      setRegistrationState({ status: "idle", message: "" });
      return () => { cancelled = true; };
    }
    setRegistrationState({ status: "registering", scope: registrationScope, message: "正在准备当前范围的 ERP 回传关联" });
    const registerScope = () => {
      registrationStartedRef.current = true;
      void ensureAutoErpRequest({ ledger: snapshot.ledger, platformSkcs: registrationSkcs, expectedSkus: registrationExpected, ledgerVersion }, {
        latest: getLatestErpCostRequest, save: saveErpCostRequest, register: registerErpBridgeRequest, prepareHistory: readErpHistoryMappings,
        activeRequest: collectionRequest,
        isCurrent: () => !cancelled && !recollectionBusyRef.current && currentRegistrationScopeRef.current === registrationScope,
      }).then((request) => {
        if (!request || cancelled || currentRegistrationScopeRef.current !== registrationScope) return;
        previousRegistrationRef.current = { ledger: snapshot.ledger, scope: registrationScope, request };
        setRecollectionTarget(previous => previous ? request : null);
        if (!sourceText.trim() && !loadedInboxId) { setCostRequestId(request.id); setCostRequest(request); }
        setRegistrationState({ status: "registered", scope: registrationScope, message: "回传关联已登记，可在已选范围内分批查询" });
        void registerCostCatalogCompanion(request).catch(() => { /* Cost registration remains usable; explicit catalog supplement can retry. */ });
      }).catch(error => handleError(error,'登记失败'));
    };
    const timer = registrationStartedRef.current ? window.setTimeout(registerScope, 300) : null;
    if (timer === null) registerScope();
    return () => { cancelled = true; if (timer !== null) window.clearTimeout(timer); };
  }, [registrationScope, registrationRetry, locked, scopeHasIdentityConflict, collection.loading, collection.error, scopeCollection?.taskId, collectionRequest?.id, collectionScopeChanged, recollectionBusy, recollectionIntent?.run?.request?.id]);
  const openRecollection = () => {
    if (!canChooseScope || recollectionBusyRef.current || collectionBusy) return;
    setRecollectionError('');
    const scopes = {};
    if (retryAvailable) scopes.retry = { ...recollectionInput, ...retryScope };
    if (recollectReady) {
      if (filteredMissing.expectedSkus.length) scopes.missing = { ...recollectionInput, ...filteredCollectible };
      scopes.full = recollectionInput;
    }
    const choice = scopes.missing?.expectedSkus.length ? 'missing' : scopes.retry ? 'retry' : scopes.missing ? 'missing' : 'full';
    setRecollectionIntent({ scopes, choice, input: scopes[choice], filterLabel: describeProfitFilter(profitFilter),
      scopeKey: recollectionScopeKey, missingKey: filteredMissingKey, retryKey, taskId: collectionTask?.taskId,
      previousRequestId: collectionTask?.requestId ?? effectiveRequestId, task: collectionTask });
  };
  const filteredMissingKey = useMemo(() => erpRequestScopeKey({ ledger: snapshot?.ledger, ledgerVersion, ...filteredCollectible }), [snapshot?.ledger, ledgerVersion, filteredCollectible]);
  const currentChoices = useRef(null);
  currentChoices.current = { taskId: collectionTask?.taskId, requestId: collectionTask?.requestId, retryKey: retryAvailable ? retryKey : null, missingKey: filteredMissingKey, recollectReady, procurementChoices, procurementReady };
  function openProcurementCosts(source) {
    const choice = procurementChoices.get(source.id);
    if (!choice || !procurementReady || recollectionBusyRef.current || collectionBusy) return;
    setRecollectionError('');
    setRecollectionIntent({ procurementId:source.id, scopes:{missing:choice.input}, choice:'missing', input:choice.input,
      filterLabel:source.store+' · '+source.fileName, scopeKey:choice.key, taskId:collectionTask?.taskId,
      previousRequestId:collectionTask?.requestId ?? effectiveRequestId, task:collectionTask });
  }
  const isRecollectionCurrent = intent => {
    const current = currentChoices.current;
    if (!recollectionAliveRef.current) return false;
    if (intent.procurementId) return current.procurementReady && current.procurementChoices.get(intent.procurementId)?.key === intent.scopeKey
      && (intent.run?.stopped || intent.run?.request || intent.taskId === current.taskId);
    if (recollectionScopeRef.current !== intent.scopeKey) return false;
    if (intent.choice === 'retry') return intent.taskId === current.taskId && intent.previousRequestId === current.requestId && intent.retryKey === current.retryKey;
    if (!current.recollectReady || intent.choice === 'missing' && intent.missingKey !== current.missingKey) return false;
    return intent.run?.stopped || intent.run?.request || intent.taskId === current.taskId;
  };
  const confirmRecollection = async () => {
    if (!recollectionIntent || recollectionBusyRef.current || collectionBusy || !isRecollectionCurrent(recollectionIntent)) return;
    const intent = recollectionIntent;
    recollectionBusyRef.current = true; setRecollectionBusy(true); setRecollectionError('');
    try {
      if (intent.choice === 'retry') {
        const result = await controlCollection('retry_failed');
        if (!result?.ok) throw new Error(result?.error || '重试尚未启动。');
      } else {
        intent.run ??= prepareCostRecollection(intent.input, { scopeKey: intent.scopeKey, task: intent.task, requestId: intent.previousRequestId });
        await runCostRecollection(intent.run, {
          isCurrent: () => isRecollectionCurrent(intent),
          stopTask: task => controlErpCollectionTask(task.taskId, { workspaceId: task.workspaceId, requestId: task.requestId, scopeHash: task.scopeHash, filters: task.filters, action: 'stop' }),
          latest: getLatestErpCostRequest, save: saveErpCostRequest, register: registerErpBridgeRequest, prepareHistory: readErpHistoryMappings,
          start: input => window.shopeersDesktopRuntime.startErpCollection(input),
          onPrepared: request => {
            setRecollectionTarget(request); setCostRequestId(request.id); setCostRequest(request);
            const scope = erpRequestScopeKey(intent.input);
            previousRegistrationRef.current = null;
            setRegistrationState({ status: 'registered', scope, message: '已准备新的采购总价采集请求。' });
            void registerCostCatalogCompanion(request).catch(() => {});
          },
        });
      }
      if (recollectionAliveRef.current) { setRecollectionIntent(null); setCollectionError(''); }
      collection.refresh();
    } catch (error) { if (recollectionAliveRef.current) setRecollectionError(error.message); }
    finally { recollectionBusyRef.current = false; if (recollectionAliveRef.current) setRecollectionBusy(false); }
  };
  const retryCollectionRegistration = async result => {
    if (!['ERP_SESSION_CHANGED', 'ERP_REQUEST_INVALID', 'ERP_TASK_STOPPED'].includes(result?.code)) {
      setRegistrationRetry(value => value + 1);
      return null;
    }
    const scope = registrationScope;
    const request = await ensureAutoErpRequest({ ledger: snapshot.ledger, platformSkcs: registrationSkcs, expectedSkus: registrationExpected, ledgerVersion }, {
      latest: getLatestErpCostRequest, save: saveErpCostRequest, register: registerErpBridgeRequest, prepareHistory: readErpHistoryMappings,
      rejectedRequestId: result.requestId,
      isCurrent: () => currentRegistrationScopeRef.current === scope,
    });
    if (!request || currentRegistrationScopeRef.current !== scope) return null;
    setCostRequestId(request.id); setCostRequest(request);
    setRecollectionTarget(previous => previous ? request : null);
    setRegistrationState({ status: 'registered', scope, message: '已重新准备当前范围，可继续采集。' });
    void registerCostCatalogCompanion(request).catch(() => {});
    collection.refresh();
    return request;
  };
  const controlCollection = async action => {
    if (!collectionTask || collectionBusy) return;
    setCollectionBusy(true); setCollectionError('');
    try {
      const continuing = ['resume', 'retry_failed', 'catalog'].includes(action);
      const retry = action === 'retry_failed';
      if (continuing && action !== 'catalog' && (retry ? retryScopeEmpty : costScopeEmpty)) throw new Error('当前范围没有需要重新读取的 SKU。');
      if (continuing && (locked || collectionTask.ledgerVersion !== ledgerVersion || collectionTask.ledgerPeriod !== snapshot?.ledger?.period)) throw new Error('导入范围已变化，请从当前账本重新准备采集。');
      if (continuing && !requestRecords.some(request => request.id === collectionTask.requestId)) throw new Error('本工作区缺少原任务请求，请停止此任务后从当前账本重新开始。');
      const narrow = retry && scopeCollection ? needsNarrowerCostRequest(collectionRequest, scopeCollection.batches, retryScope) : narrowOnContinue;
      if (continuing && action !== 'catalog' && narrow) return await startSupplement(retry ? 'retry' : 'cost');
      await controlErpCollectionTask(collectionTask.taskId, { workspaceId: collectionTask.workspaceId,
        action: continuing ? 'request_resume' : action, requestId: collectionTask.requestId, scopeHash: collectionTask.scopeHash, filters: collectionTask.filters,
        ...(continuing ? { mode: action === 'catalog' ? 'catalog' : 'cost', catalogMode: 'on_demand', retryFailed: action === 'retry_failed' } : {}) });
      if (continuing && window.shopeersDesktopRuntime?.startErpCollection) {
        const result = await window.shopeersDesktopRuntime.startErpCollection({ workspaceId: collectionTask.workspaceId, ledgerId: snapshot.ledger.id, requestId: collectionTask.requestId, mode: action === 'catalog' ? 'catalog' : 'cost', retryFailed: action === 'retry_failed' });
        if (!result?.ok) throw new Error(result?.error || '后台采集尚未启动。');
      }
      collection.refresh();
      return { ok: true };
    } catch (error) { setCollectionError(error.message); return { ok: false, error: error.message }; }
    finally { setCollectionBusy(false); }
  };
  async function startSupplement(kind = 'cost') {
    if (!collectionRequest || collectionScopeChanged) throw new Error('采集范围已变化，请重新查看。');
    if (staged) {
      const result = await window.shopeersDesktopRuntime.startErpCollection({workspaceId:collectionTask.workspaceId,
        ledgerId:collectionTask.ledgerId, requestId:collectionTask.requestId, mode:'cost', deliveryOnly:true});
      if (!result?.ok) throw new Error(result?.error || '暂存数据尚未送达。');
      setDrainingTask(collectionTask.taskId); collection.refresh();
      return result;
    }
    const scope = kind === 'retry' ? retryScope : remaining;
    if (!scope.expectedSkus.length) throw new Error('当前范围没有需要重新读取的 SKU。');
    const key = supplementRef.current[kind];
    let intent = retrySupplement.current;
    if (!intent || intent.scopeKey !== key || intent.previousRequestId !== collectionRequest.id) {
      intent = prepareCostRecollection({ledger:snapshot.ledger, ledgerVersion, ...scope}, {scopeKey:key, task:collectionTask});
      retrySupplement.current = intent;
    }
    recollectionBusyRef.current = true;
    try {
      const result = await runCostRecollection(intent, {
        isCurrent: () => recollectionAliveRef.current && supplementRef.current.requestId === intent.previousRequestId && supplementRef.current[kind] === key,
        stopTask: task => controlErpCollectionTask(task.taskId, { workspaceId: task.workspaceId, requestId: task.requestId, scopeHash:task.scopeHash, filters:task.filters, action:'stop' }),
        latest:getLatestErpCostRequest, save:saveErpCostRequest, register:registerErpBridgeRequest, prepareHistory:readErpHistoryMappings,
        start: input => window.shopeersDesktopRuntime.startErpCollection(input),
      });
      setRecollectionTarget(intent.request); setCostRequestId(intent.request.id); setCostRequest(intent.request);
      collection.refresh();
      return result;
    } finally { recollectionBusyRef.current = false; }
  }
  // Finish the user's supplement after a staged return has been delivered
  // and evaluated. A paused delivery with an error remains retryable.
  useEffect(() => {
    if (!drainingTask) return;
    if (collectionTask?.taskId !== drainingTask || ['stopped','invalidated'].includes(collectionTask.status)) { setDrainingTask(null); return; }
    if (staged || collectionTask.status !== 'paused' || collectionBusy || collectionTask.batches.some(batch => batch.deliveryId && !batch.adoptionReportedAt
      && !workspaceInboxRecords.some(inbox => inbox.deliveryId === batch.deliveryId && inbox.adoption && !inbox.adoptionPending))) return;
    setDrainingTask(null);
    if (!costScopeEmpty) void controlCollection('retry_failed');
  }, [drainingTask, collectionTask, staged, collectionBusy, costScopeEmpty, workspaceInboxRecords]);
  const inboxQueue = useMemo(() => buildErpInboxQueue({
    inboxes: inboxRecords,
    requests: requestRecords,
    ledger: snapshot?.ledger,
    currentPlatformSkcs: platformSkcs,
  }), [inboxRecords, platformSkcs, requestRecords, snapshot?.ledger]);

  useEffect(() => {
    const pendingIds = new Set(inboxRecords.filter((record) => record.status === "pending").map((record) => record.id));
    setSelectedPendingInboxIds((current) => {
      const next = new Set([...current].filter((id) => pendingIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [inboxRecords]);

  const loadInboxRecord = useCallback(async (queueItem, { automatic = false, discardDraft = false, returnToInbox = inboxQueueOpen } = {}) => {
    let inbox = queueItem?.inbox;
    const request = queueItem?.request;
    if (!inbox?.id || !inbox.envelope || !snapshot?.ledger || !request) return;
    if (sourceText.trim() && loadedInboxId !== inbox.id && !discardDraft) { setInboxQueueOpen(false); setIncomingCandidate({ ...queueItem, returnToInbox }); return; }
    if (!queueItem.scopeMatched || locked) {
      notify(`该批次暂不能载入：${ERP_INBOX_MATCH_REASONS[queueItem.reason] ?? queueItem.reason}`, "error");
      return;
    }
    if (inboxLoadRef.current) return;
    const loadToken = { inboxId: inbox.id, ledgerId: inbox.ledgerId };
    inboxLoadRef.current = loadToken;
    const previousLoaded = inboxRecords.find((record) => record.status === "loaded" && record.id !== inbox.id && record.ledgerId === snapshot.ledger.id);
    const sourceLabel = `${automatic ? "自动收件" : "待处理批次"} · ${inbox.batchId}`;
    try {
      if (inbox.displayOnly) {
        const original = await getErpCostInbox(inbox.id);
        if (!original || original.workspaceId !== snapshot.ledger.workspaceId || original.ledgerId !== loadToken.ledgerId) throw new Error('原始回传已不存在或不属于当前账本。');
        if (ledgerIdentityRef.current !== loadToken.ledgerId) return;
        inbox = original;
      }
      const envelopeText = JSON.stringify(inbox.envelope, null, 2);
      const result = await switchLoadedErpInboxDraft({
        candidate: inbox,
        previous: previousLoaded,
        markStatus: markErpCostInboxStatus,
        switchStatus: switchLoadedErpCostInbox,
        parseCandidate: () => parseErpCostInput(envelopeText, {
          expectedWorkspaceId: snapshot.ledger.workspaceId,
          expectedLedgerId: snapshot.ledger.id,
          expectedRequestId: request.id ?? request.requestId,
          expectedPlatformSkcs: request.platformSkcs,
          requestPayload: request,
          expectedSkus: request.expectedSkus ?? expectedSkus,
          sourceName: sourceLabel,
        }),
      });
      if (ledgerIdentityRef.current !== inbox.ledgerId) { await markErpCostInboxStatus(inbox.id, "pending", { unloadedAt: new Date().toISOString() }); return; }
      setSourceText(envelopeText);
      setSourceName(sourceLabel);
      setParsedRows(result.rows);
      setBatchEnvelope(result.envelope);
      setResolutions(inbox.costResolutions ?? []);
      setParseError("");
      setLoadedInboxId(inbox.id);
      setCostRequestId(request.id ?? request.requestId);
      setCostRequest(request);
      setInboxQueueOpen(false);
      setResultHighlighted(true);
      window.setTimeout(() => setResultHighlighted(false), 2400);
      notify(`${automatic ? "已自动接收" : "已载入"} ERP 成本批次 ${inbox.batchId}，共 ${result.rows.length} 行成本证据。`, "success");
    } catch (error) {
      if (ledgerIdentityRef.current !== loadToken.ledgerId) return;
      if (error.code === "ERP_INBOX_STATE_CHANGED") {
        const current = await getErpCostInbox(inbox.id).catch(() => null);
        // Adoption may finish after an old queue snapshot starts loading. The
        // live query already displays the authoritative costs; never restore a
        // parsed draft or demote the processed receipt.
        if (current?.workspaceId === snapshot.ledger.workspaceId && current?.ledgerId === loadToken.ledgerId && current.status === "applied") return;
      }
      setParseError(error.message);
      notify(`ERP 批次核对失败，已继续保留待处理：${error.message}`, "error");
    } finally {
      if (inboxLoadRef.current === loadToken) inboxLoadRef.current = null;
    }
  }, [expectedSkus, inboxRecords, locked, notify, snapshot?.ledger, sourceText, loadedInboxId, inboxQueueOpen]);

  useEffect(() => {
    if (!locked) return;
    for (const record of inboxRecords.filter((item) => item.status === "loaded" && item.ledgerId === snapshot?.ledger?.id)) {
      void markErpCostInboxStatus(record.id, "pending", { unloadedAt: new Date().toISOString(), unloadReason: "ledger_closed" });
    }
    setLoadedInboxId(null);
  }, [inboxRecords, locked, snapshot?.ledger?.id]);

  useEffect(() => {
    if (draftReadyLedger !== snapshot?.ledger?.id || loadedInboxId || sourceText.trim()) return;
    const recoverable = inboxQueue.items.find((item) => item.inbox?.status === "loaded" && !unloadedInboxIdsRef.current.has(item.inbox.id) && item.scopeMatched && item.filterScopeMatched !== false);
    const candidate = recoverable ?? inboxQueue.autoLoad;
    if (candidate && !unloadedInboxIdsRef.current.has(candidate.inbox.id)) void loadInboxRecord(candidate, { automatic: true });
  }, [draftReadyLedger, snapshot?.ledger?.id, inboxQueue.autoLoad, inboxQueue.items, loadInboxRecord, loadedInboxId, sourceText]);

  const releaseLoadedInbox = useCallback(() => {
    if (loadedInboxId) unloadedInboxIdsRef.current.add(loadedInboxId);
    if (loadedInboxId) void markErpCostInboxStatus(loadedInboxId, "pending", { unloadedAt: new Date().toISOString(), autoLoadSuppressed: true });
    setLoadedInboxId(null);
  }, [loadedInboxId]);

  const clearCurrentCostDraft = useCallback(() => {
    const currentLedgerId = snapshot?.ledger?.id;
    if (currentLedgerId) clearCostDraft(currentLedgerId);
    setSourceText("");
    setSourceName("clipboard.tsv");
    setParsedRows(null);
    setBatchEnvelope(null);
    setResolutions([]);
    setParseError("");
    setLoadedInboxId(null);
    setCostRequestId(null);
    setCostRequest(null);
  }, [snapshot?.ledger?.id]);

  const openDeleteBatches = useCallback((ids) => {
    setInboxQueueOpen(false);
    setDeleteBatchIds(ids);
  }, []);

  const cancelDeleteBatches = useCallback(() => {
    setDeleteBatchIds([]);
    setInboxQueueOpen(true);
  }, []);

  const openVoidBatch = useCallback((inbox) => {
    setInboxQueueOpen(false);
    setVoidDraft({ inbox, reason: "" });
  }, []);

  const cancelVoidBatch = useCallback(() => {
    setVoidDraft(null);
    setInboxQueueOpen(true);
  }, []);

  const confirmDeleteBatches = useCallback(async () => {
    if (deleteBatchIds.length === 0) return;
    setDeletingBatches(true);
    try {
      const result = await rejectErpInboxBatchesForCostMatching({
        ids: deleteBatchIds,
        loadedInboxId,
        rejectBatches: rejectErpCostInboxBatches,
        clearLoadedDraft: clearCurrentCostDraft,
      });
      setSelectedPendingInboxIds((current) => {
        const next = new Set(current);
        deleteBatchIds.forEach((id) => next.delete(id));
        return next;
      });
      setDeleteBatchIds([]);
      setInboxQueueOpen(true);
      notify(`已删除 ${result.rejectedCount} 个 ERP 收件批次；原始回传与审计仍保留。`, "success");
    } catch (error) {
      notify(`删除 ERP 批次失败：${error.message}`, "error");
    } finally {
      setDeletingBatches(false);
    }
  }, [clearCurrentCostDraft, deleteBatchIds, loadedInboxId, notify]);

  const confirmVoidBatch = useCallback(async () => {
    if (!voidDraft?.inbox?.id) return;
    setVoidingBatch(true);
    try {
      const result = await voidPublishedErpCostBatch({
        inboxId: voidDraft.inbox.id,
        reason: voidDraft.reason,
      });
      setVoidDraft(null);
      setInboxQueueOpen(true);
      notify(`已撤回本次采用的 ERP 成本 ${result.batchId}；受影响 SKU 需要重新确认成本，历史报告保留。`, "success");
    } catch (error) {
      notify(`撤回采用失败：${error.message}`, "error");
    } finally {
      setVoidingBatch(false);
    }
  }, [notify, voidDraft]);

  const [persistedReconciliation, setPersistedReconciliation] = useState(null);
  const projected = compact && snapshot?.profitPage;
  const renderedCostScope = useRef(null);
  const [reconciliationRetry, setReconciliationRetry] = useState(0);
  useEffect(() => {
    if (projected || !snapshot?.ledger || parsedRows !== null || sourceText.trim() || effectiveCostRows === null) return;
    let active = true;
    const controller = new AbortController();
    runDerivedComputation('cost-reconciliation', { workspaceId: snapshot.ledger.workspaceId, period: snapshot.ledger.period,
      expectedSkus, costRows: effectiveCostRows, batchId: 'preview', resolutions }, { signal: controller.signal }).then(value => {
      if (active) setPersistedReconciliation({ snapshot, expectedSkus, effectiveCostRows, resolutions, value });
    }).catch(error => {
      if (active) setPersistedReconciliation({ snapshot, expectedSkus, effectiveCostRows, resolutions, error: error.message });
    });
    return () => { active = false; controller.abort(); };
  }, [projected, snapshot, expectedSkus, effectiveCostRows, resolutions, parsedRows, sourceText, reconciliationRetry]);
  const usePersistedReconciliation = !projected && parsedRows === null && !sourceText.trim() && effectiveCostRows !== null;
  const persistedReconciliationReady = persistedReconciliation?.snapshot === snapshot
    && persistedReconciliation?.expectedSkus === expectedSkus && persistedReconciliation?.effectiveCostRows === effectiveCostRows
    && persistedReconciliation?.resolutions === resolutions;
  const reconciliation = useMemo(() => {
    if (!snapshot?.ledger || effectiveCostRows === null || (projected && parsedRows === null)) return null;
    if (usePersistedReconciliation) return persistedReconciliationReady
      ? persistedReconciliation.value ?? null
      : persistedReconciliation?.snapshot?.ledger?.id === snapshot.ledger.id
        && persistedReconciliation?.snapshot?.ledger?.workspaceId === snapshot.ledger.workspaceId ? persistedReconciliation.value ?? null : null;
    return reconcileErpCostRows({
      workspaceId: snapshot.ledger.workspaceId,
      period: snapshot.ledger.period,
      expectedSkus,
      costRows: projected ? parsedRows : effectiveCostRows,
      batchId: "preview",
      resolutions,
    });
  }, [projected, parsedRows, effectiveCostRows, expectedSkus, resolutions, snapshot, usePersistedReconciliation, persistedReconciliationReady, persistedReconciliation]);
  const publicationReconciliation = useMemo(() => parsedRows == null || !snapshot?.ledger ? null : reconcileErpCostRows({ workspaceId: snapshot.ledger.workspaceId, period: snapshot.ledger.period, expectedSkus: requestForImport?.expectedSkus ?? expectedSkus, costRows: parsedRows, batchId: "preview", resolutions }), [parsedRows, expectedSkus, requestForImport, resolutions, snapshot?.ledger]);
  const adoption = useMemo(() => erpAdoptionReadiness({ ledger: snapshot?.ledger, salesRows: snapshot?.rows, approvals: snapshot?.approvals, reconciliation: publicationReconciliation }), [snapshot, publicationReconciliation]);
  const hasNewBatch = Boolean(parsedRows && batchEnvelope?.formatVersion === ERP_COST_BATCH_VERSION && batchEnvelope.evidenceStatus === "complete");
  const isAutomaticInbox = Boolean(currentInbox && currentInbox.receivedVia !== 'manual-v2-import');
  const canRetryAutomatic = ['pending', 'loaded'].includes(currentInbox?.status) && (Boolean(currentInbox?.adoptionFailure) || Boolean(currentInbox?.adoption?.version) && resolutions.length > 0) && !locked;
  const hasFilteredRows = filteredSalesLines.length > 0;
  const allCostsReady = formalSalesLines.length > 0 && formalSalesLines.every(row => row.finalizable);
  const unresolvedSkus = useMemo(() => new Set(formalSalesLines.filter(row => !row.finalizable).map(row => row.canonicalPlatformSku)), [formalSalesLines]);
  const exceptionGroups = useMemo(() => hasNewBatch && !isAutomaticInbox ? rawExceptionGroups
    : rawExceptionGroups.map(group => ({ ...group, items: group.items.filter(item => unresolvedSkus.has(item.canonicalPlatformSku ?? canonicalPlatformSku(item.platformSku))) })).filter(group => group.items.length),
  [hasNewBatch, isAutomaticInbox, rawExceptionGroups, unresolvedSkus]);
  const effectiveCostsReady = allCostsReady && (!hasNewBatch || isAutomaticInbox);
  const clearFilters = (query = "") => {
    const next = new URLSearchParams(searchParams);
    for (const key of ["q", "supplier", "supplier_scope"]) next.delete(key);
    next.set("store", "all"); next.set("missing", "0");
    if (typeof query === "string" && query) next.set("q", query);
    setSearchParams(next, { replace: true });
  };
  const auxiliaryGroups = useMemo(() => groupAuxiliaryCostRows(reconciliation?.auxiliaryCostRows), [reconciliation?.auxiliaryCostRows]);

  const parseSource = () => {
    try {
      if (sourceText.trim().startsWith('{')) {
        const legacyHistory = JSON.parse(sourceText);
        if (legacyHistory.format === 'shopeers-erp-warehouse-history') {
          setWarehouseHistoryFile(new File([sourceText], sourceName || 'warehouse-history.json', { type: 'application/json' }));
          setWarehouseHistoryOpen(true); setManualInputOpen(false); setParseError('');
          return;
        }
      }
      const result = parseErpCostInput(sourceText, {
        expectedWorkspaceId: snapshot?.ledger?.workspaceId,
        expectedLedgerId: snapshot?.ledger?.id,
        expectedRequestId: effectiveRequestId,
        expectedPlatformSkcs: requestForImport?.platformSkcs ?? platformSkcs,
        requestPayload: requestForImport,
        expectedSkus: requestForImport?.expectedSkus ?? expectedSkus,
        sourceName,
      });
      setParsedRows(result.rows);
      setBatchEnvelope(result.envelope);
      setResolutions([]);
      setParseError("");
      notify(result.kind === "batch"
        ? `ERP v8.0 批次包校验通过，共 ${result.rows.length} 行成本证据。`
        : result.kind === "legacy_batch"
          ? `已按 ERP v8.0 原始输出包装成本批次，共 ${result.rows.length} 行成本证据。`
          : `已解析 ${result.rows.length} 行 ERP 成本，正在按平台 SKU 核对。`, "success");
      setManualInputOpen(false);
    } catch (error) {
      setParsedRows(null);
      setBatchEnvelope(null);
      setResolutions([]);
      setParseError(error.message);
    }
  };

  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      setSourceText(text);
      setSourceName("clipboard.tsv");
      setParsedRows(null);
      setBatchEnvelope(null);
      releaseLoadedInbox();
      setResolutions([]);
      setParseError("");
      notify("已读取剪贴板内容，请点击“解析并核对”。");
    } catch (error) {
      notify(`无法读取剪贴板：${error.message}`, "error");
    }
  };

  const loadFile = async (file) => {
    if (!file) return;
    try {
      const text = await readCostFileText(file);
      setSourceText(text);
      setSourceName(file.name);
      setParsedRows(null);
      setBatchEnvelope(null);
      releaseLoadedInbox();
      setResolutions([]);
      setParseError("");
      notify(`已读取 ${file.name}，请解析并核对。`);
    } catch (error) {
      notify(`成本文件读取失败：${error.message}`, "error");
    }
  };


  const publish = async () => {
    if (!snapshot?.ledger || publishing) return;
    if (isAutomaticInbox) {
      if (!canRetryAutomatic) return;
      setPublishing(true);
      try {
        const result = await processErpCostInboxAdoption({ inboxId: currentInbox.id, resolutions });
        notify(`已重新处理 ERP 异常：自动采用 ${result.adoption?.summary?.adoptedCount - result.adoption?.summary?.manualEffectiveCount || 0} 项，剩余 ${result.adoption?.summary?.remainingCount ?? 0} 项。`, "success");
        if (result.status === "applied") { clearCostDraft(snapshot.ledger.id); if (onPublished) onPublished(result); }
      } catch (error) { notify(`重试 ERP 异常失败：${error.message}`, "error"); }
      finally { setPublishing(false); }
      return;
    }
    if (!hasNewBatch || !publicationReconciliation) return;
    if (!adoption.canAdopt) {
      notify("仍有未解决的采购异常；人工更正须覆盖该 SKU 在本月的全部店铺。", "error");
      return;
    }
    if (!effectiveRequestId && !batchEnvelope?.requestId) {
      notify("采用前需要已登记的成本查询关联，请重试登记或查看回传批次。", "error");
      return;
    }
    setPublishing(true);
    try {
      const inputHash = await sha256Text(sourceText);
      if (ledgerIdentityRef.current !== snapshot.ledger.id) return;
      const result = await savePublishedErpCostBatch({
        ledgerId: snapshot.ledger.id,
        workspaceId: snapshot.ledger.workspaceId,
        inboxId: loadedInbox?.id && loadedInbox.batchId === batchEnvelope?.batchId ? loadedInbox.id : null,
        requestId: batchEnvelope?.requestId ?? effectiveRequestId,
        reconciliation: publicationReconciliation,
        sourceName,
        inputHash,
        sourceEnvelope: batchEnvelope,
      });
      notify(`本次 ERP 已采用 ${result.matchedCount} 个 SKU；${result.manuallyCoveredCount ?? 0} 个 SKU 继续使用人工成本。`);
      clearCostDraft(snapshot.ledger.id);
      if (ledgerIdentityRef.current === snapshot.ledger.id) {
        if (onPublished) onPublished(result);
        else navigate(profitHref);
      }
    } catch (error) {
      notify(`采用 ERP 成本失败：${error.message}`, "error");
    } finally {
      setPublishing(false);
    }
  };

  const reviewMatchBySku = useMemo(() => new Map((reconciliation?.matches ?? []).map(row => [row.canonicalPlatformSku, row])), [reconciliation]);
  const allReviewRows = useMemo(() => formalSalesLines.map(row => {
    const { decision } = row;
    const match = reviewMatchBySku.get(row.canonicalPlatformSku);
    return { ...row, match, unitCost: decision.unitCost ?? match?.unitCost };
  }), [formalSalesLines, reviewMatchBySku]);
  const inboxReview = useMemo(() => buildErpInboxReview({ inboxes: workspaceInboxRecords, requests: requestRecords, ledger: snapshot?.ledger, reviewRows: formalSalesLines, includeEvidence: false, includeRowReasons: compact }), [workspaceInboxRecords, requestRecords, snapshot?.ledger, formalSalesLines, compact]);
  useEffect(() => {
    if (!onReviewReasons || !snapshot?.ledger) return;
    const byStoreSku = new Map(inboxReview.exceptions.map(entry => [storeSkuKey(entry.store, entry.platformSku), entry]));
    onReviewReasons({ ledgerId: snapshot.ledger.id, workspaceId: snapshot.ledger.workspaceId, byStoreSku });
  }, [onReviewReasons, inboxReview, snapshot?.ledger]);
  const viewedEvidenceBatch = inboxReview.batches.find(batch => batch.id === currentInbox?.id);
  const filteredReviewRowIds = useMemo(() => new Set(filteredSalesLines.map(row => row.id)), [filteredSalesLines]);
  const reviewRows = useMemo(() => allReviewRows.filter(row => filteredReviewRowIds.has(row.id)), [allReviewRows, filteredReviewRowIds]);
  const missingReviewRows = useMemo(() => reviewRows.filter(row => !row.decision.eligibleForExactProfit), [reviewRows]);
  const missingStoreSkus = useMemo(() => countProfitIdentities(missingReviewRows).storeSkuCount, [missingReviewRows]);
  const correctableMissingRows = useMemo(() => missingReviewRows.filter(row => row.decision.identityIssue?.code !== 'ledger_sku_skc_conflict'), [missingReviewRows]);
  const reviewRowsRef = useRef(allReviewRows);
  reviewRowsRef.current = allReviewRows;
  const reviewRowsBySku = useMemo(() => {
    const result = new Map();
    for (const row of reviewRows) { const group = result.get(row.canonicalPlatformSku) ?? []; group.push(row); result.set(row.canonicalPlatformSku, group); }
    return result;
  }, [reviewRows]);
  const pendingReviewEntries = useMemo(() => inboxReview.exceptions.filter(entry => filteredReviewRowIds.has(entry.reviewRowId)), [inboxReview, filteredReviewRowIds]);
  const openReviewItem = (entry, mode = 'details', returnToBatches = false) => {
    if (!allReviewRows.some(row => row.id === entry.reviewRowId)) return;
    setInboxQueueOpen(false);
    setManualTarget({ id: entry.reviewRowId, mode: mode === 'details' && !entry.currentMissing ? 'details' : 'edit', inboxId: entry.inboxId, returnToBatches });
  };
  const priceAnomalyRowIds = new Set(inboxReview.exceptions.filter(entry => entry.state === 'anomaly_pending').map(entry => entry.reviewRowId));
  const noCostRows = missingReviewRows.filter(row => !priceAnomalyRowIds.has(row.id));
  const closeCostDetails = () => { if (manualTarget?.returnToBatches) setInboxQueueOpen(true); setManualTarget(null); onReviewClose?.(); };
  useEffect(() => {
    if (!reviewTarget || reviewTarget.ledgerId !== snapshot?.ledger?.id || reviewTarget.workspaceId !== snapshot?.ledger?.workspaceId) return;
    const row = allReviewRows.find(item => canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(reviewTarget.platformSku) && item.store === reviewTarget.store);
    if (row) setManualTarget(previous => previous?.id === row.id && previous.mode === reviewTarget.mode ? previous : { id: row.id, mode: reviewTarget.mode });
  }, [reviewTarget, allReviewRows, snapshot?.ledger]);
  const baseTargetRow = manualTarget ? allReviewRows.find(row => row.id === manualTarget.id) ?? null : null;
  const selectedCost = (projected || baseTargetRow?.erpCost?.accountingMode === 'historical_lowest') && !manualTarget?.inboxId ? baseTargetRow?.erpCost : null;
  const selectedLedger = snapshot?.ledger;
  const [evidenceRetry, setEvidenceRetry] = useState(0);
  const selectedEvidence = useLiveQuery(async () => {
    if (!selectedCost) return null;
    try {
      const row = await getProfitPageCostEvidence({ workspaceId: selectedLedger.workspaceId, ledgerId: selectedLedger.id,
        mode: selectedLedger.accountingMode, platformSku: selectedCost.platformSku, id: selectedCost.id, batchId: selectedCost.batchId, selection: selectedCost });
      return { selectedCost, row, error: row ? null : '该成本来源已更新，请重新打开当前商品详情。' };
    } catch (error) { return { selectedCost, error: error.message || '采购证据读取失败。' }; }
  }, [selectedCost, selectedLedger?.workspaceId, selectedLedger?.id, selectedLedger?.accountingMode, snapshot?.dataVersion, evidenceRetry], null);
  const targetReviewSummary = manualTarget?.inboxId ? inboxReview.batches.find(batch => batch.id === manualTarget.inboxId)?.entries.find(entry => entry.reviewRowId === manualTarget.id)
    : selectedCost && baseTargetRow.decision.eligibleForExactProfit ? null : inboxReview.exceptions.find(entry => entry.reviewRowId === manualTarget?.id);
  const targetEvidenceRead = useErpInboxEvidence(targetReviewSummary ? workspaceInboxRecords.find(record => record.id === targetReviewSummary.inboxId) : null);
  const targetReviewEntry = useMemo(() => {
    if (!targetReviewSummary) return null;
    const inbox = targetEvidenceRead.inbox;
    if (!inbox) return { ...targetReviewSummary, match: null, reasonText: targetEvidenceRead.error || (targetEvidenceRead.loading ? '正在读取采购证据…' : targetReviewSummary.reasonText) };
    const request = requestRecords.find(record => record.id === inbox.requestId);
    const evidence = readErpInboxReviewEvidence({ inbox, request, ledger: snapshot?.ledger, platformSku: targetReviewSummary.platformSku, reviewRow: baseTargetRow });
    return { ...targetReviewSummary, match: evidence.match, reasonText: evidence.error || evidence.reasonText || targetReviewSummary.reasonText };
  }, [targetReviewSummary, baseTargetRow, targetEvidenceRead.inbox, targetEvidenceRead.error, targetEvidenceRead.loading, requestRecords, snapshot?.ledger?.id, snapshot?.ledger?.workspaceId, snapshot?.ledger?.period]);
  const targetRow = baseTargetRow ? { ...baseTargetRow, match: targetReviewEntry?.match ?? baseTargetRow.match } : null;
  const viewFirst = manualTarget?.mode === 'details';
  const targetIdentityConflict = targetRow?.decision.identityIssue?.code === 'ledger_sku_skc_conflict';
  const targetAdoptionItem = targetRow ? adoptionItemsBySku.get(targetRow.canonicalPlatformSku) : null;
  const targetCostExplanation = targetRow?.decision.identityIssue
    ? describeLedgerCostIdentityIssue(targetRow.decision.identityIssue)
    : targetRow?.manualOverride
    ? `更正说明：${targetRow.manualOverride.reason}。原 ERP 证据保留，更正不会将异常记录变为合格采购。`
    : targetRow?.decision.eligibleForExactProfit
      ? 'ERP 正式成本已生效，可直接核算。'
      : reviewAdoptionFailure && (!manualTarget?.inboxId || manualTarget.inboxId === reviewAdoptionInbox?.id)
        ? `ERP 自动采用未完成：${reviewAdoptionFailure.message}。回传证据已保存，系统将继续重试。`
      : targetReviewEntry?.currentMissing
        ? `${targetReviewEntry.reasonText}；ERP 候选成本尚未计入正式利润。`
      : targetAdoptionItem
        ? `${ERP_ADOPTION_ITEM_LABELS[targetAdoptionItem.state] ?? '回传待核对'}${targetAdoptionItem.reason ? `：${describeErpAdoptionReason(targetAdoptionItem.reason)}` : ''}；候选价尚未计入正式利润。`
        : reviewAdoption?.state === 'blocked'
          ? `本批次来源未通过整批校验：${describeErpAdoptionReason(reviewAdoption.reason) || '请查看批次记录'}；候选价仅供预览。`
          : targetRow?.match?.status === 'matched'
            ? '已算出 ERP 候选价，但尚无正式采用记录；候选价仅供预览，请检查收件或草稿恢复状态。'
            : '当前没有已采用的有效成本；请查看 ERP 回传与批次状态。';
  const candidateSkuSet = useMemo(() => new Set((parsedRows ?? []).map(row => canonicalPlatformSku(row.platformSku))), [parsedRows]);
  const targetReceipt = targetReviewEntry?.inboxId ? workspaceInboxRecords.find(inbox => inbox.id === targetReviewEntry.inboxId) : null;
  const targetEvidenceReady = Boolean(targetRow && (targetReceipt
    ? ['pending', 'loaded'].includes(targetReceipt.status) && targetReviewEntry?.match
    : candidateSkuSet.has(targetRow.canonicalPlatformSku)));
  const keepIncomingDraft = () => { if (incomingCandidate?.returnToInbox) setInboxQueueOpen(true); setIncomingCandidate(null); };
  const reviewMatches = useMemo(() => compact ? [] : withLedgerAttributes((reconciliation?.matches ?? expectedSkus.map(row => ({ ...row, canonicalPlatformSku: canonicalPlatformSku(row.platformSku), status: "missing", unitCost: null }))).filter(row => displaySkuSet.has(row.canonicalPlatformSku)), snapshot?.rows), [compact, reconciliation, expectedSkus, displaySkuSet, snapshot?.rows]);

  const pendingPurchaseIds = new Set((targetRow?.match?.costDecision?.anomalies ?? [])
    .filter(item => item.status === 'pending' && item.originalUnitPrice > 0).map(item => item.recordId));
  const confirmablePurchases = targetEvidenceReady && !targetIdentityConflict
    ? (targetRow?.match?.costDecision?.selectedRecords ?? []).filter(record => pendingPurchaseIds.has(record.recordId)) : [];
  const confirmTargetPurchases = async () => {
    if (locked) throw new Error('当前账本只读，暂不能确认采购价。');
    if (!confirmablePurchases.length) throw new Error('采购状态已变化，请重新核对当前采购证据。');
    const ledgerId = snapshot.ledger.id;
    await assertLedgerCostEditingReady(ledgerId);
    const newResolutions = confirmablePurchases.map(record => ({
      warehouseSku: targetRow.match.sourceWarehouseSku, recordId: record.recordId,
      action: 'confirm_true_price', originalUnitPrice: record.unitPrice, resolvedUnitPrice: record.unitPrice,
      reason: '已核对 ERP 采购记录，确认属于真实采购价', resolvedBy: 'local-user', resolvedAt: new Date().toISOString(),
    }));
    if (targetReceipt) {
      const result = await processErpCostInboxAdoption({ inboxId: targetReceipt.id, resolutions: newResolutions });
      if (result.adoption?.state === 'blocked') throw new Error(describeErpAdoptionReason(result.adoption.reason) || '本批采购证据仍未通过校验');
      if (ledgerIdentityRef.current !== ledgerId) return;
      if (currentInbox?.id === targetReceipt.id) setResolutions(current => newResolutions.reduce(upsertCostResolution, current));
      const item = result.adoption?.items?.find(item => item.canonicalPlatformSku === targetRow.canonicalPlatformSku);
      notify(['adopted', 'manual_effective'].includes(item?.state)
        ? '采购价已确认，ERP 成本已更新；已有人工更正保留。'
        : `采购价已确认；${describeErpAdoptionReason(item?.reason) || '请查看其余采购异常或证据缺项'}。`, 'success');
    } else {
      setResolutions(current => newResolutions.reduce(upsertCostResolution, current));
      notify('采购核价已存入导入草稿；采用手动批次后计入正式成本。', 'success');
    }
  };

  const columns = useMemo(() => [{
    id: "costGroup", header: () => <CostMatchTableHeader />, enableSorting: false,
    cell: ({ row }) => <CostMatchGroupRows
      group={row.original} reviewRowsBySku={reviewRowsBySku} candidateSkuSet={candidateSkuSet} adoptionItemsBySku={adoptionItemsBySku}
      expanded={expandedUnmappedGroups.has(row.original.id)} locked={locked}
      onToggle={() => setExpandedUnmappedGroups(current => { const next = new Set(current); if (next.has(row.original.id)) next.delete(row.original.id); else next.add(row.original.id); return next; })}
      onDetails={line => setManualTarget({ id: line.id, mode: "details" })}
      onCorrect={line => setManualTarget({ id: line.id, mode: "edit" })}
      evidencePreview={<EvidencePreview variants={row.original.variants} />}
    />,
  }], [expandedUnmappedGroups, candidateSkuSet, adoptionItemsBySku, reviewRowsBySku, locked]);

  const groupedMatches = useMemo(() => groupCostMatchesBySkc(reviewMatches), [reviewMatches]);
  const visibleGroupedMatches = groupedMatches;
  const visibleReviewRows = useMemo(() => visibleGroupedMatches.flatMap(group => group.variants.flatMap(item => reviewRowsBySku.get(item.canonicalPlatformSku) ?? [])), [visibleGroupedMatches, reviewRowsBySku]);
  const erpAssistantDialog = (
    !desktop ? <Modal
      open={erpAssistantOpen}
      title="ERP 助手安装与连接"
      description="安装一次即可。这里可以检查本机收件服务是否在线，并查看扩展安装步骤。"
      className="erp-assistant-modal"
      onClose={() => setErpAssistantOpen(false)}
      footer={<Button variant="primary" onClick={() => setErpAssistantOpen(false)}>返回成本核对</Button>}
    >
      <ErpAssistantSetup compact />
    </Modal> : null
  );

  const inboxQueueDialog = (
    <CostMatchingInboxQueueDialog
      open={inboxQueueOpen && deleteBatchIds.length === 0 && !voidDraft}
      inboxQueue={inboxQueue}
      processedInboxRecords={processedInboxRecords}
      ledger={snapshot?.ledger}
      requests={requestRecords}
      selectedPendingInboxIds={selectedPendingInboxIds}
      loadedInboxId={loadedInboxId}
      accountingReadOnly={locked || costGuard.blocked}
      ledgerLocked={ledgerLocked}
      onClose={() => setInboxQueueOpen(false)}
      onManualImport={() => { setInboxQueueOpen(false); setManualInputOpen(true); }}
      onTogglePending={(id, selected) => setSelectedPendingInboxIds((current) => { const next = new Set(current); if (selected) next.add(id); else next.delete(id); return next; })}
      onDeleteSelected={openDeleteBatches}
      onLoadInbox={(item) => void loadInboxRecord(item)}
      onDeleteOne={(id) => openDeleteBatches([id])}
      onVoid={openVoidBatch}
      review={inboxReview}
      overviewRevision={inboxOverviewRevision}
      onReviewItem={(entry, mode) => openReviewItem(entry, mode, true)}
    />
  );

  const deleteBatchDialog = (
    <CostMatchingDeleteBatchDialog
      ids={deleteBatchIds}
      deleting={deletingBatches}
      onCancel={cancelDeleteBatches}
      onConfirm={() => void confirmDeleteBatches()}
    />
  );

  const voidBatchDialog = (
    <CostMatchingVoidBatchDialog
      draft={voidDraft}
      voiding={voidingBatch}
      ledgerStatus={snapshot?.ledger?.status}
      onCancel={cancelVoidBatch}
      onReasonChange={(reason) => setVoidDraft((current) => ({ ...current, reason }))}
      onConfirm={() => void confirmVoidBatch()}
    />
  );

  const manualInputDialog = (
    <Modal
      open={manualInputOpen}
      title="手动输入 ERP 成本"
      description="自动回传优先。只有在扩展未回传、需要补录或使用旧版结果时，才需要手动输入。"
      className="cost-manual-input-modal"
      onClose={() => setManualInputOpen(false)}
      footer={<><Button variant="ghost" onClick={() => setManualInputOpen(false)}>取消</Button><Button variant="primary" disabled={locked || !sourceText.trim()} onClick={parseSource}>解析并核对</Button></>}
    >
      {batchEnvelope ? <div className="cost-batch-summary"><FileJson size={20} /><span><strong>当前已载入 ERP 采购证据批次</strong><small><code>{batchEnvelope.batchId}</code> · {batchEnvelope.summary.outputRowCount} 行 / {batchEnvelope.summary.warehouseSkuCount} 个仓库 SKU</small></span><Badge tone={batchEnvelope.evidenceStatus === "complete" ? "success" : "warning"}>{batchEnvelope.evidenceStatus === "complete" ? "完整证据" : "兼容预览"}</Badge></div> : null}
      <textarea className="cost-textarea cost-manual-textarea mono" value={sourceText} disabled={locked} onChange={(event) => { setSourceText(event.target.value); setSourceName("手动输入"); setParsedRows(null); setBatchEnvelope(null); releaseLoadedInbox(); setParseError(""); }} placeholder={buildErpCostTemplate()} aria-label="手动输入 ERP 成本批次 JSON、TSV 或 CSV" />
      {parseError ? <div className="import-error" role="alert"><AlertCircle size={18} />{parseError}</div> : null}
      <div className="cost-source-actions cost-manual-actions"><Button icon={ClipboardPaste} disabled={locked} onClick={pasteFromClipboard}>粘贴 ERP 结果</Button><Button variant="ghost" disabled={locked} onClick={() => { setSourceText(buildErpCostTemplate()); setSourceName("template.tsv"); setParsedRows(null); setBatchEnvelope(null); releaseLoadedInbox(); setParseError(""); }}>插入列模板</Button><Button variant="ghost" icon={FileUp} disabled={locked} onClick={() => fileInputRef.current?.click()}>导入成本文件</Button></div>
      {effectiveRequestId ? <p className="cost-request-note">已关联 ERP 请求：<code>{effectiveRequestId}</code></p> : <p className="cost-request-note warning-text">{registrationState.status === "failed" ? "回传关联登记失败，请关闭此窗口后点击“重试登记”。" : "正在自动登记回传关联，请等待登记完成。"}</p>}
    </Modal>
  );

  const historyToggle = <label className="cost-history-option"><input type="checkbox" id="erp-cost-history-toggle" checked={historyVisible}
    aria-controls={historyVisible ? 'erp-cost-history' : undefined} onChange={event => changeHistoryVisibility(event.target.checked)} />显示全部采集记录</label>;
  const historyPanel = currentTaskId => historyVisible && <CostCollectionHistory period={snapshot.ledger.period} tasks={collection.tasks}
    inboxes={workspaceInboxRecords} requests={requestRecords} loading={collection.loading} error={collection.error} onRefresh={collection.refresh}
    currentTaskId={currentTaskId} onShowCurrent={revealErpCollectionProgress}/>;

  if (snapshot === undefined) {
    return <Panel className="route-loader">正在读取月度账本...</Panel>;
  }

  if (!snapshot?.ledger || salesLines.length === 0) {
    return (
      <>
        {!desktop ? <div className="page-back-row cost-page-toolbar"><Button icon={PlugZap} onClick={() => setErpAssistantOpen(true)}>安装 ERP 助手</Button></div> : null}
        {!validatedContext ? <PageHeader title="ERP 成本核对" description="先导入月度销售台账，再采集一次 ERP 成本供本月反复核对和复用。" /> : null}
        <Panel><EmptyState icon={Warehouse} title="没有可核对的月度销售明细" description="导入台账后，本页会按平台 SKU 列出所有需要 ERP 成本的明细。" action={<Button variant="primary" icon={Upload} onClick={openLedgerImport}>导入月度台账</Button>} /></Panel>
        {compact && snapshot?.ledger && <section className="profit-cost-tools" aria-label="成本采集记录设置">{historyToggle}{historyPanel(null)}</section>}
        {erpAssistantDialog}
        {deleteBatchDialog}
        {voidBatchDialog}
      </>
    );
  }

  const erpFailures = workspaceInboxRecords.filter(inbox => inbox.ledgerId === snapshot.ledger.id).toSorted((a,b) => String(b.receivedAt ?? '').localeCompare(String(a.receivedAt ?? ''))).slice(0,20).flatMap(inbox => {
    const meta = inbox.envelope?.batch?.sourceMeta ?? {};
    return [...(meta.mappingFailures ?? []), ...(meta.detailFailures ?? []), ...(meta.scopeDirectoryFailures ?? [])];
  });
  const costScope = `${snapshot.ledger.workspaceId}/${snapshot.ledger.id}`;
  if (usePersistedReconciliation && (persistedReconciliationReady && persistedReconciliation.error
    || !reconciliation && renderedCostScope.current !== costScope)) {
    return <Panel role={persistedReconciliationReady && persistedReconciliation.error ? 'alert' : 'status'}>
      {persistedReconciliationReady && persistedReconciliation.error
        ? <><p>成本列表读取失败：{persistedReconciliation.error}</p><Button onClick={() => { setPersistedReconciliation(null); setReconciliationRetry(value => value + 1); }}>重新读取成本列表</Button></>
        : '正在后台整理成本列表，可以继续切换页面…'}
    </Panel>;
  }
  renderedCostScope.current = costScope;

  const currentEvidence = selectedEvidence?.selectedCost === selectedCost ? selectedEvidence : null;
  const sourceCost = selectedCost ? currentEvidence?.row : targetRow?.erpCost;
  const adoptedMatch = sourceCost && !manualTarget?.inboxId && (targetRow?.decision.eligibleForExactProfit || !targetRow?.match)
    ? { ...sourceCost, status: targetRow.decision.eligibleForExactProfit ? 'matched' : 'unresolved', sourcePlatformSku: sourceCost.platformSku, sourceWarehouseSku: sourceCost.warehouseSku } : null;
  const evidenceMatch = adoptedMatch ?? targetRow?.match;
  const targetDetails = targetRow ? <>
        <div className="cost-detail-current"><strong>{targetRow.decision.eligibleForExactProfit ? targetRow.decision.source === 'manual_override' ? `人工更正 · ${formatAccountingUnitCost(targetRow.decision.unitCostExact ?? targetRow.decision.unitCost, snapshot.ledger.accountingMode)}/件` : `ERP 已采用 · ${formatAccountingUnitCost(targetRow.decision.unitCostExact ?? targetRow.decision.unitCost, snapshot.ledger.accountingMode)}/件` : priceAnomalyRowIds.has(targetRow.id) ? "成本异常" : "没有成本"}</strong>{!targetRow.decision.eligibleForExactProfit && !priceAnomalyRowIds.has(targetRow.id) ? <small>没有可用于核算的采购成本。ERP 档案已删除或没有采购记录时，请补录真实单件成本，保存后自动计算利润；只有真实零成本才填 0。</small> : null}<small>{targetCostExplanation}</small>{targetRow.decision.source === 'manual_override' ? <small>人工更正未关联可用采购凭证时，导出单号留空。可在下方核对原始 ERP 返回。</small> : null}
          {targetRow.decision.identityIssue || targetReviewEntry?.mappingIssue ? <Button onClick={openLedgerImport}>检查导入映射</Button> : null}</div>
        <section className="cost-detail-evidence"><h3>ERP 采购证据</h3><ErpResponseDetails failures={erpFailures.filter(item => item.platformSku ? canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(targetRow.platformSku) : !item.warehouseSku || item.warehouseSku === targetRow.match?.sourceWarehouseSku)} />
          {selectedCost && !currentEvidence && !evidenceMatch ? <p role="status">正在读取此 SKU 的采购证据…</p>
            : currentEvidence?.error && !evidenceMatch ? <p role="alert">{currentEvidence.error} <Button onClick={() => setEvidenceRetry(value => value + 1)}>重新读取证据</Button></p>
            : evidenceMatch && (evidenceMatch.status !== "missing" || evidenceMatch.excludedRecords?.length > 0) ? <>
            <PurchaseEvidenceDetails match={evidenceMatch} period={snapshot.ledger.period} />
          </> : <p>当前没有可用 ERP 证据；历史回传仍在批次记录中，人工成本仅用于当前店铺。</p>}
        </section>
  </> : null;

  const costDialog = targetRow ? <ManualCostDialog key={targetRow.id} ledger={snapshot.ledger} row={targetRow}
    readOnly={locked} editingGuard={costGuard} hasEffectiveErpCost={targetRow.decision.source === 'erp'}
    purchaseConfirmation={confirmablePurchases.length ? { onConfirm: confirmTargetPurchases,
      description: `确认下方 ${confirmablePurchases.length} 笔待核对采购的原价，自动计算 ERP 成本。同一仓库商品关联的店铺一起生效，已有人工更正保留。${targetReceipt ? '' : '当前为手动批次，保存后仍需采用。'}` } : null}
    className="cost-detail-modal" title={viewFirst || targetRow.decision.eligibleForExactProfit ? "成本详情" : "补录成本"} formFirst viewFirst={viewFirst} onClose={closeCostDetails}>
    {targetDetails}
  </ManualCostDialog> : null;
  const hasPendingAnomalies = pendingReviewEntries.some(item => item.inboxId && item.state === 'anomaly_pending');
  const reviewTask = selectedRecollection || progressTask?.runnerId ? progressTask : latestTask;
  const reviewReady = !recollectionBusy && !collectionBusy && !recollectionAwaitingTask && !collection.loading
    && ((!collection.error && !costGuard.blocked) || costGuard.lastConfirmedFinished)
    && allInboxRecords !== undefined && loadedRequests !== undefined
    && (!reviewTask?.ledgerVersion || reviewTask.ledgerVersion === ledgerVersion)
    && (!reviewTask?.ledgerPeriod || reviewTask.ledgerPeriod === snapshot.ledger.period)
    && canReviewErpCostRound(reviewTask, workspaceInboxRecords, persistedCostRows.some(row => row.ledgerId === snapshot.ledger.id));
  const anomalyActions = reviewReady && <ErpAnomalyActions ledgerId={snapshot.ledger.id} costSnapshot={snapshot.costs} loadOnOpen={projected} summaryEntries={inboxReview.exceptions} pendingHint={hasPendingAnomalies || priceAnomalyRowIds.size > 0} inboxes={workspaceInboxRecords} reviewRows={allReviewRows} missingRows={allReviewRows.filter(row => !row.decision.eligibleForExactProfit && !priceAnomalyRowIds.has(row.id))}
    renderEditor={(row, onClose, onSaved, onBusyChange) => {
      const currentRow = allReviewRows.find(item => item.id === row.id) ?? row;
      const entry = inboxReview.exceptions.find(item => item.reviewRowId === row.id);
      const inbox = workspaceInboxRecords.find(item => item.id === (row.detailInboxId ?? entry?.inboxId));
      return <ReceiptEvidence summary={inbox}>{({ inbox: original, loading, error }) => {
      const evidence = original ? readErpInboxReviewEvidence({ inbox: original, request: requestRecords.find(item => item.id === original.requestId), ledger: snapshot.ledger, platformSku: row.platformSku, reviewRow: currentRow }) : null;
      const match = inbox || row.detailInboxId ? evidence?.match : currentRow.match;
      return <ManualCostDialog embedded ledger={snapshot.ledger} row={currentRow} readOnly={locked} editingGuard={costGuard}
        title={row.detailInboxId ? '采购详情' : priceAnomalyRowIds.has(row.id) ? '更正异常成本' : currentRow.decision.eligibleForExactProfit ? '更正成本' : '补录成本'} viewFirst={Boolean(row.detailInboxId)} formFirst onClose={onClose} onSaved={onSaved} onBusyChange={onBusyChange}>
        <p>{priceAnomalyRowIds.has(row.id) ? '采购价格异常，请核对证据并录入真实单件成本。可选择同时更正同仓关联 SKU。' : currentRow.decision.eligibleForExactProfit ? '已有人工成本保留原始采购证据，可在此更正或撤销。' : '没有可用采购成本，请录入真实单件成本。ERP 档案缺失不会自动视为零成本。'}</p>
        {loading ? <p role="status">正在读取采购证据…</p> : error || evidence?.error ? <p role="alert">{error || evidence.error}</p> : null}
        {match && <PurchaseEvidenceDetails match={match} period={snapshot.ledger.period} />}
      </ManualCostDialog>;
      }}</ReceiptEvidence>;
    }}
    locked={locked || costGuard.blocked} blockedReason={costGuard.blocked ? `${costGuard.title}。${costGuard.message}` : ''} onReview={item => {
    const row = allReviewRows.find(row => row.store === item.store && item.platformSku && canonicalPlatformSku(row.platformSku) === canonicalPlatformSku(item.platformSku));
    if (row) setManualTarget({ id: row.id, mode: 'details', inboxId: item.inboxId });
  }} />;
  const canOfferRecollection = Boolean(collectionTask || selectedRecollection || persistedCostRows.length || workspaceInboxRecords.length);
  const quietRecollection = compact && reviewReady && !costGuard.blocked && costScopeEmpty && missingStoreSkus === 0
    && expectedSkus.length > 0 && canOfferRecollection && Boolean(globalThis.window?.shopeersDesktopRuntime?.startErpCollection);
  const deliveryIds = new Set((progressTask?.batches ?? []).map(batch => batch.deliveryId).filter(Boolean));
  const localCostPending = workspaceInboxRecords.some(record => deliveryIds.has(record.deliveryId)
    && !['voided','rejected'].includes(record.status) && (record.adoptionPending || record.adoptionFailure));
  const showTaskProgress = Boolean(progressTask && (finishedWithIssues || localCostPending || (costGuard.blocked && !costGuard.checking)
    || collection.error || collectionError || isCostCollectionInProgress(collectionTask)));
  const recollectionLauncherProps = { onRecollect: canOfferRecollection ? openRecollection : undefined, recollectReady: canChooseScope, preparing: recollectionBusy || collectionBusy,
    onStart: narrowOnContinue ? startSupplement : undefined, supplement: Boolean(narrowOnContinue), ...(compact || expectedSkus.length ? { scopeEmpty: costScopeEmpty } : {}) };
  const taskActions = { retryScope, onRecollect: recollectionLauncherProps.onRecollect, recollectReady: recollectionLauncherProps.recollectReady,
    reviewReady, onRefresh: collection.refresh };
  const recollectionChanged = recollectionIntent && !isRecollectionCurrent(recollectionIntent);
  const taskRegistrationNotice = registrationState.status === 'task_active' && <p role="status">{registrationState.message}
    <Button onClick={() => collectionTask ? revealErpCollectionProgress() : collection.refresh()}>{collectionTask ? '查看采集任务' : '刷新任务状态'}</Button></p>;
  const recollectionDialog = <ErpCostRecollectionDialog intent={recollectionIntent} task={collectionTask} editingGuard={costGuard} busy={recollectionBusy} changed={recollectionChanged} error={recollectionError}
    onScope={choice => { setRecollectionError(''); setRecollectionIntent(value => ({ ...value, choice, input: value.scopes[choice] })); }}
    onClose={() => { if (!recollectionBusyRef.current) setRecollectionIntent(null); }} onConfirm={confirmRecollection} />;
  if (compact) return <section className="profit-cost-tools" aria-label="成本采集与异常处理">
    <ProcurementCostNotice results={procurementCosts} recent={lastProcurement} store={profitFilter.storeFilter}
      waiting={Boolean(lastProcurement?.batchIds.length && (!procurement || procurement.version !== procurementVersion ||
        (lastProcurement.previousVersion === procurement.version && !lastProcurement.batchIds.some(id => procurementCosts.some(source => source.id === id)))))}
      canStart={procurementReady && !recollectionBusy && !collectionBusy && Boolean(window.shopeersDesktopRuntime?.startErpCollection)} onCollect={openProcurementCosts}/>
    <div className="profit-collection-toolbar">
      <p className="profit-collection-scope">当前筛选范围 · {describeProfitFilter(profitFilter)} · {platformSkcs.length} 个 SKC / {expectedSkus.length} 个 SKU</p>
      {quietRecollection && !hasPendingAnomalies && anomalyActions}
      {historyToggle}
      {quietRecollection && <Button variant="ghost" className="profit-recollect-link"
        disabled={!canChooseScope || recollectionBusy || collectionBusy} onClick={openRecollection}>重新获取 ERP 成本</Button>}
    </div>
    {remaining.expectedSkus.length > 0 && remaining.expectedSkus.length < (collectionRequest?.expectedSkus?.length ?? expectedSkus.length) &&
      <p className="profit-collection-scope">待补采范围 · {remaining.platformSkcs.length} 个 SKC / {remaining.expectedSkus.length} 个 SKU</p>}
    {!quietRecollection && !finishedWithIssues && <ErpCollectionLauncher workspaceId={snapshot.ledger.workspaceId} ledgerId={snapshot.ledger.id} requestId={effectiveRequestId}
      ready={registrationReady && !scopeHasIdentityConflict && !costScopeEmpty} task={collectionTask} onStarted={collection.refresh} onRegistrationRetry={retryCollectionRegistration} {...recollectionLauncherProps} />}
    <CostAttention guard={costGuard} noCostCount={reviewReady ? noCostRows.length : undefined} missing={missingStoreSkus} hasAnomalies={reviewReady && hasPendingAnomalies}
      collected={reviewReady}>{!quietRecollection || hasPendingAnomalies ? anomalyActions : null}</CostAttention>
    {showTaskProgress && <ErpCollectionProgress {...taskActions} onRecollect={quietRecollection ? undefined : taskActions.onRecollect} costScopeEmpty={costScopeEmpty} retryScopeEmpty={retryScopeEmpty} editingGuard={costGuard} task={progressTask} inboxes={workspaceInboxRecords} onControl={controlCollection} busy={collectionBusy}
      locked={locked} error={collectionError || collection.error} statusError={collection.error} />}
    {!collectionTask && collection.error && <ErpCollectionProgress error={collection.error} onRefresh={collection.refresh}/>}
    {historyPanel(showTaskProgress ? progressTask.taskId ?? progressTask.requestId : null)}
    {taskRegistrationNotice}
    {registrationState.status === 'failed' ? <p role="alert">{registrationState.message}<Button onClick={() => setRegistrationRetry(value => value + 1)}>重试连接</Button></p> : null}
    {scopeHasIdentityConflict ? <p role="alert">部分 SKU 的台账归属有冲突，请先检查导入映射。</p> : null}
    {reviewTarget && !targetRow ? <p role="status">正在读取此商品的成本证据…</p> : null}
    {costDialog}{erpAssistantDialog}{recollectionDialog}
  </section>;

  return (
    <>
      {taskRegistrationNotice}
      {!locked && platformSkcs.length > 0 && registrationState.message && !taskRegistrationNotice ? <p className="cost-registration-status" role="status">{registrationState.message}{registrationState.status === "failed" ? <Button onClick={() => setRegistrationRetry((value) => value + 1)}>重试登记</Button> : null}</p> : null}
      {usePersistedReconciliation && !persistedReconciliationReady ? <p role="status" className="cost-correction-help">正在后台更新成本证据列表，当前保留上次列表；已保存成本按最新结果核算。</p> : null}
      {viewedEvidenceBatch ? <Panel className="erp-review-current-batch"><div><strong>当前采购证据 · 第 {viewedEvidenceBatch.index} / {inboxReview.batches.length} 批</strong><p>当前核对草稿保留。全部批次与待处理 SKU可随时返回查看。</p></div><Button onClick={openInboxOverview}>返回全部 {inboxReview.batches.length} 批次</Button></Panel> : null}
      {!desktop ? <div className="page-back-row cost-page-toolbar"><Button icon={PlugZap} onClick={() => setErpAssistantOpen(true)}>安装 ERP 助手</Button></div> : null}
      <div className="profit-section-toolbar"><div>{!validatedContext ? <h1>ERP 成本核对</h1> : null}<p>当前范围：{describeProfitFilter(profitFilter)} · 账本月份 {snapshot.ledger.period}</p></div><div className="page-actions"><Button icon={Inbox} variant="ghost" onClick={openInboxOverview} title="查看当前月份的全部 ERP 回传与待处理 SKU">回传总览 · {inboxReview.batches.length} 批</Button><Button variant="ghost" onClick={() => setManualInputOpen(true)}>{batchEnvelope ? "查看当前证据" : "手动导入"}</Button><input ref={fileInputRef} className="visually-hidden" type="file" aria-label="选择 ERP 成本结果文件" accept=".json,.tsv,.csv,.txt,.xlsx,.xls" onChange={(event) => loadFile(event.target.files[0])} /></div></div>
      {!validatedContext ? <ProfitScopeFilters searchCosts filter={profitFilter} stores={stores} suppliers={suppliers} workspaceId={snapshot?.ledger?.workspaceId} scopeRows={formalSalesLines} onChange={changeScope} /> : null}
      {!finishedWithIssues && <ErpCollectionLauncher workspaceId={snapshot.ledger.workspaceId} ledgerId={snapshot.ledger.id} requestId={effectiveRequestId} ready={registrationReady && !scopeHasIdentityConflict} task={collectionTask} onStarted={collection.refresh} onRegistrationRetry={retryCollectionRegistration} {...recollectionLauncherProps} />}
      <ErpCollectionProgress {...taskActions} costScopeEmpty={costScopeEmpty} retryScopeEmpty={retryScopeEmpty} editingGuard={costGuard} task={progressTask} inboxes={workspaceInboxRecords} onControl={controlCollection} busy={collectionBusy} locked={locked} error={collectionError || collection.error} statusError={collection.error} />
      {costGuard.title ? <CostAttention guard={costGuard} missing={missingStoreSkus} /> : null}
      {!locked && missingReviewRows.length ? <p className="cost-correction-help">采集时会为映射缺失项补查有可靠历史关联的仓库。可用核价显示在原“人工更正”中，核对后保存；旧历史证据文件可通过“手动导入”读取。</p> : null}
      {warehouseHistoryOpen ? <WarehouseHistoryDialog key={snapshot.ledger.id} ledger={snapshot.ledger} initialFile={warehouseHistoryFile} onClose={() => { setWarehouseHistoryOpen(false); setWarehouseHistoryFile(null); }} onSaved={result => notify(`已补齐 ${result.savedCount} 项成本，剩余待处理 ${result.pending.length} 项。`, 'success')} /> : null}
      {scopeHasIdentityConflict ? <div className="cost-skc-warning" role="alert"><AlertCircle size={18} /><span><strong>当前 SKU 在完整台账中对应多个平台 SKC</strong><small>请先核对台账映射；缩小查看范围不会确定父级关系，冲突成本不能用于新报告，暂不登记 ERP 采集。</small></span><Button variant="ghost" onClick={openLedgerImport}>检查导入映射</Button></div> : null}
      {!locked && filteredSalesLines.some(row => row.costIdentityIssue?.code === 'erp_cost_skc_mismatch') ? <div className="cost-skc-warning" role="alert"><AlertCircle size={18} /><span><strong>已有 ERP 成本与当前台账归属不一致</strong><small>这些成本暂不计入正式利润。展开对应明细核对原始 SKC，重新采集当前归属，或按店铺人工更正。</small></span><Button variant="ghost" onClick={openLedgerImport}>检查导入映射</Button></div> : null}

      <div className="cost-flow-guide" aria-label="成本核对状态" role="status">
        <div className="cost-flow-guide-heading"><strong>{locked ? "当前账本只读" : effectiveCostsReady ? "本月成本已齐" : reviewAdoptionFailure ? "ERP 自动采用未完成" : hasNewBatch && !isAutomaticInbox ? "手动批次待核对" : `当前范围 ${missingReviewRows.length} 条店铺 SKU待补成本`}</strong><span>{effectiveCostsReady ? "本月已有有效 ERP 或人工成本；原始异常证据保留在回传记录中。" : reviewAdoptionFailure ? adoptionNotice?.details : hasNewBatch && !isAutomaticInbox ? `已收到 ${parsedRows.length} 行证据 · 可采用 ${adoption.summary.erpAdoptableCount} 个 SKU · 异常待处理 ${adoption.summary.blockedAnomalyCount} 个` : `${inboxReview.batches.length} 批回传可在总览查看；下方直接列出当前待处理 SKU与核验原因。`}</span></div>
      </div>

      {otherAdoptionFailure ? <p className="cost-registration-status" role="alert">较新的 ERP 回传自动采用未完成：{otherAdoptionFailure.message}。证据已保存，系统将继续重试。<Button onClick={() => setInboxQueueOpen(true)}>查看回传批次</Button></p> : null}
      {!effectiveCostsReady && missingReviewRows.length ? <div className="cost-anomaly-warning" role="status"><AlertCircle size={20} /><span><strong>{missingReviewRows.length} 条店铺 SKU仍缺有效成本</strong><small>具体 SKU与原因见下方待处理列表；历史异常数量不等于当前缺成本数量。</small></span></div> : null}
      {hasNewBatch && !isAutomaticInbox && exceptionGroups.length ? <details className="cost-exception-groups" open>
        <summary>按原因查看剩余项与处理方式</summary>
        <div className="cost-exception-grid">{exceptionGroups.map(group => <section key={group.state}>
          <h3>{group.label} <span>{group.items.length}</span></h3><p>{group.action}</p>
          <div>{group.items.map(item => <Button key={item.canonicalPlatformSku} variant="ghost" onClick={() => { clearFilters(item.platformSku); window.setTimeout(() => document.querySelector(".cost-preview-panel")?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }), 0); }}>{item.platformSku}</Button>)}</div>
        </section>)}</div>
      </details> : null}
      {hasFilteredRows && missingPlatformSkcCount > 0 ? <div className="cost-skc-warning" role="alert"><AlertCircle size={18} /><span><strong>当前范围有 {missingPlatformSkcCount} 条明细缺少平台 SKC</strong><small>这些明细无法生成对应 ERP 查询；请检查台账映射，或按店铺人工更正。已有 SKC 的其他明细可继续查询。</small></span><Button variant="ghost" onClick={openLedgerImport}>检查导入映射</Button></div> : null}

      <div className="match-stat-grid">
        <Panel className="match-stat"><ListChecks size={22} /><span>当前查看平台 SKU</span><strong>{displaySkuSet.size}</strong></Panel>
        <Panel className="match-stat match-success"><CheckCircle2 size={22} /><span>当前有效成本</span><strong>{filteredSalesLines.filter(row => row.finalizable).length}<small> 条店铺 SKU</small></strong></Panel>
        <Panel className="match-stat match-batch"><CheckCircle2 size={22} /><span>当前 ERP 已采用</span><strong>{reviewRows.filter(row => row.decision.source === 'erp').length}<small> 条店铺 SKU</small></strong><p>按当前月份与查看范围</p></Panel>
        <Panel className={`match-stat match-correction ${missingReviewRows.length ? "match-danger" : "match-success"}`}><AlertCircle size={22} /><span>仍缺有效成本</span><strong>{missingReviewRows.length}<small> 条店铺 SKU</small></strong><p>按当前月份与查看范围</p></Panel>
      </div>

      <ErpPendingSkuList entries={pendingReviewEntries} batchCount={inboxReview.batches.length} onOverview={openInboxOverview} onReviewItem={(entry, mode) => openReviewItem(entry, mode)} locked={locked} title="当前范围待处理 SKU" paginationResetKey={profitHref} />

      <div className="cost-workflow">
        <Panel className={`cost-preview-panel ${resultHighlighted ? "cost-preview-highlight" : ""}`}>
          {parseError ? <div className="cost-inline-error" role="alert"><AlertCircle size={16} />{parseError}</div> : null}
          <ErpResponseDetails failures={erpFailures} /><div className="panel-header cost-preview-header"><div className="panel-title"><ListChecks size={19} /><h2>成本核对与更正</h2></div><div className="cost-preview-tools"><span className="cost-preview-count">显示 {visibleGroupedMatches.length} / {groupedMatches.length} 个 SKC</span><Button variant="ghost" onClick={clearFilters}>清除筛选</Button></div></div>
          {!locked && correctableMissingRows.length ? <p className="cost-correction-help">人工更正无需选择待处理批次：在对应店铺 SKU 行点击“人工更正”。同一 SKU 对应多个 SKC 时，须先核对台账归属。</p> : null}
          {visibleGroupedMatches.length ? <DataTable ref={rememberTable} className="cost-match-table" columns={columns} data={visibleGroupedMatches} getRowId={(row) => row.id} pageSize={12} initialViewState={initialView?.table} paginationResetKey={profitHref} /> : <EmptyState icon={ListChecks} title={!hasFilteredRows && profitFilter.missingOnly && allCostsReady ? "本月成本已齐" : "当前筛选没有匹配明细"} description={!hasFilteredRows && profitFilter.missingOnly && allCostsReady ? "没有待补成本的店铺 SKU，可返回利润明细继续核算。" : "清除搜索、店铺或缺成本筛选后查看；这不代表台账缺少 SKC。"} action={<Button onClick={clearFilters}>查看全部明细</Button>} />}
          {reconciliation?.overrides.length ? <div className="cost-audit-note"><AlertCircle size={17} />检测到 {reconciliation.overrides.length} 次候选替换，旧值与新值会随采用写入批次审计。</div> : null}
          {reconciliation?.summary.anomalyConfirmedCount ? <div className="cost-audit-note cost-audit-confirmed"><CheckCircle2 size={17} />有 {reconciliation.summary.anomalyConfirmedCount} 个平台 SKU 已完成人工判断；原始采购证据、修正结果、原因和时间会随本月成本保存。</div> : null}
          {hasNewBatch && publicationReconciliation?.unmatchedCostRows.length ? <div className="cost-audit-note"><AlertCircle size={17} />本批次有 {publicationReconciliation.unmatchedCostRows.length} 行成本不属于已登记的平台 SKU 范围，保留证据但不写入正式成本。</div> : null}
          {auxiliaryGroups.length ? <details className="cost-auxiliary-audit"><summary><Info size={17} />同查询 SKC 下、本账本未使用的额外变体 <strong>{reconciliation.summary.auxiliaryCount}</strong> 行</summary><div className="cost-auxiliary-list">{auxiliaryGroups.map((group) => <section key={group.id}><header><strong className="mono">{group.platformSkc}</strong><span>仓库 SKU <code>{group.warehouseSku}</code></span></header><p>{group.variants.map((variant) => variant.platformSku).join("、")}</p><small>采购记录 {group.purchaseRecordCount} 条 · 排除记录 {group.excludedRecordCount} 条 · 仅供预览与审计，不影响本账本成本，也不会写入正式利润。</small></section>)}</div></details> : null}
          {(sourceText.trim() || locked || !persistedCostRows.length) ? <div className="cost-publish-bar"><span>{isAutomaticInbox ? adoptionNotice?.details ?? "正在自动核验本次回传，请稍后查看结果。" : hasNewBatch ? `手动批次可采用 ${adoption.summary.erpAdoptableCount} 项 · 异常待处理 ${adoption.summary.blockedAnomalyCount} 项` : sourceText.trim() ? "当前输入仅供核对；正式 ERP 采用需要完整采购证据批次。" : "尚无 ERP 成本，可从列表人工更正。"}</span>{isAutomaticInbox ? (['pending', 'loaded'].includes(currentInbox?.status) ? <Button variant="primary" loading={publishing} disabled={publishing || !canRetryAutomatic} onClick={publish}>{reviewAdoptionFailure ? "重试自动采用" : "重试已处理异常"}</Button> : null) : hasNewBatch ? <Button variant="primary" loading={publishing} disabled={publishing || !adoption.canAdopt} onClick={publish}>采用手动批次成本</Button> : null}</div> : null}
          {(hasNewBatch || isAutomaticInbox) ? <p className="cost-audit-note">回传按原登记范围核对，已保存的人工更正可在成本详情中查看。</p> : null}
        </Panel>
      </div>
      {anomalyActions}
      {inboxQueueDialog}
      {costDialog}
      {deleteBatchDialog}
      {voidBatchDialog}
      {manualInputDialog}
      {erpAssistantDialog}
      {recollectionDialog}
      <Modal open={Boolean(incomingCandidate)} onClose={keepIncomingDraft} title="已收到 ERP 成本结果" description="新批次已持久保存；载入将替换当前未发布草稿。" footer={<><Button onClick={keepIncomingDraft}>保留草稿</Button><Button variant="primary" onClick={() => { const candidate = incomingCandidate; setIncomingCandidate(null); void loadInboxRecord(candidate, { discardDraft: true }); }}>丢弃草稿并载入结果</Button></>}><p>{incomingCandidate?.inbox?.batchId}</p></Modal>
    </>
  );
}
