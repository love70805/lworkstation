import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createBrowserRouter, RouterProvider, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { LoaderCircle } from "lucide-react";
import SelectionPrestorageAutomation from "./components/SelectionPrestorageAutomation";
import DesktopAccountingBridge from './components/DesktopAccountingBridge';
import LegacyCostRedirect from './components/LegacyCostRedirect';
import AppRouteError from './components/AppRouteError';
import WorkspacePreferenceRecoveryGate from './components/WorkspacePreferenceRecoveryGate';
import { ToastProvider } from "./components/UI";
import { RuntimeConfigurationGate } from "./components/RuntimeConfigurationGate";
import { CloudAuthenticationGate, hasAuthenticatedCloudIdentity, useCloudAuthenticationState } from "./components/CloudAuthenticationGate";
import { MemberContextGate } from "./components/MemberContextGate";
import { DEFAULT_WORKSPACE_ID, getActiveMemberContext, receiveErpCostInboxEnvelope, recoverErpCostInboxAdoptions, receiveSelectionCaptureEnvelope } from "./data/database";
import { runSyncOnce } from "./data/syncRunner";
import { runtimeConfig } from "./config/runtimeConfig";
import { acknowledgeErpInbox, pollErpInbox } from "./lib/erpInboxTransport";
import { acknowledgeErpCatalogInbox, pollErpCatalogInbox } from "./lib/erpInboxTransport";
import { receiveErpCatalogInboxEnvelope } from "./data/repositories/erpCatalogRepository";
import { validateErpCatalogInboxEnvelope } from "./domain/erpCatalogRequest";
import { receiveAndAcknowledgeInboxRecord } from "./lib/inboxDelivery";
import { recoverCompleteErpCostDrafts } from "./lib/erpLegacyDraftRecovery";
import { publishWorkspaceInboxContext } from "./lib/erpInboxTransport";
import { acknowledgeSelectionCapture, pollSelectionCaptureInbox } from "./lib/selectionCaptureTransport";
import { getErpAssistantRouteTarget } from "./lib/desktopRuntime";
import { syncErpCollectionAdoptions } from './lib/erpCollectionAdoption';
import { publishErpCollectionReceiptError } from './lib/erpCollectionActivity';
import { isWorkspaceResetting, runWorkspaceBackgroundTask, subscribeWorkspaceResumed } from './lib/workspaceBackgroundTasks';
import { subscribeErpInboxRefresh, erpInboxRecoveryInterval } from './lib/erpInboxEvents';
import { liveQuery } from 'dexie';
import { db } from './data/db/clientDatabase';
import { observeTableRevision, tableRevisionReader } from './data/db/derivedCache';

const CaptureQueue = lazy(() => import("./pages/CaptureQueue"));
const DataSecurity = lazy(() => import("./pages/DataSecurity"));
const Diagnostics = lazy(() => import("./pages/Diagnostics"));
const ErpAssistantPage = lazy(() => import("./pages/ErpAssistantPage"));
const ImportPreview = lazy(() => import("./pages/ImportPreview"));
const MonthlyLedger = lazy(() => import("./pages/MonthlyLedger"));
const ProfitWorkspacePage = lazy(() => import("./pages/ProfitWorkspacePage"));
const ProductEditor = lazy(() => import("./pages/ProductEditor"));
const ProductLibrary = lazy(() => import("./pages/ProductLibrary"));

const TrendAnalysis = lazy(() => import("./pages/TrendAnalysis"));
const WorkspacePortal = lazy(() => import("./pages/WorkspacePortal"));

function RouteLoader() {
  return <div className="route-loader" role="status"><LoaderCircle className="spin" size={24} /><span>正在加载工作区...</span></div>;
}

export async function runErpInboxCycle({
  isDisposed = () => false,
  getContext = getActiveMemberContext,
  pollRecords = pollErpInbox,
  // The durable receiver resolves the registered request before validating its
  // exact SKU/SKC scope. A scope-free preliminary parse rejects valid returns.
  parseRecord = value => ({ envelope: value }),
  receive = receiveErpCostInboxEnvelope,
  acknowledge = acknowledgeErpInbox,
  deferReviewed = () => false,
  recover = options => recoverErpCostInboxAdoptions({ ...options, background: true, shouldStop: isDisposed, deferReviewed }),
  recoverDrafts = recoverCompleteErpCostDrafts,
  syncTaskAdoptions = null,
  onReceiptStatus = publishErpCollectionReceiptError,
  emit = (envelope) => window.dispatchEvent(new CustomEvent("shopeers:erp-inbox-received", { detail: envelope })),
} = {}) {
  const failures = [];
  let context;
  try { context = await getContext(); }
  catch (error) { return { received: 0, failures: [error], recovered: false }; }
  if (isDisposed()) return { received: 0, failures, recovered: false };

  let received = 0;
  const receiptFailures = [];
  let receiptSourceAvailable = true;
  const finish = result => {
    // A disconnected source cannot prove that a failed return has recovered.
    // Its connectivity is already shown by the task-status projection.
    if (!isDisposed() && (receiptSourceAvailable || receiptFailures.length)) {
      onReceiptStatus({ workspaceId: context.workspaceId, error: [...new Set(receiptFailures)].join('；') });
    }
    return result;
  };
  try {
    const records = await pollRecords({ workspaceId: context.workspaceId });
    for (const record of records) {
      if (isDisposed()) break;
      try {
        const parsed = parseRecord(record.envelope);
        const receipt = await receiveAndAcknowledgeInboxRecord({
          record,
          receive: () => receive({ envelope: parsed.envelope, receivedVia: "desktop-inbox" }),
          acknowledge: () => acknowledge(record.deliveryId, { workspaceId: context.workspaceId }),
        });
        received++;
        if (receipt.adoptionError) { failures.push(new Error(receipt.adoptionError)); receiptFailures.push(receipt.adoptionError); }
        emit(parsed.envelope);
      } catch (error) {
        // One invalid or temporarily unavailable delivery must not block the rest.
        failures.push(error);
        receiptFailures.push(error.message);
      }
    }
  } catch (error) {
    // The transport can be offline while previously acknowledged inbox data remains recoverable.
    failures.push(error);
    receiptSourceAvailable = false;
  }

  if (isDisposed()) return { received, failures, recovered: false };
  let draftFailures = [];
  try {
    const result = await recoverDrafts({ workspaceId: context.workspaceId });
    draftFailures = result?.failures ?? [];
  } catch (error) { draftFailures = [{ message: error.message }]; }
  for (const failure of draftFailures) {
    const message = `旧成本草稿恢复失败：${failure.message || '请重试读取草稿。'}`;
    failures.push(new Error(message));
    receiptFailures.push(message);
  }
  try {
    if (isDisposed()) return { received, failures, recovered: false };
    const results = await recover({ workspaceId: context.workspaceId });
    if (isDisposed()) return { received, failures, recovered: false };
    if (syncTaskAdoptions) {
      try { await syncTaskAdoptions({ workspaceId: context.workspaceId, shouldStop: isDisposed }); }
      catch (error) { failures.push(error); }
    }
    const recoveryFailures = Array.isArray(results) ? results.filter(result => result.error) : [];
    failures.push(...recoveryFailures.map(result => new Error(result.error)));
    receiptFailures.push(...recoveryFailures.map(result => result.error));
    return finish({ received, failures, recovered: recoveryFailures.length === 0 && draftFailures.length === 0 });
  } catch (error) {
    failures.push(error);
    receiptFailures.push(error.message);
    return finish({ received, failures, recovered: false });
  }
}

export function createErpInboxPoller(options = {}) {
  let running = false, queued = false;
  return async () => {
    if (options.isDisposed?.()) return null;
    if (running) { queued = true; return null; }
    running = true;
    try {
      let result;
      do {
        queued = false;
        result = await runWorkspaceBackgroundTask(() => runErpInboxCycle(options));
      } while (queued && !options.isDisposed?.());
      return result;
    }
    finally { running = false; }
  };
}

export async function runErpCatalogInboxCycle({ isDisposed = () => false, getContext = getActiveMemberContext, pollRecords = pollErpCatalogInbox, receive = receiveErpCatalogInboxEnvelope, acknowledge = acknowledgeErpCatalogInbox, emit = envelope => window.dispatchEvent(new CustomEvent("shopeers:erp-catalog-received", { detail: envelope })) } = {}) {
  const failures = []; let received = 0;
  try {
    const context = await getContext();
    if (isDisposed()) return { received, failures };
    const records = await pollRecords({ workspaceId: context.workspaceId });
    for (const record of records) {
      if (isDisposed()) break;
      try {
        const validated = validateErpCatalogInboxEnvelope(record.envelope, { expectedWorkspaceId: context.workspaceId });
        await receiveAndAcknowledgeInboxRecord({ record, receive: () => receive({ envelope: validated.envelope }), acknowledge: () => acknowledge(record.deliveryId, { workspaceId: context.workspaceId }) });
        received++; emit(validated.envelope);
      } catch (error) { failures.push(error); }
    }
  } catch (error) { failures.push(error); }
  return { received, failures };
}

async function getInboxContext() {
  const context = await getActiveMemberContext();
  await publishWorkspaceInboxContext(context);
  return context;
}

function ErpInboxListener({ maintenancePage }) {
  const maintenance = useRef(maintenancePage);
  useEffect(() => { maintenance.current = maintenancePage; }, [maintenancePage]);
  useEffect(() => {
    let disposed = false;
    const shouldStop = () => disposed || isWorkspaceResetting();
    const poll = createErpInboxPoller({ getContext: getInboxContext, isDisposed: shouldStop, deferReviewed: () => maintenance.current, syncTaskAdoptions: syncErpCollectionAdoptions });
    void poll();
    let catalogRunning = false, catalogQueued = false;
    const pollCatalog = async () => {
      if (disposed) return;
      if (catalogRunning) { catalogQueued = true; return; }
      catalogRunning = true;
      try {
        do {
          catalogQueued = false;
          await runWorkspaceBackgroundTask(() => runErpCatalogInboxCycle({ getContext: getInboxContext, isDisposed: shouldStop }));
        } while (catalogQueued && !disposed);
      }
      finally { catalogRunning = false; }
    };
    void pollCatalog();
    const refresh = () => { void poll(); void pollCatalog(); };
    const unsubscribe = subscribeErpInboxRefresh(refresh);
    const resume = subscribeWorkspaceResumed(refresh);
    let observed = false;
    const localChanges = liveQuery(async () => {
      const tables = ['erpCostInbox', 'costApprovals'];
      await Promise.all(tables.flatMap(table => [db.table(table).count(), observeTableRevision(table)]));
      return tables.map(table => tableRevisionReader(table)()).join('/');
    }).subscribe({ next: () => {
      // First read is already covered by the initial cycle. Later committed
      // local confirmations must not wait for the recovery timer.
      if (observed) refresh();
      observed = true;
    }, error: () => { /* Durable recovery polling remains available. */ } });
    const timer = window.setInterval(refresh, erpInboxRecoveryInterval());
    return () => {
      disposed = true;
      unsubscribe();
      resume();
      localChanges.unsubscribe();
      window.clearInterval(timer);
    };
  }, []);
  return null;
}

function LegacySelectionInboxRecovery() {
  useEffect(() => {
    let disposed = false;
    let running = false;
    const recoveredContexts = new Set();
    const poll = async () => {
      if (disposed || running) return;
      running = true;
      try {
        await runWorkspaceBackgroundTask(async () => {
          const context = await getInboxContext();
          const contextKey = JSON.stringify([context.workspaceId, context.memberId, context.canSeeAllSelection]);
          if (recoveredContexts.has(contextKey)) return;
          const records = await pollSelectionCaptureInbox({
            workspaceId: context.workspaceId,
            memberId: context.memberId,
            includeAll: context.canSeeAllSelection,
            limit: 50,
          });
          if (records.length === 0) recoveredContexts.add(contextKey);
          for (const record of records) {
            if (disposed) break;
            const result = await receiveAndAcknowledgeInboxRecord({
              record,
              receive: () => receiveSelectionCaptureEnvelope({
                envelope: record.envelope,
                inboxRecord: record,
                receivedVia: "local-http",
                expectedWorkspaceId: context.workspaceId,
              }),
              acknowledge: () => acknowledgeSelectionCapture(record.deliveryId, { workspaceId: context.workspaceId }),
            });
            window.dispatchEvent(new CustomEvent("shopeers:selection-capture-received", { detail: { ...result, deliveryId: record.deliveryId } }));
          }
        });
      } catch {
        // 仅恢复升级前遗留收件；服务未就绪时保留队列，稍后重试。
      } finally {
        running = false;
      }
    };
    poll();
    const timer = window.setInterval(poll, 5000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, []);
  return null;
}

function CloudSyncListener() {
  const cloudAuth = useCloudAuthenticationState();

  useEffect(() => {
    const ready = runtimeConfig.autoSync
      && hasAuthenticatedCloudIdentity(runtimeConfig, cloudAuth.user);
    if (!ready) return undefined;
    let disposed = false;
    let running = false;
    const tick = async () => {
      if (disposed || running) return;
      running = true;
      try {
        await runWorkspaceBackgroundTask(async () => {
          const context = await getActiveMemberContext();
          const result = await runSyncOnce({ workspaceId: context.workspaceId || DEFAULT_WORKSPACE_ID });
          if (!disposed && result.status !== "idle") {
            window.dispatchEvent(new CustomEvent("shopeers:sync-result", { detail: result }));
          }
        });
      } finally {
        running = false;
      }
    };
    tick();
    const timer = window.setInterval(tick, 30_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [cloudAuth.user?.id]);
  return null;
}

function AppContent() {
  const erpAssistantRouteTarget = getErpAssistantRouteTarget();
  const { pathname } = useLocation();
  const home = pathname === '/' || /^\/workspace\/?$/.test(pathname);
  const [openingHome, setOpeningHome] = useState(home);
  const finishOpening = useCallback(() => setOpeningHome(false), []);
  useEffect(() => {
    if (!openingHome) return;
    if (!home) { finishOpening(); return; }
    // Slow, empty and failed ledgers must never block receipt recovery.
    const fallback = setTimeout(finishOpening, 1800);
    return () => clearTimeout(fallback);
  }, [home, openingHome, finishOpening]);
  const loadingTrend = openingHome && home;
  const profitRoute = /^\/profit\/?$/.test(pathname);
  const maintenancePage = /^\/(diagnostics|data-security)\/?$/.test(pathname);
  const allowPrestorage = !loadingTrend && !profitRoute && !maintenancePage;
  const [prestorageReady, setPrestorageReady] = useState(false);
  useEffect(() => {
    if (!allowPrestorage) { setPrestorageReady(false); return; }
    // A brief navigation through Home should not start a full catalog read.
    const timer = setTimeout(() => setPrestorageReady(true), 1000);
    return () => clearTimeout(timer);
  }, [allowPrestorage]);
  return (
      <ToastProvider>
        <RuntimeConfigurationGate>
          <CloudAuthenticationGate>
            <WorkspacePreferenceRecoveryGate>
            <MemberContextGate>
              <DesktopAccountingBridge />
              {!loadingTrend && <ErpInboxListener maintenancePage={maintenancePage} />}
              {allowPrestorage && prestorageReady && <SelectionPrestorageAutomation />}
              {!loadingTrend && <LegacySelectionInboxRecovery />}
              <CloudSyncListener />
              <Suspense fallback={<RouteLoader />}>
                <Routes>
                  <Route path="/" element={<Navigate to="/workspace" replace />} />
                  <Route path="/workspace" element={<WorkspacePortal onInitialTrend={loadingTrend ? finishOpening : undefined} />} />
                  <Route path="/trends" element={<TrendAnalysis />} />
                  <Route path="/products" element={<ProductLibrary />} />
                  <Route path="/capture" element={<CaptureQueue />} />
                  <Route path="/products/edit" element={<ProductEditor />} />
                  <Route path="/profit" element={<ProfitWorkspacePage />} />
                  <Route path="/cost-matching" element={<LegacyCostRedirect />} />
                  <Route path="/import-preview" element={<ImportPreview />} />
                  <Route path="/ledger" element={<MonthlyLedger />} />
                  <Route path="/data-security" element={<DataSecurity />} />
                  <Route path="/diagnostics" element={<Diagnostics />} />
                  <Route path="/erp-assistant" element={erpAssistantRouteTarget ? <Navigate to={erpAssistantRouteTarget} replace /> : <ErpAssistantPage />} />
                  <Route path="*" element={<Navigate to="/workspace" replace />} />
                </Routes>
              </Suspense>
            </MemberContextGate>
            </WorkspacePreferenceRecoveryGate>
          </CloudAuthenticationGate>
        </RuntimeConfigurationGate>
      </ToastProvider>
  );
}

let appRouter;
export default function App() {
  // Construct once, including React StrictMode's repeated initial render.
  appRouter ??= createBrowserRouter([{ path: "*", element: <AppContent />, errorElement: <AppRouteError /> }]);
  return <RouterProvider router={appRouter} />;
}
