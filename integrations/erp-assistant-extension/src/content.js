(function () {
    'use strict';

    if (window.__erpAssistantCostV8) return;
    window.__erpAssistantCostV8 = true;

    const API_BASE = 'https://www.zhuolinkeji.cn';
    const LIST_PATH = '/purchase/purchase/v1/purchase-order-page';
    const DETAIL_PATH = '/purchase/purchase/v1/purchase-order-details';
    const SKU_PATH = '/purchase/product/v1/product-info-sku';
    const PURCHASE_PAGE_PATH = '/view/system/purchaseOrderModule/purchasingManagement.html';
    let collectorRequestId = new URL(window.location.href).searchParams.get('lworkstationRequest') || '';
    let collectorResumeId = new URL(window.location.href).searchParams.get('lworkstationResume') || '';
    try {
        collectorRequestId ||= window.sessionStorage.getItem('lworkstationCollectorRequest') || '';
        collectorResumeId ||= window.sessionStorage.getItem('lworkstationCollectorResume') || '';
        if (collectorRequestId) window.sessionStorage.setItem('lworkstationCollectorRequest', collectorRequestId);
        if (collectorResumeId) window.sessionStorage.setItem('lworkstationCollectorResume', collectorResumeId);
    } catch { /* URL still identifies an unredirected collector. */ }
    const taskForThisPage = task => collectorRequestId ? task.requestId === collectorRequestId && Boolean(collectorResumeId) && task.resumeRequestId === collectorResumeId : task.executionTarget !== 'desktop';
    let managedDesktopUi = false;
    let desktopUiResolved = false;
    let desktopConfigRead = 0, desktopConfigRevision = 0, desktopConfigPending = null, desktopConfigRetry = false;
    const MAX_RECORDS = 3;
    const MAX_CONCURRENT_DETAIL = 12;
    const MAX_REQUEST_CONCURRENCY = 12;
    const REQUEST_RECOVERY_DELAY_MS = 30000;
    const MAX_CONCURRENT_SKU = 5;
    const REQUEST_TIMEOUT = 120000;
    const COST_STAGE_BUDGET_MS = 60 * 60 * 1000;
    const PREFERRED_PAGE_SIZE = 50;
    const RETRY_COUNT = 2;
    const CACHE_TTL = 10 * 60 * 1000;
    const RESULT_CACHE_TTL = 30 * 60 * 1000;
    const RESULT_CACHE_KEY = 'latest_cost_result_v8_purchase_total';
    const PREFIX = '[ERP Assistant]';
    const WORKSPACE_RESET_KEY = 'erpAssistantV8_workspaceResetV1';
    let workspaceResetId = '';
    let workspaceResetAt = 0;
    let workspaceStateRevision = 0;
    try { const marker = JSON.parse(window.localStorage.getItem(WORKSPACE_RESET_KEY) || 'null'); workspaceResetId = marker?.resetId || ''; workspaceResetAt = Date.parse(marker?.clearedAt || '') || 0; } catch { /* storage may be disabled */ }
    const EXTENSION_VERSION = '8.0.65';
    const resultPolicy = window.ShopeersErpResultPolicy;
    const requestContextPolicy = window.ShopeersErpRequestContext;
    if (!resultPolicy || !requestContextPolicy) {
        console.error(PREFIX, '未加载成本结果或请求上下文规则模块，停止运行以避免导出未校验映射。');
        return;
    }

    const catalogCollector = window.ShopeersErpCatalogCollector?.create({ apiGet: apiGetRetry, readWarehouseEvidence, readProductArchive, policy: resultPolicy, getCache, setCache, onProgress: (stage, completed, total, detail = {}) => {
        if (!activeRun) return;
        if (activeRun.readProgress?.label !== stage) beginReadProgress(activeRun, stage, total, detail.unit || '个目标');
        activeRun.readProgress.completed = completed;
        if (detail.lane != null) {
            if (detail.active === false) activeRun.readProgress.lanes.delete(detail.lane);
            else activeRun.readProgress.lanes.set(detail.lane, { title: detail.target, completed: detail.pagesDone ?? null, total: detail.pagesTotal ?? null, unit: '页' });
        } else if (completed === total) activeRun.readProgress.lanes.clear();
        setLoading(stage, activeRun.catalogPhase ? '资料最多30分钟，可取消；成本结果已保留' : '按已登记的平台 SKC/SKU 核对目标档案，可取消');
    } });

    const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
    let capturedListUrl = '';
    let capturedQueryCapturedAt = '';
    let activeRun = null;
    let lastResults = [];
    let lastMeta = null;
    let lastWarehouseEvidence = null;
    let searchText = '';
    let resultFilter = 'all';
    let resultPage = 0;
    let toastTimer = null;
    let pageSizeObserver = null;
    let pageSizeObservedBody = null;
    let uiRepairObserver = null;
    let uiRepairTimer = null;
    let documentEventsBound = false;
    let bridgeConnection = 'connecting';
    let statusReportPending = null;
    let statusReportQueued = false;
    let currentPageUrl = window.location.href;
    let querySnapshotRestoreAllowed = isPurchasePage();
    let erpSessionState = 'unknown';
    // Evidence is isolated to this document and exact task. A restarted document
    // has no verified account/history continuity and must read authoritative APIs.
    const taskCache = new Map();
    let bulkPurchaseCollector = null;
    function clearReadCaches() { taskCache.clear(); bulkPurchaseCollector?.clear(); }
    let resumableCheckpoint = null;
    let checkpointMessage = '';
    let taskStage = '';
    let collectionTaskState = null;
    let taskPollBusy = false;
    let taskStartPending = false;
    let catalogAction = null;
    let catalogActionRevision = 0;
    const catalogGroupLabels = { directory: '商品目录', mappings: 'SKU 映射', images: '图片', suppliers: '供应商/1688 链接', purchaseEvidence: '采购证据' };
    let requestSlots = 0;
    let requestTurns = 0;
    let requestLimit = 8;
    let throttleUntil = 0;
    let requestRecoveryAt = 0;
    let healthyRequests = 0;
    const requestWaiters = [];
    let requestWakePending = false, requestThrottleTimer = null;
    let readProgressTimer = null;
    const isTopFrame = window.top === window;
    const expandedRows = new Set();

    function supportedErpUrl(value) {
        try {
            const url = new URL(value, window.location.href);
            return url.protocol === 'https:' && (url.hostname === 'zhuolinkeji.cn' || url.hostname.endsWith('.zhuolinkeji.cn')) ? url : null;
        } catch { return null; }
    }

    function isPurchasePage() {
        return supportedErpUrl(window.location.href)?.pathname === PURCHASE_PAGE_PATH;
    }

    function needsLogin() {
        return erpSessionState === 'login_required' || /(?:^|\/)(?:login|signin)(?:[/.]|$)/i.test(window.location.pathname)
            || [...document.querySelectorAll('input[type="password"]')].some((input) => input.getClientRects().length > 0);
    }

    function activePurchaseFrame() {
        if (!isTopFrame || isPurchasePage()) return null;
        return [...document.querySelectorAll('iframe')].find((frame) => {
            if (!frame.getClientRects().length) return false;
            const style = window.getComputedStyle(frame);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            let url;
            try { url = supportedErpUrl(frame.contentWindow.location.href); } catch { url = supportedErpUrl(frame.getAttribute('src')); }
            return url?.pathname === PURCHASE_PAGE_PATH;
        }) || null;
    }

    function renderPageContext() {
        const status = document.getElementById('erpa-page-context');
        if (!status) return;
        const available = isPurchasePage() && !needsLogin();
        const connection = bridgeConnection === 'connected' ? '工作台已连接' : bridgeConnection === 'connecting' ? '正在连接工作台' : '工作台暂未连接，采集证据可由扩展后台保留';
        const condition = needsLogin() ? '请先登录 ERP，再打开采购管理查询。' : !available ? '请进入采购管理并查询，再预览 SKU 成本。' : capturedListUrl ? '采购查询已捕获，可采集成本证据。' : '请先在采购管理点击“查询”，再预览成本。';
        status.replaceChildren();
        const copy = document.createElement('span');
        copy.textContent = '助手已加载 · ' + connection + '。' + condition;
        status.appendChild(copy);
        if (!available && !needsLogin()) {
            const link = document.createElement('a');
            link.className = 'erpa-button';
            link.href = new URL(PURCHASE_PAGE_PATH, window.location.origin).href;
            link.textContent = '打开采购管理';
            status.appendChild(link);
        }
        const recalculate = document.getElementById('erpa-recalculate');
        if (recalculate) {
            recalculate.disabled = !available || !capturedListUrl || Boolean(activeRun);
            recalculate.classList.toggle('erpa-button-primary', !collectionTaskState && !resumableCheckpoint);
            recalculate.title = '从头读取全部采购；暂停后请使用继续原任务';
        }
        const supplement = document.getElementById('erpa-supplement-catalog');
        const catalogPending = catalogAction && ['pending', 'partial'].includes(catalogAction.state);
        if (supplement) {
            supplement.hidden = !available || !catalogPending || Boolean(activeRun);
            supplement.disabled = !available || Boolean(activeRun) || !catalogCollector;
            supplement.textContent = catalogAction?.state === 'partial' ? '补齐商品资料' : '补取商品资料';
            supplement.title = '读取工作台已登记商品的 ERP 资料，不会重新采集正式成本';
        }
        const catalogState = document.getElementById('erpa-catalog-state');
        if (catalogState) {
            catalogState.hidden = !available || !catalogAction || Boolean(activeRun?.catalogPhase);
            catalogState.textContent = catalogAction?.state === 'complete' ? '商品资料已齐全'
                : catalogAction?.state === 'partial' ? '商品资料待补：' + catalogAction.missingGroups.map(group => catalogGroupLabels[group] || group).join('、') + '。已采用成本可继续核算。'
                : catalogAction?.state === 'pending' ? '商品资料尚未补取，可按需补充；已采用成本可继续核算。' : '';
        }
        const retry = document.getElementById('erpa-retry-delivery');
        if (retry) retry.disabled = !available;
        const resume = document.getElementById('erpa-resume');
        const sharedTaskBusy = collectionTaskState?.executionProtocol === 2 && (collectionTaskState.status === 'ready' || collectionTaskState.runnerId && !['paused', 'stopped', 'invalidated'].includes(collectionTaskState.status));
        const pendingTaskWork = collectionTaskState && !sharedTaskBusy && !['stopped', 'completed', 'invalidated'].includes(collectionTaskState.status)
            && collectionTaskState.batches?.some(batch => ['pending', 'running', 'collected'].includes(batch.status) || batch.deliveryId && batch.catalogStatus !== 'completed');
        const catalogOnlyTask = collectionTaskState?.batches?.length && collectionTaskState.batches.every(batch => batch.deliveryId && !['failed', 'incomplete'].includes(batch.status));
        const specificCatalogAction = catalogOnlyTask && catalogAction?.requestId === collectionTaskState.requestId + '-CATALOG';
        if (resume) {
            resume.hidden = Boolean(activeRun) || !resumableCheckpoint && !pendingTaskWork || Boolean(specificCatalogAction);
            resume.disabled = !available || Boolean(activeRun);
            resume.textContent = catalogOnlyTask ? '按需补齐商品资料' : '继续原任务';
        }
        const task = document.getElementById('erpa-task-status');
        const failed = document.getElementById('erpa-retry-batches');
        if (failed) { failed.hidden = !collectionTaskState?.batches?.some(batch => ['failed', 'incomplete'].includes(batch.status)); failed.disabled = Boolean(activeRun) || Boolean(sharedTaskBusy); }
        if (task) task.textContent = taskStage || (resumableCheckpoint ? '待继续 · 列表进度 ' + resumableCheckpoint.completedTargets.length + '/' + resumableCheckpoint.platformSkcs.length + '；原账号未验证' : checkpointMessage);
    }

    async function refreshCatalogAction(input) {
        const revision = ++catalogActionRevision;
        try {
            const bridge = window.ShopeersErpDeliveryBridge;
            if (!isPurchasePage() || needsLogin() || !bridge?.catalogContext) { catalogAction = null; return; }
            const query = input || (capturedListUrl ? { querySkcs: extractQuerySkcs(parseCapturedFilters()), queryCapturedAt: capturedQueryCapturedAt } : {});
            const response = (await requestContextPolicy.settleRequestContext(bridge.catalogContext(query), 5000)).context;
            if (revision !== catalogActionRevision) return;
            catalogAction = response?.ok && response.request ? { requestId: response.request.requestId,
                state: response.request.catalogProgress?.state || 'pending', missingGroups: response.request.catalogProgress?.missingGroups || response.request.missingGroups || [] } : null;
        } catch { if (revision === catalogActionRevision) catalogAction = null; }
        finally { if (revision === catalogActionRevision) renderPageContext(); }
    }

    function previewScopeLabel() {
        const period = resultPolicy.validLedgerPeriod(lastMeta?.ledgerPeriod);
        return period ? `台账月份：${period} · 采用当月及以前采购` : '台账月份待关联 · 暂不计算预览成本';
    }

    async function readPreviewContext(querySkcs, queryCapturedAt) {
        const bridge = window.ShopeersErpDeliveryBridge;
        if (!bridge?.previewContext) return { ledgerPeriod: null, message: '请更新扩展并从工作台选择台账后重新查询。' };
        const settled = await requestContextPolicy.settleRequestContext(bridge.previewContext({ querySkcs, queryCapturedAt }), 5000);
        const response = settled.context;
        return response?.ok && resultPolicy.validLedgerPeriod(response.ledgerPeriod)
            ? { ledgerPeriod: response.ledgerPeriod, requestId: response.requestId, platformSkcs: response.platformSkcs, expectedSkus: response.expectedSkus, requestSnapshot: response.requestSnapshot }
            : { ledgerPeriod: null, message: response?.message || settled.error?.message || '未取得唯一台账月份，请回工作台选择台账后重新查询。' };
    }

    async function restorePreviewContext(cached) {
        const marker = lastMeta;
        const context = await readPreviewContext(cached.meta?.querySkcs || extractQuerySkcs(cached.meta?.filters), cached.queryCapturedAt || cached.meta?.queryCapturedAt);
        if (activeRun || lastMeta !== marker) return;
        lastResults = resultPolicy.previewForLedger(cached.results, cached.warehouseEvidence, context.ledgerPeriod);
        lastMeta = { ...lastMeta, ...buildWarningMeta(lastResults), ledgerPeriod: context.ledgerPeriod, previewContextMessage: context.message };
        renderResults();
        renderStatus();
        renderAnomalyBanner();
    }

    class CostError extends Error {
        constructor(message, details) {
            super(message);
            this.name = 'CostError';
            this.details = details || '';
        }
    }

    function serviceUnavailable(context, detail) {
        return Object.assign(new CostError('ERP 服务暂不可用', context + '：' + detail + '。已送达结果保留，请在服务恢复后继续原任务。'), { code: 'ERP_SERVICE_UNAVAILABLE' });
    }

    function rememberSourcePause(run, error) {
        if (!['ERP_SERVICE_UNAVAILABLE', 'ERP_PERMISSION_REQUIRED'].includes(error?.code)) return false;
        run.pauseRequested = true;
        run.pauseReason = { code: error.code, message: error.details || error.message };
        return true;
    }

    function captureListRequest(rawUrl) {
        if (!rawUrl || !isPurchasePage()) return;
        try {
            const url = supportedErpUrl(rawUrl);
            if (url?.pathname === LIST_PATH) {
                clearReadCaches();
                catalogAction = null; catalogActionRevision++;
                capturedListUrl = url.href;
                capturedQueryCapturedAt = new Date().toISOString();
                const filters = {};
                url.searchParams.forEach((value, key) => { if (key !== 'page') filters[key] = value; });
                updateIdleStatus();
                renderPageContext();
                void reportExtensionStatus();
                schedulePageSizeUpgrade();
                console.info(PREFIX, '已捕获采购查询条件');
            }
        } catch (error) {
            console.warn(PREFIX, '无法解析采购请求 URL', error);
        }
    }

    window.addEventListener('shopeers:erp-v8-query-captured', (event) => {
        captureListRequest(event?.detail?.url);
    });

    function ensurePageSize50() {
        if (!isPurchasePage()) return false;
        const selects = [...document.querySelectorAll('.layui-laypage-limits select')];
        const select = selects.find((item) => [...item.options].some((option) => {
            const value = String(option.value || '').trim();
            const label = String(option.textContent || '').trim();
            return value === '50' || /^50(?:条|\/页)?$/.test(label);
        }));
        if (!select) return false;
        const option = [...select.options].find((item) => {
            const value = String(item.value || '').trim();
            const label = String(item.textContent || '').trim();
            return value === '50' || /^50(?:条|\/页)?$/.test(label);
        });
        if (!option) return false;
        if (String(select.value) === String(option.value)) return true;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        console.info(PREFIX, '已将 ERP 页面分页切换为 50 条/页');
        return true;
    }

    function schedulePageSizeUpgrade() {
        if (!desktopUiResolved || managedDesktopUi) return;
        if (!isPurchasePage()) return;
        if (ensurePageSize50()) return;
        if (!document.body || !window.MutationObserver) return;
        if (pageSizeObserver && pageSizeObservedBody !== document.body) {
            pageSizeObserver.disconnect();
            pageSizeObserver = null;
            pageSizeObservedBody = null;
        }
        if (pageSizeObserver) return;
        pageSizeObserver = new MutationObserver(() => {
            if (ensurePageSize50()) {
                pageSizeObserver.disconnect();
                pageSizeObserver = null;
                pageSizeObservedBody = null;
            }
        });
        pageSizeObservedBody = document.body;
        pageSizeObserver.observe(document.body, { childList: true, subtree: true });
        window.setTimeout(() => {
            if (!pageSizeObserver) return;
            if (ensurePageSize50()) {
                pageSizeObserver.disconnect();
                pageSizeObserver = null;
                pageSizeObservedBody = null;
            }
        }, 3000);
    }

    function parseCapturedFilters() {
        if (!isPurchasePage() || needsLogin() || !capturedListUrl) {
            throw new CostError(
                '尚未捕获采购查询条件',
                '请先在采购管理页面点击“查询”，确认表格结果刷新后再进行核算。'
            );
        }

        const url = new URL(capturedListUrl, API_BASE);
        const filters = {};
        url.searchParams.forEach((value, key) => {
            if (key !== 'page') filters[key] = value;
        });
        return filters;
    }

    function buildUrl(path, params, { preserveEmpty = false } = {}) {
        const url = new URL(path, API_BASE);
        Object.keys(params).forEach((key) => {
            const value = params[key];
            if ((value !== '' || preserveEmpty) && value !== undefined && value !== null) {
                url.searchParams.set(key, String(value));
            }
        });
        return url.href;
    }

    async function apiGet(path, params, parentSignal, context, options = {}) {
        if (parentSignal?.aborted) throw parentSignal.reason || new DOMException('请求已中止', 'AbortError');
        if (parentSignal?.deadlineAt && Date.now() >= parentSignal.deadlineAt) throw new CostError('本批读取时间已到', '已完成结果保留；未完成证据需要继续读取。');
        if (parentSignal?.requestBudget != null && --parentSignal.requestBudget < 0) throw new CostError('本次资料请求预算已到', '已完成成本保持；再次补充资料时重新核验采购历史。');
        if (!nativeFetch) throw new CostError('当前页面不支持 fetch');

        const controller = new AbortController();
        let timedOut = false;
        const relayAbort = () => controller.abort(parentSignal.reason);
        if (parentSignal) {
            if (parentSignal.aborted) relayAbort();
            else parentSignal.addEventListener('abort', relayAbort, { once: true });
        }

        let rejectAbort;
        const aborted = new Promise((_, reject) => { rejectAbort = reject; });
        const onAbort = () => rejectAbort(controller.signal.reason || new DOMException('请求已中止', 'AbortError'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
        const slowId = window.setTimeout(() => setLoading('ERP 请求响应较慢', context + ' · 已等待8秒（每次最多120秒，可取消）'), 8000);
        const timeoutId = window.setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, REQUEST_TIMEOUT);

        try {
            const metrics = parentSignal?.readMetrics;
            if (metrics) { metrics.requestCount += 1; metrics.peakRequestConcurrency = Math.max(metrics.peakRequestConcurrency, requestSlots); }
            const response = await Promise.race([nativeFetch(buildUrl(path, params, { preserveEmpty: Boolean(options.workbook) }), {
                credentials: 'include',
                cache: 'no-store',
                signal: controller.signal,
                headers: {
                    Accept: options.workbook ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/json' : 'application/json',
                    'X-Requested-With': 'XMLHttpRequest'
                }
            }), aborted]);

            if (response.status === 401 || response.status === 403) { clearReadCaches(); erpSessionState = 'login_required'; throw Object.assign(new CostError('ERP 登录已失效', '请登录 ERP 并重新查询后重试。'), { code: 'ERP_LOGIN_REQUIRED' }); }
            if (!response.ok) {
                let body;
                try { body = response.json ? await Promise.race([response.json(), aborted]) : null; } catch { body = { message: 'ERP 未返回 JSON 业务数据' }; }
                const raw = resultPolicy.diagnosticResponse({ stage: context, httpStatus: response.status, code: body?.code, msg: body?.msg ?? body?.message, data: body?.data });
                const error = Object.assign(new CostError(context + '请求失败', 'HTTP ' + response.status + ' ' + response.statusText + '\nERP 返回：' + raw), { erpResponse: raw });
                if (response.status === 429) {
                    const value = response.headers?.get?.('Retry-After');
                    const delay = value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
                    error.retryAfter = Number.isFinite(delay) ? Math.max(0, delay) : 1000;
                    error.status = 429;
                }
                throw error;
            }

            try {
                if (/html/i.test(response.headers?.get?.('content-type') || '') && response.text) {
                    const html = await Promise.race([response.text(), aborted]);
                    if (/维护|maintenance|temporarily unavailable|service unavailable/i.test(html)) throw serviceUnavailable(context, 'ERP 返回了维护页面');
                    if (/<input\b[^>]*\btype\s*=\s*["']?password|<form\b[^>]*login|登录已失效|请重新登录/i.test(html)) {
                        erpSessionState = 'login_required'; clearReadCaches();
                        throw Object.assign(new CostError('ERP 登录已失效', '请登录 ERP 后继续原任务。'), { code: 'ERP_LOGIN_REQUIRED' });
                    }
                    throw new CostError(context + '数据格式异常', 'ERP 返回了网页，未取得接口数据。');
                }
                let workbookBody;
                if (options.workbook && !/json/i.test(response.headers?.get?.('content-type') || '')) {
                    const bulk = window.ShopeersErpBulkPurchase;
                    const checkSize = size => {
                        if (size <= (bulk?.MAX_BYTES ?? 32 * 1024 * 1024)) return;
                        const error = new CostError('ERP 导出文件过大');
                        if (path === bulk?.EXPORT_PATH) Object.assign(error, bulk.workbookSizeError('fileBytes', size));
                        throw error;
                    };
                    const declaredBytes = Number(response.headers?.get?.('content-length'));
                    if (Number.isSafeInteger(declaredBytes)) checkSize(declaredBytes);
                    const buffer = await Promise.race([response.arrayBuffer(), aborted]);
                    const bytes = new Uint8Array(buffer);
                    checkSize(bytes.byteLength);
                    if (bytes[0] === 80 && bytes[1] === 75) return { code: 0, buffer };
                    try { workbookBody = JSON.parse(new TextDecoder().decode(bytes)); }
                    catch { throw new CostError('ERP 导出格式异常', '未取得可校验的工作簿，请重试或使用手动导入。'); }
                }
                const body = workbookBody || (path === DETAIL_PATH && typeof response.text === 'function'
                    ? resultPolicy.parsePurchaseResponse(await Promise.race([response.text(), aborted]))
                    : await Promise.race([response.json(), aborted]));
                if (body && typeof body === 'object') Object.defineProperty(body, '__erpDiagnostic', { value: resultPolicy.diagnosticResponse({ stage: context, httpStatus: response.status, code: body.code, msg: body.msg ?? body.message, count: body.count, data: body.data }) });
                if (Number(body?.code) === 429) throw Object.assign(new CostError(context + '请求失败', 'HTTP 429 · ERP 请求过于频繁'), { status: 429, retryAfter: 1000 });
                if (response.status === 401 || response.status === 403 || [401, 403].includes(Number(body?.code)) || /登录|login|session.*expired/i.test(String(body?.msg || body?.message || ''))) {
                    erpSessionState = 'login_required';
                    clearReadCaches();
                    throw Object.assign(new CostError('ERP 登录已失效', '请登录 ERP 并重新查询后重试。'), { code: 'ERP_LOGIN_REQUIRED' });
                }
                if (Number(body?.code) !== 0 && (Number(body?.code) === -40102
                    || /校验用户店铺权限失败|数据库地址(?:不可为空|不能为空)/.test(String(body?.msg || body?.message || '')))) {
                    throw Object.assign(new CostError('ERP 店铺权限校验未通过', context + '：ERP 采购接口未通过店铺权限校验（业务码 ' + String(body?.code ?? '未返回').slice(0, 40)
                        + '）。请在软件内 ERP 确认采购管理可正常查询后继续原任务；已送达结果保留。'), {
                        code: 'ERP_PERMISSION_REQUIRED', erpResponse: body.__erpDiagnostic,
                    });
                }
                if (Number(body?.code) !== 0 && /维护|maintenance|temporarily unavailable|service unavailable/i.test(String(body?.msg || body?.message || ''))) {
                    throw serviceUnavailable(context, 'ERP 返回了维护提示');
                }
                return body;
            } catch (error) {
                if (error instanceof CostError) throw error;
                throw new CostError(context + '返回了无效 JSON', error.message || String(error));
            }
        } catch (error) {
            if (timedOut) {
                throw new CostError(context + '请求超时', '超过 ' + REQUEST_TIMEOUT / 1000 + ' 秒，已中止该请求。');
            }
            if (parentSignal && parentSignal.aborted) {
                if (parentSignal.reason instanceof Error) throw parentSignal.reason;
                throw new DOMException('核算已取消', 'AbortError');
            }
            if (error instanceof CostError) throw error;
            throw new CostError(context + '请求失败', error.message || String(error));
        } finally {
            window.clearTimeout(timeoutId);
            window.clearTimeout(slowId);
            controller.signal.removeEventListener('abort', onAbort);
            if (parentSignal) parentSignal.removeEventListener('abort', relayAbort);
        }
    }

    function wait(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) { reject(signal.reason || new DOMException('请求已中止', 'AbortError')); return; }
            const aborted = () => { window.clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason || new DOMException('请求已中止', 'AbortError')); };
            const timer = window.setTimeout(() => { signal?.removeEventListener('abort', aborted); resolve(); }, ms);
            signal?.addEventListener('abort', aborted, { once: true });
        });
    }

    function wakeRequestWaiters() {
        if (requestWakePending) return;
        requestWakePending = true;
        // Releases and 429 handling finish in the current turn before a new
        // request can start. Queueing avoids polling every occupied slot.
        Promise.resolve().then(() => {
            requestWakePending = false;
            if (requestThrottleTimer != null) window.clearTimeout(requestThrottleTimer);
            requestThrottleTimer = null;
            if (!requestWaiters.length) return;
            if (Date.now() < throttleUntil) {
                requestThrottleTimer = window.setTimeout(wakeRequestWaiters, throttleUntil - Date.now());
                return;
            }
            while (requestWaiters.length && requestSlots < requestLimit) {
                const pending = requestWaiters.shift();
                pending.detach();
                if (pending.signal?.aborted) pending.reject(pending.signal.reason || new DOMException('请求已中止', 'AbortError'));
                else { requestSlots += 1; pending.resolve(); }
            }
        });
    }

    function acquireRequestSlot(signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) { reject(signal.reason || new DOMException('请求已中止', 'AbortError')); return; }
            const pending = { signal, resolve, reject, detach: () => signal?.removeEventListener('abort', aborted) };
            const aborted = () => {
                const index = requestWaiters.indexOf(pending);
                if (index >= 0) requestWaiters.splice(index, 1);
                pending.detach(); reject(signal.reason || new DOMException('请求已中止', 'AbortError'));
                wakeRequestWaiters();
            };
            signal?.addEventListener('abort', aborted, { once: true });
            requestWaiters.push(pending); wakeRequestWaiters();
        });
    }

    async function apiGetRetry(path, params, parentSignal, context, options = {}) {
        const owner = activeRun, ownerController = owner?.controller;
        // Fast/cache-backed responses must still allow stop controls and budget
        // timers to run; an unbroken promise chain can starve browser events.
        if (++requestTurns % 32 === 0) await wait(0);
        let lastError = null;
        for (let attempt = 0; attempt <= RETRY_COUNT; attempt += 1) {
            if (parentSignal?.aborted) throw parentSignal.reason || new DOMException('核算已取消', 'AbortError');
            if (attempt) setLoading('请求较慢，正在重试', context + ' · 第 ' + attempt + '/' + RETRY_COUNT + ' 次重试（每次最多120秒，可取消）');
            try {
                if (activeRun?.pauseRequested) throw Object.assign(new CostError('采集已暂停'), { code: 'ERP_COLLECTION_PAUSED' });
                await acquireRequestSlot(parentSignal);
                const metrics = parentSignal?.readMetrics;
                const requestedAt = Date.now();
                renderReadProgress();
                try {
                    if (parentSignal?.aborted) throw parentSignal.reason || new DOMException('请求已中止', 'AbortError');
                    const result = await apiGet(path, params, parentSignal, context, options);
                    if (Number(result?.code) === 0 && ++healthyRequests >= 16 && Date.now() >= requestRecoveryAt) {
                        requestLimit = Math.min(MAX_REQUEST_CONCURRENCY, requestLimit + 2);
                        healthyRequests = 0;
                        requestRecoveryAt = Date.now() + 1000;
                    }
                    return result;
                } finally {
                    if (metrics) metrics.requestDurationMs += Math.max(0, Date.now() - requestedAt);
                    requestSlots -= 1; renderReadProgress(); wakeRequestWaiters();
                }
            } catch (error) {
                lastError = error;
                const metrics = parentSignal?.readMetrics;
                if (metrics) metrics.requestErrorCount += 1;
                healthyRequests = 0;
                if (error.code === 'ERP_PERMISSION_REQUIRED') {
                    if (owner && activeRun === owner && owner.controller === ownerController) {
                        clearReadCaches();
                        rememberSourcePause(owner, error);
                        ownerController.abort(error);
                    }
                    throw error;
                }
                if (error.status === 429) {
                    requestLimit = 2;
                    throttleUntil = Math.max(throttleUntil, Date.now() + Math.max(1000, error.retryAfter || 0));
                    requestRecoveryAt = Math.max(throttleUntil, Date.now() + REQUEST_RECOVERY_DELAY_MS);
                    if (metrics) metrics.rateLimitCount += 1;
                }
                if (parentSignal && parentSignal.aborted) throw error;
                if (!isRetryableError(error)) throw error;
                if (attempt < RETRY_COUNT) {
                    if (metrics) metrics.requestRetryCount += 1;
                    await wait(Math.min(1000, Math.max(500 * (attempt + 1), error.retryAfter || 0)), parentSignal);
                }
            }
        }
        throw serviceUnavailable(context, lastError?.details || lastError?.message || '有限重试后仍未取得响应');
    }

    function isRetryableError(error) {
        const text = String((error && error.message) || '') + ' ' + String((error && error.details) || '');
        return /超时|网络|连接|Failed to fetch|HTTP (429|5\d{2})/i.test(text);
    }

    function getCache(key) {
        const entry = taskCache.get(key);
        if (!entry || !activeRun && Date.now() - entry.timestamp > CACHE_TTL) return null;
        return entry.value;
    }

    function setCache(key, value) {
        taskCache.set(key, { timestamp: Date.now(), value });
    }

    function applyWorkspaceReset(marker) {
        const clearedAt = Date.parse(marker?.clearedAt || '');
        if (!marker?.resetId || !Number.isFinite(clearedAt) || clearedAt < workspaceResetAt || marker.resetId === workspaceResetId) return;
        workspaceResetAt = clearedAt;
        workspaceResetId = marker.resetId;
        workspaceStateRevision++;
        if (activeRun) {
            activeRun.workspaceCleared = true;
            activeRun.cancelledByUser = true;
            activeRun.controller.abort();
        }
        clearReadCaches();
        resumableCheckpoint = null; collectionTaskState = null;
        checkpointMessage = ''; taskStage = '本机数据已清空，请从工作台重新登记采集';
        catalogAction = null; catalogActionRevision++;
        capturedListUrl = ''; capturedQueryCapturedAt = ''; querySnapshotRestoreAllowed = false;
        lastResults = []; lastMeta = null; lastWarehouseEvidence = null; lastImportEnvelope = null;
        searchText = ''; resultFilter = 'all'; resultPage = 0; expandedRows.clear();
        try {
            window.localStorage.removeItem('erpAssistantV8_' + RESULT_CACHE_KEY);
            window.localStorage.setItem(WORKSPACE_RESET_KEY, JSON.stringify(marker));
        } catch { /* memory is still cleared when storage is unavailable */ }
        const search = document.getElementById('erpa-search'); if (search) search.value = '';
        const filter = document.getElementById('erpa-result-filter'); if (filter) filter.value = 'all';
        hideLoading(); hideError();
        renderResults(); renderStatus(); renderAnomalyBanner(); updateActionState(); renderPageContext();
    }

    window.addEventListener('storage', event => {
        if (event.key === WORKSPACE_RESET_KEY && event.newValue) {
            try { applyWorkspaceReset(JSON.parse(event.newValue)); } catch { /* ignore invalid cross-document storage */ }
        }
    });

    async function refreshCheckpoint(force = false) {
        const revision = workspaceStateRevision;
        if (!isPurchasePage() || !window.ShopeersErpDeliveryBridge?.collectionCheckpoint) return;
        try {
            if (window.ShopeersErpDeliveryBridge.collectionTask) {
                const response = await window.ShopeersErpDeliveryBridge.collectionTask({ action: 'list' });
                if (revision !== workspaceStateRevision) return;
                if ((!activeRun || force) && response?.ok && Array.isArray(response.tasks)) {
                    collectionTaskState = response.tasks.find(task => taskForThisPage(task) && !['stopped','completed','invalidated'].includes(task.status)) || null;
                    if (collectionTaskState) updateTaskStatus(collectionTaskState);
                }
            }
            const response = await window.ShopeersErpDeliveryBridge.collectionCheckpoint({ action: 'list' });
            if (revision !== workspaceStateRevision || activeRun && !force) return;
            resumableCheckpoint = response?.ok ? response.records?.[0] || null : null;
            renderPageContext();
        } catch { /* Offline collection remains available; no false saved claim. */ }
    }

    async function saveCheckpoint(run, state = 'pending', rotateDelivery = false) {
        if (!run.requestId) return;
        if (!run.requestSnapshot || !window.ShopeersErpDeliveryBridge?.collectionCheckpoint) throw new CostError('采集请求快照未保存', '请重新查询；当前结果不能自动回传。');
        try {
            const response = await window.ShopeersErpDeliveryBridge.collectionCheckpoint({ action: run.restartCheckpoint ? 'restart' : 'save', requireFresh: !run.resultDeliveryId && !run.restartCheckpoint, previousDeliveryId: run.previousDeliveryId, requestId: run.requestId, requestSnapshot: run.requestSnapshot, resultDeliveryId: run.resultDeliveryId, rotateDelivery, filters: run.filters, queryCapturedAt: run.queryCapturedAt, completedTargets: run.completedTargets || [], state });
            if (response?.ok && response.checkpoint) { run.resultDeliveryId = response.checkpoint.resultDeliveryId; run.restartCheckpoint = false; resumableCheckpoint = state === 'completed' ? null : response.checkpoint; checkpointMessage = ''; }
            else throw new CostError('采集请求快照未保存', response?.message || '请重新查询；当前结果不能自动回传。');
        } catch (error) {
            checkpointMessage = error.details || error.message || '检查点尚未保存；请重新查询';
            throw error instanceof CostError ? error : new CostError('采集请求快照未保存', checkpointMessage);
        }
    }

    async function resumeCollection(mode = 'cost', retryFailed = false) {
        if (typeof mode !== 'string') mode = 'cost';
        if (activeRun || taskStartPending || needsLogin()) return;
        if (collectionTaskState) {
            taskStartPending = true;
            try {
                const task = (await taskOperation({ action: 'control', taskId: collectionTaskState.taskId, control: 'request_resume', filters: collectionTaskState.filters, mode, retryFailed })).task;
                updateTaskStatus(task);
                if (task.status !== 'ready') return;
                capturedListUrl = buildUrl(LIST_PATH, task.filters, { preserveEmpty: true });
                capturedQueryCapturedAt = task.queryCapturedAt;
                await calculate(task.requestId, false, null, null, null, task);
            } catch (error) { showError(error); }
            finally { taskStartPending = false; }
            return;
        }
        if (!resumableCheckpoint) return;
        const pending = resumableCheckpoint;
        try {
            const response = await window.ShopeersErpDeliveryBridge.collectionCheckpoint({ action: 'restore', requestId: pending.requestId, filters: capturedListUrl ? parseCapturedFilters() : undefined });
            if (!response?.ok || !response.checkpoint) throw new CostError('未完成采集已失效', response?.message || '请回工作台重新发起采集。');
            const checkpoint = response.checkpoint;
            if (response.pendingDeliveryId) {
                taskStage = '送达中 · 重试已保留证据'; renderPageContext();
                const delivery = await window.ShopeersErpDeliveryBridge.retry(response.pendingDeliveryId);
                taskStage = delivery?.status === 'success' ? '已送达 · 待工作台采用' : '待送达 · 已保留';
                await refreshCheckpoint(); renderPageContext();
                return;
            }
            clearReadCaches();
            // Restore the exact captured defaults too. API reads omit blank
            // parameters, but stripping them here would change the bound query
            // on the first post-restart checkpoint save.
            capturedListUrl = buildUrl(LIST_PATH, checkpoint.filters, { preserveEmpty: true });
            capturedQueryCapturedAt = checkpoint.queryCapturedAt;
            checkpointMessage = '当前登录会话重新读取；原账号未验证';
            showToast(checkpointMessage);
            await calculate(checkpoint.requestId, false, null, null, checkpoint.resultDeliveryId);
        } catch (error) { resumableCheckpoint = null; showError(error); renderPageContext(); }
    }

    function getResultCache() {
        if (collectorRequestId) return null;
        try {
            const raw = window.localStorage.getItem('erpAssistantV8_' + RESULT_CACHE_KEY);
            if (!raw) return null;
            const entry = JSON.parse(raw);
            if (!entry || Date.now() - Number(entry.timestamp) > RESULT_CACHE_TTL || workspaceResetId && entry.workspaceResetId !== workspaceResetId) {
                window.localStorage.removeItem('erpAssistantV8_' + RESULT_CACHE_KEY);
                return null;
            }
            if (!Array.isArray(entry.results) || !entry.meta) return null;
            return entry;
        } catch {
            return null;
        }
    }

    function makeResultDeliveryId() {
        const random = globalThis.crypto?.randomUUID?.() || (Date.now() + '-' + Math.random().toString(16).slice(2));
        return 'ERP-RESULT-' + random;
    }

    function setResultCache(results, meta, warehouseEvidence, capturedUrl, resultDeliveryId, deliveryState = {}) {
        if (collectorRequestId) return;
        try {
            const queryCapturedAt = String(deliveryState.queryCapturedAt || deliveryState.registeredBefore || meta?.queryCapturedAt || meta?.registeredBefore || '').trim();
            window.localStorage.setItem('erpAssistantV8_' + RESULT_CACHE_KEY, JSON.stringify({
                timestamp: Date.now(),
                workspaceResetId,
                results,
                meta,
                warehouseEvidence,
                capturedUrl: capturedUrl || '',
                resultDeliveryId,
                createdAt: String(deliveryState.createdAt || '').trim() || new Date().toISOString(),
                queryCapturedAt,
                registeredBefore: queryCapturedAt,
                attemptsTotal: Math.max(0, Number(deliveryState.attemptsTotal || 0)),
                deliveryTerminal: Boolean(deliveryState.deliveryTerminal),
                importEnvelope: deliveryState.importEnvelope || null
            }));
        } catch {
            // Large result sets or disabled storage must not block核算。
        }
    }

    let lastImportEnvelope = null;
    function handleDeliveryStatus(detail = {}) {
        if (detail.resultDeliveryId) {
            const cached = getResultCache();
            if (cached && cached.resultDeliveryId === detail.resultDeliveryId) {
                if (detail.envelope) lastImportEnvelope = detail.envelope;
                setResultCache(cached.results, cached.meta, cached.warehouseEvidence, cached.capturedUrl, cached.resultDeliveryId, {
                    createdAt: detail.createdAt || cached.createdAt,
                    queryCapturedAt: detail.queryCapturedAt || detail.registeredBefore || cached.queryCapturedAt || cached.registeredBefore,
                    attemptsTotal: Math.max(Number(cached.attemptsTotal || 0), Number(detail.attemptsTotal || 0)),
                    deliveryTerminal: Boolean(cached.deliveryTerminal || detail.status === 'success' || detail.status === 'failed'),
                    importEnvelope: detail.envelope || cached.importEnvelope || null,
                });
            } else return;
        }
        const messages = {
            sending: '正在回传 Lworkstation 成本证据',
            success: '已送达 · 待工作台采用',
            cached: '回传暂未成功，已缓存等待有限补发',
            failed: '成本证据回传失败，后台保留待处理证据'
        };
        const message = detail.message || messages[detail.status];
        taskStage = detail.status === 'success' ? '已送达 · 待工作台采用' : detail.status === 'sending' ? '送达中' : detail.status === 'cached' ? '待送达 · 已保留' : '送达未完成';
        renderPageContext();
        if (message) showToast(message, detail.status === 'failed' ? 'error' : undefined);
    }

    function dispatchCostResults(results, meta, warehouseEvidence, resultDeliveryId, deliveryState = {}, run = null) {
        if (!Array.isArray(results)) return;
        if (!run?.requestId || !run.requestSnapshot || !run.resultDeliveryId) return false;
        const bridge = window.ShopeersErpDeliveryBridge;
        if (!bridge || typeof bridge.submit !== 'function') {
            console.warn(PREFIX, '隔离投递桥尚未就绪，本地预览、复制和 CSV 仍可使用。');
            return false;
        }
        const deliveryMeta = requestContextPolicy.deliverySourceMeta(meta);
        const queryCapturedAt = String(deliveryState.queryCapturedAt || deliveryState.registeredBefore || deliveryMeta.queryCapturedAt || deliveryMeta.registeredBefore || '').trim();
        handleDeliveryStatus({ status: 'sending', resultDeliveryId });
        void bridge.submit({
            results,
            meta: deliveryMeta,
            warehouseEvidence,
            resultDeliveryId,
            querySkcs: Array.isArray(deliveryMeta.querySkcs) ? deliveryMeta.querySkcs : [],
            createdAt: String(deliveryState.createdAt || '').trim(),
            queryCapturedAt,
            registeredBefore: queryCapturedAt
        }).then(async response => {
            handleDeliveryStatus(response);
            // The background owns ACK retirement/rotation. Refreshing UI state
            // must not rotate twice or turn a durable ACK into a failed delivery.
            await refreshCheckpoint(true);
            if (run && !run.costEvidenceComplete && response?.status === 'success') {
                taskStage = '待继续 · 采购或映射证据未齐';
            }
            renderPageContext();
        }, (error) => handleDeliveryStatus({
            status: 'cached',
            resultDeliveryId,
            message: error?.message || '隔离投递通道暂不可用，后台缓存会按上限补发。'
        }));
        return true;
    }

    function findNestedArray(value, depth = 0, visited = new Set()) {
        if (Array.isArray(value)) return value;
        if (!value || typeof value !== 'object' || depth > 4 || visited.has(value)) return null;
        visited.add(value);
        const keys = ['list', 'records', 'rows', 'items', 'data', 'result', 'skuList', 'skuInfoList', 'platformSkuList', 'purchaseOrders', 'details'];
        for (const key of keys) {
            const found = findNestedArray(value[key], depth + 1, visited);
            if (found) return found;
        }
        for (const child of Object.values(value)) {
            const found = findNestedArray(child, depth + 1, visited);
            if (found) return found;
        }
        return null;
    }

    function requireApiData(response, context) {
        if (!response || response.code !== 0) {
            const code = response && response.code !== undefined ? response.code : '缺失';
            const message = response && JSON.parse(resultPolicy.diagnosticResponse({ message: response.msg || response.message || '' })).message;
            throw Object.assign(new CostError(context + '接口异常', '业务状态码：' + code + (message ? '\n' + message : '') + '\nERP 返回：' + (response?.__erpDiagnostic || resultPolicy.diagnosticResponse(response))), { erpResponse: response?.__erpDiagnostic || resultPolicy.diagnosticResponse(response) });
        }
        if (!Array.isArray(response.data)) {
            throw new CostError(context + '数据格式异常', '接口 data 不是数组。');
        }
        return response.data;
    }

    function requireApiList(response, context) {
        if (!response || response.code !== 0) {
            const code = response && response.code !== undefined ? response.code : '缺失';
            const message = response && JSON.parse(resultPolicy.diagnosticResponse({ message: response.msg || response.message || '' })).message;
            throw Object.assign(new CostError(context + '接口异常', '业务状态码：' + code + (message ? '\n' + message : '') + '\nERP 返回：' + (response?.__erpDiagnostic || resultPolicy.diagnosticResponse(response))), { erpResponse: response?.__erpDiagnostic || resultPolicy.diagnosticResponse(response) });
        }
        const data = response.data;
        if (data == null || data === '' || (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0)) return [];
        const list = findNestedArray(data);
        if (list) return list;
        if (typeof data === 'object') {
            const keys = Object.keys(data).slice(0, 20).join(', ');
            throw new CostError(context + '数据格式异常', '接口 data 不是可识别的列表。响应字段：' + (keys || '无'));
        }
        throw new CostError(context + '数据格式异常', '接口 data 不是数组或列表对象。');
    }

    function requireMappingData(response, context) {
        if (!response || response.code !== 0) {
            const code = response && response.code !== undefined ? response.code : '缺失';
            const message = response && JSON.parse(resultPolicy.diagnosticResponse({ message: response.msg || response.message || '' })).message;
            throw Object.assign(new CostError(context + '接口异常', '业务状态码：' + code + (message ? '\n' + message : '') + '\nERP 返回：' + (response?.__erpDiagnostic || resultPolicy.diagnosticResponse(response))), { erpResponse: response?.__erpDiagnostic || resultPolicy.diagnosticResponse(response) });
        }
        const data = response.data;
        if (data == null || data === '' || (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0)) return [];
        const wrapped = findNestedArray(data);
        if (wrapped) return wrapped;
        if (data && typeof data === 'object') {
            const keys = Object.keys(data).slice(0, 20).join(', ');
            const platformSku = data.barcodeSkuid || data.barCodeSkuid || data.barCodeSkuId || data.barcodeSku || data.platformSku || data.platformSkuId || data.sku || data.skuId || data.sellerSku || data.skuCode;
            if (platformSku) return [data];
            throw new CostError(context + '数据格式异常', '未找到平台 SKU 列表或平台 SKU 字段。响应字段：' + (keys || '无'));
        }
        throw new CostError(context + '数据格式异常', '接口 data 为空或不是对象。');
    }

    async function mapConcurrent(items, limit, worker, run, onProgress) {
        const results = new Array(items.length);
        let cursor = 0;
        let completed = 0;
        let firstError = null;

        async function runner(laneIndex) {
            while (cursor < items.length && !firstError && !run.controller.signal.aborted) {
                const index = cursor++;
                try {
                    results[index] = await worker(items[index], index, laneIndex);
                    completed += 1;
                    if (onProgress) onProgress(completed, items.length);
                } catch (error) {
                    if (!firstError) {
                        firstError = error;
                        if (error.code !== 'ERP_COLLECTION_PAUSED') run.controller.abort(error);
                    }
                    throw error;
                }
            }
        }

        const workerCount = Math.max(1, Math.min(limit, items.length));
        try {
            const settled = await Promise.allSettled(Array.from({ length: workerCount }, (_, index) => runner(index)));
            if (firstError) throw firstError;
            if (settled.some(item => item.status === 'rejected')) throw settled.find(item => item.status === 'rejected').reason;
        } catch (error) {
            throw firstError || error;
        }
        if (run.controller.signal.aborted) throw run.controller.signal.reason || new DOMException('核算已取消', 'AbortError');
        return results;
    }

    function parseDateInfo(value) {
        return resultPolicy.purchaseDateInfo(value);
    }

    function selectCostRecords(records) {
        return records.slice(0, MAX_RECORDS);
    }

    function warningReasons(detail) {
        return Array.isArray(detail && detail.warningReasons)
            ? detail.warningReasons.filter(Boolean)
            : [];
    }

    function formatWarningReasons(reasons) {
        return (Array.isArray(reasons) ? reasons : [])
            .map((reason) => resultPolicy.costWarningLabel(reason))
            .filter(Boolean)
            .join('；');
    }

    function resultCostWarnings(result) {
        if (result && result.costWarnings) return result.costWarnings;
        return resultPolicy.summarizeCostWarnings(result && result.details);
    }

    function buildWarningMeta(results) {
        const summaries = (Array.isArray(results) ? results : []).map(resultCostWarnings);
        return {
            costWarningCount: summaries.reduce((sum, summary) => sum + Number(summary.count || 0), 0)
        };
    }

    function supplierName(record) {
        return String(record && (
            record.supplierName || record.supplier || record.supplierCompanyName || record.supplierFullName || record.supplierTitle
        ) || '').trim();
    }

    function supplierNameKey(value) {
        return String(value || '').normalize('NFKC').replace(/\s+/g, '').toLocaleUpperCase('zh-CN');
    }

    function resolveSupplier1688Links(detail, order) {
        const detailName = supplierName(detail);
        const orderName = supplierName(order);
        const name = detailName || orderName;
        if (!detail) return resultPolicy.extractSupplier1688Links(order, orderName);
        // An order can contain several products from one supplier. Product links
        // belong to this detail, never to another row found by supplier name.
        return resultPolicy.normalizeSupplier1688Links([
            { type: 'product', url: detail.productLink1688, supplierName: name },
            { type: 'product', url: detail.purchasingLink1688, supplierName: name },
            ...resultPolicy.extractSupplier1688Links(detail, name),
            ...(name && supplierNameKey(name) === supplierNameKey(orderName)
                ? resultPolicy.extractSupplier1688Links(order, orderName).filter(link => link.type === 'store') : []),
        ]);
    }

    function resolveSupplier1688Url(detail, order) {
        const name = supplierNameKey(supplierName(detail) || supplierName(order));
        const links = resolveSupplier1688Links(detail, order).filter(link => supplierNameKey(link.supplierName) === name);
        return links.find(link => link.type === 'product')?.url || '';
    }

    function withOrderContext(detail, order, purchaseOrderId) {
        const sameOrder = !detail.purchaseOrderId || String(detail.purchaseOrderId).trim() === String(purchaseOrderId).trim();
        return Object.assign({}, detail, {
            _purchaseOrderId: purchaseOrderId,
            _orderNo1688: String(order.purchaseOrderNo1688 || '').trim() || (sameOrder ? String(detail.purchaseOrderNo1688 || detail.order1688 || '').trim() : ''),
            _purchaseOrderNo: String(order.purchaseOrderNo || '').trim() || (sameOrder ? String(detail.purchaseOrderNo || '').trim() : ''),
            _supplierName: supplierName(detail) || supplierName(order),
            _supplier1688Url: resolveSupplier1688Url(detail, order),
            _supplier1688Links: resolveSupplier1688Links(detail, order),
            _orderStatusFields: resultPolicy.purchaseStatusFields(order),
        });
    }

    function normalizeMappings(data) {
        return resultPolicy.normalizeMappings(data);
    }

    function completeHistoryFilters(filters, warehouseSku = null) {
        const sku = String(warehouseSku || filters?.sku || '').trim();
        if (!sku) throw new CostError('采购历史缺少商品范围', '请先按目标 SKC 或仓库 SKU 查询；完整历史不会扫描全部公司商品。');
        // These are the field names observed in the ERP purchase query. Keep the
        // selected store, expand time/status restrictions, and bound pagination.
        return { ...filters, sku, queryRange: '0', createTimePeriod: '', orderNo: '', supplierName: '', organizationName: '', createdBy: '', warehouseId: '0', paymentType: '0', paymentStatus: '0', purchaseStatus: '',
            exceptionSheetStatus: '', tradeName: '', inTransitTime: '', exceptionHandlingStatus: '', emergencySign: '', purchasingPersonnel: '',
            accountName1688: '', storeAssociatedAccountName1688: '', suggestedPayment: '', orderType: '', buildType: '', mineableType: '', changePrice: '', adjacentToTheSameSupplier: '0', sort: '' };
    }

    async function fetchAllOrders(filters, run) {
        if (run.controller.signal.aborted) throw run.controller.signal.reason || new DOMException('核算已取消', 'AbortError');
        const snapshotKey = 'purchase_pages_v2_' + JSON.stringify([run.requestId || run.queryCapturedAt || '', run.ledgerPeriod || '', filters]);
        const complete = getCache(snapshotKey + ':complete');
        if (complete?.countMismatch === false && Array.isArray(complete.orders)) {
            run.onPurchaseOrders?.(complete.orders);
            run.onPurchasePage?.(complete.pageCount, complete.pageCount, '复用已读齐采购 · ' + complete.orders.length + ' 个订单');
            return complete;
        }
        run.onPurchasePage?.(0, null, '正在读取第 1 页 · 总页数待 ERP 返回');
        const capturedPageSize = Number(filters.limit);
        const fallbackPageSize = Number.isFinite(capturedPageSize) && capturedPageSize > 0 ? capturedPageSize : null;
        let pageSize = PREFERRED_PAGE_SIZE;
        let firstResponse;
        let usedFallback = false;
        try {
            firstResponse = await apiGetRetry(
                LIST_PATH,
                Object.assign({}, filters, { page: 1, limit: PREFERRED_PAGE_SIZE }),
                run.controller.signal,
                '采购列表第 1 页'
            );
        } catch (error) {
            if (run.controller.signal.aborted || !fallbackPageSize || fallbackPageSize === PREFERRED_PAGE_SIZE || !/HTTP 400|HTTP 422/.test(error.details || '')) throw error;
            usedFallback = true;
            pageSize = fallbackPageSize;
            firstResponse = await apiGetRetry(
                LIST_PATH,
                Object.assign({}, filters, { page: 1, limit: fallbackPageSize }),
                run.controller.signal,
                '采购列表第 1 页（回退页大小 ' + fallbackPageSize + '）'
            );
        }
        const firstPage = requireApiList(firstResponse, '采购列表第 1 页');
        const rawCount = firstResponse.count ?? firstResponse.total ?? firstResponse.totalCount;
        const reportedCount = rawCount == null || rawCount === '' ? NaN : Number(rawCount);
        if (rawCount != null && rawCount !== '' && (!Number.isInteger(reportedCount) || reportedCount < 0)) throw new CostError('采购列表总数无效', '请重试ERP查询，不能以异常总数判定读取完整。');
        const hasReportedCount = Number.isFinite(reportedCount) && reportedCount >= 0;
        const rowsPerPage = firstPage.length || pageSize;
        const reportedPageCount = hasReportedCount ? Math.max(1, Math.ceil(reportedCount / rowsPerPage)) : null;
        const allOrders = [];
        const uniqueOrders = new Map();
        let page = 1;
        let terminalPage = false;
        let completedPageCount = 0;
        const pageRowCounts = [];
        const firstFingerprint = JSON.stringify(firstResponse);
        const previous = getCache(snapshotKey);
        const cacheRevision = previous?.firstFingerprint === firstFingerprint ? previous.revision : String(Date.now());
        setCache(snapshotKey, { firstFingerprint, revision: cacheRevision });
        while (true) {
            if (run.controller.signal.aborted) throw run.controller.signal.reason || new DOMException('核算已取消', 'AbortError');
            // A matching first page proves nothing about a changed later page.
            // Partial targets always re-read every page before becoming complete.
            const pageResponse = page === 1 ? firstResponse : await apiGetRetry(
                LIST_PATH,
                Object.assign({}, filters, { page, limit: pageSize }),
                run.controller.signal,
                '采购列表第 ' + page + ' 页'
            );
            const pageData = requireApiList(pageResponse, '采购列表第 ' + page + ' 页');
            const currentCount = Number(pageResponse.count ?? pageResponse.total ?? pageResponse.totalCount);
            if (hasReportedCount && currentCount !== reportedCount) throw new CostError('采购列表数量已变化', '请重新查询后重试；未完成结果不会覆盖已有成本。');
            if (pageData.length === 0) {
                run.onPurchasePage?.(page, reportedPageCount, '已读 ' + uniqueOrders.size + ' 个订单');
                if (!hasReportedCount || uniqueOrders.size === reportedCount) setCache(snapshotKey + ':' + cacheRevision + ':' + page, pageResponse);
                terminalPage = true;
                break;
            }
            pageRowCounts.push(pageData.length);
            let pageAdded = 0;
            pageData.forEach((order) => {
                const id = String(order && order.purchaseOrderId || '').trim();
                if (!id) throw new CostError('采购列表缺少订单 ID', '第 ' + page + ' 页存在没有 purchaseOrderId 的记录。');
                if (!uniqueOrders.has(id)) {
                    uniqueOrders.set(id, order);
                    allOrders.push(order);
                    pageAdded += 1;
                }
            });
            if (page > 1 && pageAdded === 0) {
                throw new CostError('采购列表分页未前进', '第 ' + page + ' 页与上一页返回了相同订单，分页参数可能未生效。');
            }
            if (hasReportedCount && uniqueOrders.size > reportedCount) throw new CostError('采购列表数量不一致', '返回订单超过接口声明总数，请重新查询；不能将变化中的记录作为完整证据。');
            setCache(snapshotKey + ':' + cacheRevision + ':' + page, pageResponse);
            run.onPurchaseOrders?.(pageData);
            completedPageCount = page;
            run.onPurchasePage?.(page, reportedPageCount, '已读 ' + uniqueOrders.size + ' 个订单');
            if (hasReportedCount && uniqueOrders.size >= reportedCount) {
                terminalPage = true;
                break;
            }
            page += 1;
        }
        const completed = {
            orders: allOrders,
            pageCount: completedPageCount,
            reportedCount: hasReportedCount ? reportedCount : null,
            countMismatch: hasReportedCount && uniqueOrders.size !== reportedCount,
            pageSize,
            pageSizeFallback: usedFallback,
            firstPageRowCount: pageRowCounts[0] || 0,
            maxReturnedPerPage: pageRowCounts.length > 0 ? Math.max(...pageRowCounts) : 0,
            pageRowCounts
        };
        if (!completed.countMismatch) setCache(snapshotKey + ':complete', completed);
        return completed;
    }

    function isCancelledOrder(order) {
        return resultPolicy.cancelledPurchase(Object.fromEntries(Object.entries(order || {}).filter(([key]) => /(status|state|状态)/i.test(key))));
    }

    async function readOrderDetails(order, run) {
        const id = String(order.purchaseOrderId || '').trim();
        const cacheKey = 'detail_' + id;
        const cached = getCache(cacheKey);
        if (Array.isArray(cached)) return cached.map(detail => withOrderContext(detail, order, id));
        run.detailReadPromises ??= new Map();
        if (!run.detailReadPromises.has(id)) {
            const reading = (async () => {
                const response = await apiGetRetry(DETAIL_PATH, { purchaseOrderId: id, supplierId: order.supplierId || '' }, run.controller.signal,
                    '采购单 ' + (order.purchaseOrderNo || order.purchaseOrderNo1688 || id) + ' 明细');
                const data = requireApiList(response, '采购单 ' + (order.purchaseOrderNo || id) + ' 明细');
                setCache(cacheKey, data);
                return data;
            })();
            run.detailReadPromises.set(id, reading);
            void reading.catch(() => {}); // Pagination can fail before the final drain.
        }
        return (await run.detailReadPromises.get(id)).map(detail => withOrderContext(detail, order, id));
    }

    function prefetchPurchaseDetails(run) {
        const queued = [], seen = new Set();
        const controller = run.controller;
        let active = 0, closed = false;
        const pump = () => {
            // Four lanes remain available for ordered list pagination. The final
            // detail drain uses the whole adaptive pool after all lists verify.
            while (!closed && !controller.signal.aborted && active < Math.max(1, requestLimit - 4) && queued.length) {
                const order = queued.shift(); active += 1;
                void readOrderDetails(order, run).catch(error => {
                    if (['ERP_LOGIN_REQUIRED', 'ERP_COLLECTION_PAUSED', 'ERP_SERVICE_UNAVAILABLE', 'ERP_PERMISSION_REQUIRED'].includes(error.code)) controller.abort(error);
                }).finally(() => { active -= 1; pump(); });
            }
        };
        return { enqueue(orders) {
            for (const order of orders) {
                const id = String(order.purchaseOrderId || '').trim();
                if (!id || seen.has(id) || isCancelledOrder(order)) continue;
                seen.add(id); queued.push(order);
            }
            pump();
        }, close() { closed = true; queued.length = 0; } };
    }

    async function fetchAllDetails(orders, run) {
        const orderStatusValues = (order) => {
            const values = [
                order && order.purchaseStatus,
                order && order.paymentStatus,
                order && order.payStatus,
                order && order.orderStatus,
                order && order.order1688Status,
                order && order.orderStatus1688,
                order && order.purchaseOrderStatus,
                order && order.status
            ];
            Object.keys(order || {}).forEach((key) => {
                if (/(status|state|状态)/i.test(key)) values.push(order[key]);
            });
            return [...new Set(values.map((value) => String(value || '').normalize('NFKC').trim()).filter(Boolean))];
        };
        const validOrders = orders.filter((order) => !isCancelledOrder(order));
        const excludedOrders = orders.filter(isCancelledOrder).map((order) => ({
            recordId: 'excluded-order:' + String(order && order.purchaseOrderId || '').trim(),
            purchaseOrderId: String(order && order.purchaseOrderId || '').trim(),
            purchaseOrderNo: String(order && order.purchaseOrderNo || '').trim(),
            order1688: String(order && order.purchaseOrderNo1688 || '').trim(),
            warehouseSku: String(order && (order.itemId || order.warehouseSku || order.skuCode || order.sku) || '').trim(),
            supplierName: supplierName(order),
            supplier1688Url: resolveSupplier1688Url(null, order),
            statusValues: orderStatusValues(order),
            statusFields: resultPolicy.purchaseStatusFields(order),
            eligible: false,
            exclusionReasons: ['cancelled_or_closed']
        }));
        if (!run.catalogPhase) beginReadProgress(run, '采购明细', validOrders.length, '个订单');
        const failedOrders = [];

        const detailGroups = await mapConcurrent(
            validOrders,
            MAX_CONCURRENT_DETAIL,
            async (order, index, lane) => {
                const id = String(order.purchaseOrderId || '').trim();
                if (!run.catalogPhase) setReadLane(run, lane, { title: '采购单 ' + (order.purchaseOrderNo || id) });
                try {
                    return await readOrderDetails(order, run);
                } catch (error) {
                    if (run.controller.signal.aborted || ['ERP_LOGIN_REQUIRED', 'ERP_COLLECTION_PAUSED', 'ERP_SERVICE_UNAVAILABLE', 'ERP_PERMISSION_REQUIRED'].includes(error.code)) throw error;
                    failedOrders.push({ id, no: order.purchaseOrderNo || order.purchaseOrderNo1688 || id, stage: '采购明细读取', message: (error.message || String(error)) + (error.details ? '：' + error.details.split('\nERP 返回：')[0] : ''), erpResponse: error.erpResponse || '' });
                    return [];
                } finally {
                    if (!run.catalogPhase) run.readProgress.lanes.delete(lane);
                }
            },
            run,
            (completed, total) => {
                if (!run.catalogPhase) {
                    run.readProgress.completed = completed;
                    run.readProgress.failures = failedOrders.length;
                    setLoading('采购明细', '');
                }
            }
        );

        return {
            details: detailGroups.flat(),
            validOrderCount: validOrders.length,
            skippedOrderCount: orders.length - validOrders.length,
            skippedCancelledOrderCount: orders.length - validOrders.length,
            excludedOrders,
            failedOrders
        };
    }

    function aggregateDetails(details, { allowEmpty = false } = {}) {
        const buckets = new Map();
        const excludedDetails = [];
        let skippedInvalid = 0;

        details.forEach((detail, detailIndex) => {
            const warehouseSku = String(detail && detail.itemId || '').trim();
            const date = parseDateInfo(detail && detail.creationTime);
            const qty = Number(detail?.purchaseQuantity);
            const amounts = resultPolicy.purchaseAmounts(detail);
            const unitPrice = amounts.unitPrice;
            const purchaseCatalog = resultPolicy.purchaseCatalogFromDetail(detail);
            const evidenceBase = {
                recordId: String(detail.detailId || detail.purchaseOrderDetailId || detail.id || ((detail._purchaseOrderId || detail.purchaseOrderId || 'order') + ':' + detailIndex)).trim(),
                warehouseSku,
                name: String(detail.tradeName || '').trim(),
                imageUrl: resultPolicy.purchaseImageUrl(detail),
                attribute: resultPolicy.catalogText(detail.attribute),
                ...(purchaseCatalog ? { purchaseCatalog } : {}),
                quantity: Number.isFinite(qty) ? qty : null,
                unitPrice: Number.isFinite(unitPrice) ? unitPrice : null,
                ...amounts,
                purchaseDate: date ? date.text : String(detail && detail.creationTime || '').trim(),
                order1688: String(detail._orderNo1688 || '').trim(),
                purchaseOrderNo: String(detail._purchaseOrderNo || '').trim(),
                purchaseOrderId: String(detail._purchaseOrderId || detail.purchaseOrderId || '').trim(),
                supplierName: String(detail._supplierName || supplierName(detail) || '').trim(),
                supplier1688Url: String(detail._supplier1688Url || resolveSupplier1688Url(detail, null) || '').trim(),
                supplier1688Links: resultPolicy.normalizeSupplier1688Links(detail._supplier1688Links || resolveSupplier1688Links(detail, null)),
                statusFields: { ...detail._orderStatusFields, ...resultPolicy.purchaseStatusFields(detail) },
                eligible: false,
                selectedForPreview: false,
                exclusionReasons: []
            };
            if (resultPolicy.cancelledPurchase(evidenceBase.statusFields)) {
                excludedDetails.push(Object.assign({}, evidenceBase, { exclusionReasons: ['cancelled_or_closed'] }));
                return;
            }
            if (!warehouseSku || !date || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
                skippedInvalid += 1;
                excludedDetails.push(Object.assign({}, evidenceBase, { exclusionReasons: ['invalid_purchase_detail'] }));
                return;
            }
            if (!buckets.has(warehouseSku)) buckets.set(warehouseSku, []);
            buckets.get(warehouseSku).push({
                recordId: evidenceBase.recordId,
                warehouseSku,
                name: evidenceBase.name,
                imageUrl: evidenceBase.imageUrl,
                attribute: evidenceBase.attribute,
                ...(purchaseCatalog ? { purchaseCatalog } : {}),
                qty,
                unitPrice,
                ...amounts,
                date: date.text,
                dateValue: date.dateValue,
                timestamp: date.timestamp,
                order1688: evidenceBase.order1688,
                purchaseOrderNo: evidenceBase.purchaseOrderNo,
                purchaseOrderId: evidenceBase.purchaseOrderId,
                supplierName: evidenceBase.supplierName,
                supplier1688Url: evidenceBase.supplier1688Url,
                supplier1688Links: evidenceBase.supplier1688Links,
                statusFields: evidenceBase.statusFields
            });
        });

        if (buckets.size === 0 && !allowEmpty) {
            throw new CostError(
                '没有可用的采购明细',
                '无日期、无 SKU、数量不大于 0 或采购总价无效的记录不参与预览；账本月末截止范围待工作台筛选。'
            );
        }

        const results = [];
        const warehouses = [];
        buckets.forEach((records, warehouseSku) => {
            records.sort((a, b) => {
                if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
                return b.purchaseOrderId.localeCompare(a.purchaseOrderId, 'zh-CN', { numeric: true });
            });

            const annotatedRecords = resultPolicy.annotateCostWarnings(records);
            const selected = selectCostRecords(annotatedRecords);
            const selectedRecords = new Set(selected);
            const totals = resultPolicy.purchaseTotals(selected);
            const newest = selected[0];
            const oldest = selected[selected.length - 1];
            const sourceTypes = new Set(selected.map((record) => record.order1688 ? '1688' : '采购单'));
            const sourceType = sourceTypes.size > 1 ? '混合采购' : [...sourceTypes][0];
            const costWarnings = resultPolicy.summarizeCostWarnings(selected);

            warehouses.push({
                warehouseSku,
                evidenceComplete: true,
                purchaseRecords: annotatedRecords.map((record) => ({
                    recordId: record.recordId,
                    warehouseSku: record.warehouseSku,
                    productName: record.name,
                    imageUrl: record.imageUrl,
                    attribute: record.attribute,
                    ...(Object.hasOwn(record, 'purchaseCatalog') ? { purchaseCatalog: record.purchaseCatalog } : {}),
                    quantity: record.qty,
                    unitPrice: record.unitPrice,
                    totalPrice: record.totalPrice,
                    amountBasis: record.amountBasis,
                    purchaseUnitPrice: record.purchaseUnitPrice,
                    serviceUnitPrice: record.serviceUnitPrice,
                    purchaseDate: record.date,
                    order1688: record.order1688,
                    purchaseOrderNo: record.purchaseOrderNo,
                    purchaseOrderId: record.purchaseOrderId,
                    supplierName: record.supplierName,
                    supplier1688Url: record.supplier1688Url,
                    supplier1688Links: record.supplier1688Links,
                    statusFields: record.statusFields,
                    eligible: true,
                    selectedForPreview: selectedRecords.has(record),
                    exclusionReasons: [],
                    warningReasons: record.warningReasons
                }))
            });

            results.push({
                warehouseSku,
                name: newest.name || records[0].name || '',
                imageUrl: newest.imageUrl || '',
                attribute: newest.attribute || '',
                ...(Object.hasOwn(newest, 'purchaseCatalog') ? { purchaseCatalog: newest.purchaseCatalog } : {}),
                mappings: [],
                catalogMappings: [],
                sourceType,
                orderNumber: newest.order1688 || newest.purchaseOrderNo || '',
                calcTimes: selected.length,
                dateRange: newest.date === oldest.date ? newest.date : oldest.date + ' ~ ' + newest.date,
                ...totals,
                proposedUnitCost: totals.unitCost,
                latestTimestamp: newest.timestamp,
                supplierName: newest.supplierName || '',
                supplier1688Url: newest.supplier1688Url || '',
                supplier1688Links: resultPolicy.normalizeSupplier1688Links(selected.flatMap(record => record.supplier1688Links || [])),
                selectedRecordIds: [...new Set(selected.map((record) => record.recordId))],
                costWarnings,
                costWarningCount: costWarnings.count,
                details: selected.map((record) => ({
                    recordId: record.recordId,
                    date: record.date,
                    orderNumber: record.order1688 || record.purchaseOrderNo || '',
                    sourceType: record.order1688 ? '1688' : '采购单',
                    qty: record.qty,
                    price: String(record.totalPrice),
                    unitPrice: record.unitPrice.toFixed(4),
                    warningReasons: record.warningReasons,
                    supplierName: record.supplierName,
                    supplier1688Url: record.supplier1688Url,
                    supplier1688Links: record.supplier1688Links,
                }))
            });
        });

        results.sort((a, b) => a.warehouseSku.localeCompare(b.warehouseSku, 'zh-CN', { numeric: true }));
        return {
            results,
            skippedInvalid,
            warehouseEvidence: {
                formatVersion: 1,
                warehouses,
                excludedDetails
            }
        };
    }

    async function readWarehouseEvidence(warehouseSku, run) {
        if (!run.filters) return { warehouseSku, purchaseRecords: [], excludedRecords: [], sourceWarnings: ['captured_purchase_scope_missing'], evidenceComplete: false };
        if (!run.purchaseEvidencePromises) run.purchaseEvidencePromises = new Map();
        const key = resultPolicy.canonical(warehouseSku);
        if (!run.purchaseEvidencePromises.has(key)) run.purchaseEvidencePromises.set(key, (async () => {
            const orders = await fetchAllOrders(completeHistoryFilters(run.filters, warehouseSku), run);
            const details = await fetchAllDetails(orders.orders, run);
            return { aggregate: aggregateDetails(details.details, { allowEmpty: true }), orders, details };
        })());
        const { aggregate, orders, details } = await run.purchaseEvidencePromises.get(key);
        const matches = item => resultPolicy.canonical(item?.warehouseSku) === resultPolicy.canonical(warehouseSku);
        const existing = aggregate.warehouseEvidence.warehouses.find(matches);
        const sourceWarnings = [...(orders.countMismatch ? ['purchase_count_mismatch'] : []), ...details.failedOrders.map(item => 'detail_failure:' + item.id)];
        return { warehouseSku, purchaseRecords: existing?.purchaseRecords || [], excludedRecords: [...aggregate.warehouseEvidence.excludedDetails.filter(matches), ...details.excludedOrders.map(order => ({ ...order, warehouseSku }))], sourceWarnings, evidenceComplete: !sourceWarnings.length };
    }

    async function supplementCatalog() {
        if (activeRun || !isPurchasePage() || needsLogin() || !catalogCollector) return;
        const requestId = catalogAction?.requestId;
        clearReadCaches();
        const run = { controller: new AbortController(), cancelledByUser: false, filters: capturedListUrl ? parseCapturedFilters() : null };
        activeRun = run;
        renderPageContext();
        hideError();
        try {
            const bridge = window.ShopeersErpDeliveryBridge;
            const context = (await requestContextPolicy.settleRequestContext(bridge.catalogContext({ requestId }), 5000)).context;
            if (!context?.ok || !context.request) throw new CostError('资料请求未关联', context?.message || '请先在工作台登记补充资料请求。');
            if (context.request.catalogProgress?.state === 'complete') {
                catalogAction = { requestId: context.request.requestId, state: 'complete', missingGroups: [] };
                showToast('商品资料已齐全，无需重复补取');
                return;
            }
            run.requestId = context.request.requestId;
            run.ledgerPeriod = context.request.ledgerPeriod;
            run.expectedSkus = context.request.expectedSkus;
            run.catalogPhase = true;
            setLoading('正在补充 ERP 资料', context.request.platformSkcs.join(' / '));
            const state = await catalogCollector.collect(context.request.platformSkcs, run);
            if (run.controller.signal.aborted) return;
            const response = await bridge.submitCatalog({ requestId: context.request.requestId, querySkcs: context.request.platformSkcs, platformScopePolicy: 'ledger_platform_pair', results: state.results, warehouseEvidence: state.warehouseEvidence, catalogCoverage: state.coverage, resultDeliveryId: makeResultDeliveryId(), createdAt: new Date().toISOString() });
            await refreshCatalogAction({ requestId: context.request.requestId });
            showToast(response?.status === 'success' ? (state.coverage.purchaseEvidence.state === 'complete' ? '资料已送达本机收件服务' : '可用资料已送达，采购证据尚未读齐；再次补充时重新核验') : response?.retained ? '资料已由扩展后台保留，等待持久收件确认' : '资料尚未确认送达，请重试补充资料', response?.status === 'failed' ? 'error' : undefined);
        } catch (error) {
            if (!run.cancelledByUser) showError(error instanceof CostError ? error : new CostError('补充 ERP 资料失败', error?.message || String(error)));
        } finally {
            if (activeRun === run) activeRun = null;
            hideLoading();
            renderPageContext();
        }
    }

    async function fetchMappings(results, run, refreshWarehouses = new Set()) {
        if (!catalogCollector) throw new CostError('资料模块未加载', '请重新安装完整 ERP Assistant 扩展。');
        const failedMappings = [];
        beginReadProgress(run, '平台 SKU 映射', results.length, '个仓库 SKU');
        await mapConcurrent(results, MAX_CONCURRENT_SKU, async (result, index, lane) => {
            setReadLane(run, lane, { title: result.warehouseSku });
            try {
                const state = await catalogCollector.mappings(result.warehouseSku, run, refreshWarehouses.has(resultPolicy.canonical(result.warehouseSku)));
                result.mappingDiagnostic = state.erpResponse || '';
                result.mappings = state.mappings;
                result.catalogMappings = state.catalogMappings;
                const conflicts = resultPolicy.platformMappingConflicts([result], run.expectedSkus, run.querySkcs, run.platformTargets);
                result.catalogMappingsComplete = state.complete && !conflicts.length;
                if (!result.catalogMappingsComplete && resultPolicy.filterCatalogByPlatformScope([result], run.expectedSkus, run.querySkcs, run.platformTargets).results.length) failedMappings.push({ warehouseSku: result.warehouseSku, stage: '平台 SKU 映射', message: [...state.reasons, ...conflicts].join(';'), erpResponse: state.erpResponse || '' });
            } finally { run.readProgress.lanes.delete(lane); }
        }, run, completed => {
            run.readProgress.completed = completed;
            run.readProgress.failures = failedMappings.length;
            setLoading('平台 SKU 映射', '');
        });
        return { failedMappings };
    }


    async function runCalculation(filters, run) {
        if (run.batchSourceMode === 'legacy') {
            const state = await runLegacyCalculation(filters, run);
            Object.assign(state.meta, { collectionMethod: 'legacy', bulkFallbackCount: 1, bulkFallbackReason: run.batchFallbackReason || 'bulk_source_unavailable' });
            return state;
        }
        const module = window.ShopeersErpBulkPurchase;
        if (!module || !window.XLSX) {
            if (run.task?.costFlow === 'task' && run.batchSkcs?.length > 1) {
                throw Object.assign(new CostError('批量读取器暂不可用，正在转为原方式'), { code: 'ERP_BULK_FALLBACK', reason: 'workbook_reader_unavailable' });
            }
            return runLegacyCalculation(filters, run);
        }
        const startedAt = Date.now();
        const preview = run.previewContext || await readPreviewContext(extractQuerySkcs(filters), run.queryCapturedAt);
        const context = { ...preview, expectedSkus: preview.expectedSkus || run.task?.expectedSkus || run.task?.requestSnapshot?.expectedSkus };
        if (!context.ledgerPeriod || !context.expectedSkus?.length) return runLegacyCalculation(filters, run);
        const querySkcs = (run.batchSkcs || context.platformSkcs || extractQuerySkcs(filters)).map(item => String(item?.platformSkc ?? item).trim());
        if (!querySkcs.length || querySkcs.some(value => !value)) throw new CostError('核算目标格式无效');
        Object.assign(run, { requestId: context.requestId, requestSnapshot: context.requestSnapshot, ledgerPeriod: context.ledgerPeriod,
            expectedSkus: context.expectedSkus, querySkcs, detailReadPromises: new Map(), completedTargets: [] });
        if (run.expectedRequestId && run.requestId !== run.expectedRequestId) throw new CostError('原采集请求已变化');
        run.readMetrics = { requestCount: 0, requestRetryCount: 0, requestErrorCount: 0, rateLimitCount: 0, peakRequestConcurrency: 0, requestDurationMs: 0 };
        run.controller.signal.readMetrics = run.readMetrics;
        if (!bulkPurchaseCollector) bulkPurchaseCollector = module.create({ policy: resultPolicy,
            requestExport: (query, owner) => {
                owner.readMetrics.bulkExportCount = (owner.readMetrics.bulkExportCount || 0) + 1;
                return apiGetRetry(module.EXPORT_PATH, query, owner.controller.signal, '后台批量采购导出', { workbook: true });
            },
            requestList: (query, owner) => apiGetRetry(LIST_PATH, query, owner.controller.signal, '采购范围核验'),
            readMappings: (warehouse, owner) => catalogCollector.mappings(warehouse, owner, true),
            readDetails: readOrderDetails, aggregate: aggregateDetails,
            hash: async buffer => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))].map(value => value.toString(16).padStart(2, '0')).join(''),
            onProgress: setLoading,
        });
        if (!run.task) { bulkPurchaseCollector.clear(); clearReadCaches(); await saveCheckpoint(run); }
        try {
            const state = await bulkPurchaseCollector.collect(completeHistoryFilters(filters), run, { ...context, platformSkcs: context.platformSkcs || querySkcs });
            run.completedTargets = querySkcs;
            state.meta = { ...state.meta, ...run.readMetrics, ...buildWarningMeta(state.results), filters,
                queryCapturedAt: run.queryCapturedAt, registeredBefore: run.queryCapturedAt,
                extensionVersion: EXTENSION_VERSION, durationMs: Date.now() - startedAt,
                ledgerMonthCutoffStatus: 'applied', previewScope: 'ledger_month' };
            return state;
        } catch (error) {
            if (run.controller.signal.aborted || run.pauseRequested || module.interrupted(error)) throw error;
            if (run.task?.costFlow === 'task' && querySkcs.length > 1) {
                throw Object.assign(error, { code: 'ERP_BULK_FALLBACK', readMetrics: { ...run.readMetrics, ...error.bulkMetrics, durationMs: Date.now() - startedAt } });
            }
            const attempted = { ...run.readMetrics, ...error.bulkMetrics };
            setLoading('正在补查采购成本', '当前范围需要核验，改用原读取方式');
            const state = await runLegacyCalculation(filters, run);
            addCollectionMetrics(state.meta, attempted);
            Object.assign(state.meta, { collectionMethod: 'legacy', bulkFallbackCount: 1,
                ...(error.workbookLimit ? { workbookLimit: error.workbookLimit } : {}),
                bulkFallbackReason: /^[a-z_]{1,80}$/.test(error.reason || '') ? error.reason : 'bulk_source_unavailable', durationMs: Date.now() - startedAt });
            return state;
        }
    }

    async function runLegacyCalculation(filters, run) {
        const startedAt = Date.now();
        run.detailReadPromises = new Map();
        run.readMetrics = { requestCount: 0, requestRetryCount: 0, requestErrorCount: 0, rateLimitCount: 0, peakRequestConcurrency: 0, requestDurationMs: 0 };
        run.controller.signal.readMetrics = run.readMetrics;
        const capturedSkcs = extractQuerySkcs(filters);
        const previewContext = run.previewContext || await readPreviewContext(capturedSkcs, run.queryCapturedAt);
        // Inbox identities are { platformSkc, canonicalPlatformSkc } objects.
        // Canonical keys bind scope; ERP queries must use the original identifier.
        const querySkcs = (run.batchSkcs || (Array.isArray(previewContext.platformSkcs) && previewContext.platformSkcs.length ? previewContext.platformSkcs : capturedSkcs)).map((target) => {
            const value = target && typeof target === 'object' ? target.platformSkc : target;
            if (typeof value !== 'string' || !value.trim()) throw new CostError('核算目标格式无效', '平台 SKC 缺少可查询的标识，请返回工作台重新查询。');
            return value.trim();
        });
        run.requestId = previewContext.requestId;
        run.requestSnapshot = previewContext.requestSnapshot;
        run.ledgerPeriod = previewContext.ledgerPeriod;
        run.expectedSkus = previewContext.expectedSkus || run.task?.expectedSkus || run.task?.requestSnapshot?.expectedSkus;
        run.querySkcs = querySkcs;
        run.platformTargets = resultPolicy.platformScope(run.expectedSkus, querySkcs);
        if (run.expectedRequestId && run.requestId !== run.expectedRequestId) throw new CostError('原采集请求已变化', '请重新查询；不能将原任务恢复到其他请求。');
        // A page remaining open is not proof of the same signed-in account or
        // unchanged history. Every new attempt starts from authoritative reads.
        if (!run.task) clearReadCaches();
        run.completedTargets = [];
        if (!run.task) await saveCheckpoint(run);
        const historyFilters = completeHistoryFilters(filters);
        let directoryState = await catalogCollector.directory(querySkcs, run);
        let mappingState = await fetchMappings(directoryState.results, run);
        let scopedState = resultPolicy.filterCatalogByPlatformScope(directoryState.results, run.expectedSkus, querySkcs, run.platformTargets);
        let missingTargets = resultPolicy.missingPlatformTargets(scopedState.results, run.expectedSkus, querySkcs, run.platformTargets);
        const retrySkcs = [...new Set([...(directoryState.failures || []).map(item => item.platformSkc), ...missingTargets.map(item => item.platformSkc),
            ...directoryState.targets.filter(target => target.warehouseSkus.some(sku => mappingState.failedMappings.some(failure => resultPolicy.canonical(failure.warehouseSku) === resultPolicy.canonical(sku)))).map(target => target.platformSkc)])];
        if (retrySkcs.length) {
            setLoading('正在复核未读齐的档案与映射', '仅复核 ' + retrySkcs.length + ' 个目标 SKC，最多一次；已完成目标保持');
            await wait(500, run.controller.signal);
            directoryState = await catalogCollector.directory(querySkcs, run, { refreshSkcs: retrySkcs });
            const refreshScope = new Set(retrySkcs.map(resultPolicy.canonical));
            const refreshWarehouses = new Set(directoryState.targets.filter(target => refreshScope.has(resultPolicy.canonical(target.platformSkc))).flatMap(target => target.warehouseSkus.map(resultPolicy.canonical)));
            mappingState = await fetchMappings(directoryState.results, run, refreshWarehouses);
            scopedState = resultPolicy.filterCatalogByPlatformScope(directoryState.results, run.expectedSkus, querySkcs, run.platformTargets);
            missingTargets = resultPolicy.missingPlatformTargets(scopedState.results, run.expectedSkus, querySkcs, run.platformTargets);
        }
        const originalWarehouses = new Set(directoryState.results.map(result => resultPolicy.canonical(result.warehouseSku)));
        const skuLookupCount = missingTargets.length;
        if (missingTargets.length) {
            setLoading('按缺失平台 SKU 精确核对档案', '只查询未匹配规格；仍需完整 SKU/SKC/仓库关系确认');
            const lookup = await catalogCollector.directory(missingTargets.map(target => target.platformSku), run, { targetType: 'sku' });
            const lookupMappingState = await fetchMappings(lookup.results, run);
            directoryState = { ...directoryState, results: [...new Map([...directoryState.results, ...lookup.results].map(result => [resultPolicy.canonical(result.warehouseSku), result])).values()],
                complete: directoryState.complete && lookup.complete, failures: [...directoryState.failures, ...lookup.failures] };
            mappingState.failedMappings.push(...lookupMappingState.failedMappings);
            scopedState = resultPolicy.filterCatalogByPlatformScope(directoryState.results, run.expectedSkus, querySkcs, run.platformTargets);
            missingTargets = resultPolicy.missingPlatformTargets(scopedState.results, run.expectedSkus, querySkcs, run.platformTargets);
            missingTargets = missingTargets.map(target => {
                const state = lookup.targets.find(item => resultPolicy.canonical(item.platformSku) === resultPolicy.canonical(target.platformSku));
                return { ...target, stage: '平台 SKU 精确查询', erpResponse: lookup.results.find(result => state?.warehouseSkus.some(sku => resultPolicy.canonical(sku) === resultPolicy.canonical(result.warehouseSku)))?.mappingDiagnostic || state?.erpResponse || '', reason: !state?.complete ? 'sku_directory_incomplete' : !state.warehouseSkus.length ? 'sku_directory_empty' : 'sku_pair_not_confirmed',
                    message: !state?.complete ? '平台 SKU 精确查询未完整返回，尚不能确认仓库映射' : !state.warehouseSkus.length
                        ? '平台 SKU 精确查询没有返回仓库档案，请核对 ERP 当前关联' : '已查到 SKU 档案，但未返回一致的 SKU/SKC/仓库映射，请核对 ERP 当前关联' };
            });
        }
        mappingState.failedMappings.push(...missingTargets);
        const scopedWarehouseSkus = new Set(scopedState.results.map(result => resultPolicy.canonical(result.warehouseSku)));
        const historicalTargets = resultPolicy.historicalWarehouseTargets(missingTargets,
            run.task?.requestSnapshot?.historyMappings ?? previewContext.historyMappings, run.expectedSkus);
        const historicalWarehouses = [...new Set(historicalTargets.map(target => target.warehouseSku))]
            .filter(warehouse => !scopedWarehouseSkus.has(resultPolicy.canonical(warehouse)));
        if (!scopedWarehouseSkus.size && !historicalWarehouses.length) throw new CostError('目标平台规格未取得映射', missingTargets.map(target => target.platformSkc + ' / ' + target.platformSku + '：' + target.message + (target.erpResponse ? '\nERP 返回：' + target.erpResponse : '')).join('\n') + '\n当前也没有可核实的唯一历史仓库关联，请核对 ERP 关联；不能用其他仓库档案代替。');
        const evidenceWarehouseSkus = new Set([...scopedWarehouseSkus, ...historicalWarehouses.map(resultPolicy.canonical)]);
        const additionalWarehouses = scopedState.results.filter(result => !originalWarehouses.has(resultPolicy.canonical(result.warehouseSku))).map(result => result.warehouseSku);
        const historyTargets = [...new Set([...(scopedWarehouseSkus.size ? querySkcs : []), ...additionalWarehouses, ...historicalWarehouses])];
        const detailPipeline = run.task?.executionProtocol === 2 ? prefetchPurchaseDetails(run) : null;
        beginReadProgress(run, '采购列表与明细', historyTargets.length, '个目标');
        let targetStates;
        try { targetStates = await mapConcurrent(historyTargets, run.task?.executionProtocol === 2 ? 4 : 2, async (skc, index, lane) => {
            const targetRun = { ...run, onPurchaseOrders: detailPipeline?.enqueue, onPurchasePage: (completed, total, meta) => setReadLane(run, lane, { title: skc, completed, total, unit: '页', meta }) };
            try {
                const state = await fetchAllOrders(completeHistoryFilters(filters, skc), targetRun);
                if (!state.countMismatch) run.completedTargets.push(skc);
                if (!run.task) await saveCheckpoint(run);
                return state;
            } finally { run.readProgress.lanes.delete(lane); }
        }, run, completed => {
            run.readProgress.completed = completed;
            setLoading('采购列表与明细', '');
        }); } finally { detailPipeline?.close(); }
        const orderState = { ...targetStates[0], orders: [...new Map(targetStates.flatMap(state => state.orders).map(order => [String(order.purchaseOrderId), order])).values()], pageCount: targetStates.reduce((sum, state) => sum + state.pageCount, 0), countMismatch: targetStates.some(state => state.countMismatch), pageRowCounts: targetStates.flatMap(state => state.pageRowCounts) };
        const orders = orderState.orders;
        const detailState = await fetchAllDetails(orders, run);
        run.readProgress = null;
        setLoading('正在整理采购证据', previewContext.ledgerPeriod ? `台账月份：${previewContext.ledgerPeriod}` : '未取得台账月份，继续采集完整证据');
        const aggregateState = aggregateDetails(detailState.details.filter(detail => evidenceWarehouseSkus.has(resultPolicy.canonical(detail.itemId))), { allowEmpty: true });
        const costsByWarehouse = new Map(aggregateState.results.map(result => [resultPolicy.canonical(result.warehouseSku), result]));
        aggregateState.results = scopedState.results.map(product => ({ ...product, ...costsByWarehouse.get(resultPolicy.canonical(product.warehouseSku)), mappings: product.mappings, catalogMappings: product.catalogMappings, catalogMappingsComplete: product.catalogMappingsComplete }));
        for (const product of [...scopedState.results, ...historicalWarehouses.map(warehouseSku => ({ warehouseSku }))]) {
            if (!aggregateState.warehouseEvidence.warehouses.some(warehouse => resultPolicy.canonical(warehouse.warehouseSku) === resultPolicy.canonical(product.warehouseSku))) aggregateState.warehouseEvidence.warehouses.push({ warehouseSku: product.warehouseSku, purchaseRecords: [], excludedRecords: [], sourceWarnings: [], evidenceComplete: true });
        }
        for (const warehouse of aggregateState.warehouseEvidence.warehouses) {
            const product = scopedState.results.find(result => resultPolicy.canonical(result.warehouseSku) === resultPolicy.canonical(warehouse.warehouseSku));
            warehouse.sourceWarnings = [...(warehouse.sourceWarnings || []), ...(product && !directoryState.complete ? ['target_directory_incomplete'] : []), ...(product && product.catalogMappingsComplete !== true ? ['target_mapping_incomplete'] : [])];
            warehouse.evidenceComplete = !orderState.countMismatch && !detailState.failedOrders.length && !warehouse.sourceWarnings.length;
        }
        const catalogState = { coverage: Object.fromEntries(['directory','mappings','images','suppliers','purchaseEvidence'].map(group => [group, { state: 'unavailable', reasons: ['catalog_supplement_pending'] }])) };
        const resultMappings = aggregateState.results.flatMap(item => item.mappings || []);
        const warehouseEvidence = {
            formatVersion: 1,
            warehouses: aggregateState.warehouseEvidence.warehouses,
            excludedOrders: detailState.excludedOrders,
            excludedDetails: aggregateState.warehouseEvidence.excludedDetails.filter((item) => (
                !item.warehouseSku || evidenceWarehouseSkus.has(resultPolicy.canonical(item.warehouseSku))
            )),
            detailFailures: detailState.failedOrders,
            mappingFailures: mappingState.failedMappings
        };
        const previewResults = resultPolicy.previewForLedger(aggregateState.results, warehouseEvidence, previewContext.ledgerPeriod);
        const warningMeta = buildWarningMeta(previewResults);
        for (const warehouse of warehouseEvidence.warehouses) {
            const ids = new Set(previewResults.find(result => resultPolicy.canonical(result.warehouseSku) === resultPolicy.canonical(warehouse.warehouseSku))?.selectedRecordIds || []);
            warehouse.purchaseRecords.forEach(record => { record.selectedForPreview = ids.has(record.recordId); });
        }
        return {
            catalogInitial: aggregateState,
            results: previewResults,
            warehouseEvidence,
            meta: {
                catalogVersion: 1,
                catalogCoverage: catalogState.coverage,
                queryCapturedAt: run.queryCapturedAt,
                registeredBefore: run.queryCapturedAt,
                filters,
                historyFilters,
                purchaseHistoryScope: 'complete_target_history',
                historyQueryRange: historyFilters.queryRange,
                historyTargetSku: querySkcs.join(','),
                querySkcs,
                platformScopePolicy: 'ledger_platform_pair',
                scopeDirectoryComplete: directoryState.complete,
                scopeDirectoryFailures: directoryState.failures,
                scopeRetrySkcCount: retrySkcs.length,
                skuLookupCount,
                recoveredMappingCount: skuLookupCount - missingTargets.length,
                additionalWarehouseHistoryCount: additionalWarehouses.length,
                ...run.readMetrics,
                targetMappingFailureCount: missingTargets.length,
                ignoredDetailCount: detailState.details.filter(detail => !scopedWarehouseSkus.has(resultPolicy.canonical(detail.itemId))).length,
                mappingScopeApplied: scopedState.scoped,
                excludedMappingCount: scopedState.excludedMappingCount,
                excludedWarehouseSkuCount: scopedState.excludedWarehouseSkuCount,
                orderCount: orders.length,
                orderPageCount: orderState.pageCount,
                pageSize: orderState.pageSize,
                pageSizeFallback: orderState.pageSizeFallback,
                firstPageRowCount: orderState.firstPageRowCount,
                maxReturnedPerPage: orderState.maxReturnedPerPage,
                pageRowCounts: orderState.pageRowCounts,
                reportedOrderCount: targetStates.length === 1 ? orderState.reportedCount : null,
                orderCountMismatch: orderState.countMismatch,
                validOrderCount: detailState.validOrderCount,
                skippedOrderCount: detailState.skippedOrderCount,
                skippedCancelledOrderCount: detailState.skippedCancelledOrderCount,
                detailCount: detailState.details.length,
                detailFailureCount: detailState.failedOrders.length,
                detailFailures: detailState.failedOrders,
                mappingFailureCount: mappingState.failedMappings.length,
                mappingFailures: mappingState.failedMappings,
                skippedInvalid: aggregateState.skippedInvalid,
                warehouseSkuCount: previewResults.length,
                platformSkuCount: resultMappings.length,
                platformSkcCount: new Set(resultMappings.map((item) => resultPolicy.canonical(item.platformSkc)).filter(Boolean)).size,
                costWarningCount: warningMeta.costWarningCount,
                evidenceRecordCount: warehouseEvidence.warehouses.reduce((sum, item) => sum + item.purchaseRecords.length, 0),
                excludedEvidenceCount: warehouseEvidence.excludedOrders.length + warehouseEvidence.excludedDetails.length,
                exclusionStats: [...warehouseEvidence.excludedOrders, ...warehouseEvidence.excludedDetails].map((record) => ({
                    recordId: record.recordId || null,
                    purchaseOrderId: record.purchaseOrderId || null,
                    purchaseOrderNo: record.purchaseOrderNo || null,
                    order1688: record.order1688 || null,
                    warehouseSku: record.warehouseSku || null,
                    supplierName: record.supplierName || null,
                    supplier1688Url: record.supplier1688Url || null,
                    statusValues: Array.isArray(record.statusValues) ? record.statusValues.join('|') : '',
                    ...resultPolicy.purchaseStatusFields(record.statusFields),
                    exclusionReasons: Array.isArray(record.exclusionReasons) ? record.exclusionReasons.join('|') : ''
                })),
                sourceFormat: 'erp-assistant-v8-preview-evidence',
                extensionVersion: EXTENSION_VERSION,
                durationMs: Date.now() - startedAt,
                ledgerPeriod: previewContext.ledgerPeriod,
                previewContextMessage: previewContext.message || null,
                previewScope: previewContext.ledgerPeriod ? 'ledger_month' : 'period_unknown',
                ledgerMonthCutoffStatus: previewContext.ledgerPeriod ? 'applied' : 'pending_ledger'
            }
        };
    }

    async function readProductArchive(warehouseSkus, run) {
        if (!window.ShopeersErpProductArchive || !window.XLSX) throw new CostError('商品档案读取模块未加载');
        const response = await apiGetRetry('/purchase/product/v1/export-select-goods', { exportMode: 2, skuList: warehouseSkus.join(',') }, run.controller.signal, '商品表格档案', { workbook: true });
        if (response?.code !== 0 || !response.buffer) throw new CostError('商品档案导出未成功', response?.msg || response?.message || 'ERP 未返回商品档案表格。');
        return window.ShopeersErpProductArchive.parseProductArchiveWorkbook(response.buffer, window.XLSX);
    }

    async function completeOptionalCatalog(state, run) {
        try {
            hideLoading();
            run.catalogPhase = true;
            run.readProgress = null;
            const bridge = window.ShopeersErpDeliveryBridge;
            const query = run.task?.requestId ? { requestId: run.task.catalogOnly ? run.task.requestId : run.task.requestId + '-CATALOG' }
                : { querySkcs: state.meta.querySkcs, queryCapturedAt: run.queryCapturedAt };
            const settled = await requestContextPolicy.settleRequestContext(bridge.catalogContext(query), 5000);
            const context = settled.context;
            if (!context?.ok || !context.request) return;
            if (run.controller.signal.aborted) return;
            run.expectedSkus = context.request.expectedSkus;
            run.catalogPhase = true;
            if (run.task?.catalogOnly) {
                run.requestId = context.request.requestId;
                run.ledgerPeriod = context.request.ledgerPeriod;
            }
            run.discoverVariants = !!run.task?.catalogOnly && context.request.discoverVariants === true;
            setLoading('正在后台获取商品档案', run.discoverVariants ? '查找同款规格，确认后加入' : '自动匹配并写入商品资料；可暂停后继续');
            const catalog = await catalogCollector.collect(state.meta.querySkcs, run, state.catalogInitial);
            if (run.controller.signal.aborted) return;
            if (context.request.platformSkcs.length !== state.meta.querySkcs.length) {
                for (const group of Object.values(catalog.coverage)) {
                    if (group.state === 'complete') group.state = 'partial';
                    group.reasons.push('query_scope_subset');
                }
            }
            if (run.controller.signal.aborted) return;
            run.readProgress = null;
            setLoading('资料读取已结束，正在回传', '等待本机持久收件确认');
            const response = await bridge.submitCatalog({ requestId: context.request.requestId,
                ...(run.task?.catalogOnly ? { collectionTask: { ...state.identity, runnerId:run.runnerId } } : {}), querySkcs: state.meta.querySkcs, ...(catalog.discovery ? { discovery: catalog.discovery } : {}), platformScopePolicy: 'ledger_platform_pair', results: catalog.results, warehouseEvidence: catalog.warehouseEvidence, catalogCoverage: catalog.coverage, resultDeliveryId: makeResultDeliveryId(), createdAt: new Date().toISOString() });
            await refreshCatalogAction({ requestId: context.request.requestId });
            showToast(response?.status === 'success' ? '资料已送达本机收件服务' : response?.retained ? '资料已由扩展后台保留，等待持久收件确认' : '资料尚未确认送达，请重试补充资料');
            if (catalog.discovery) return { ...response, coverageComplete: catalog.discovery.every(item => item.complete),
                message: response?.status === 'success' ? '部分同款映射未读全，可按款重试。' : response?.message };
            const coverageComplete = Object.values(catalog.coverage).every(group => group.state === 'complete' || group.state === 'partial' && group.reasons?.length > 0 && group.reasons.every(reason => reason === 'query_scope_subset'));
            const labels = { directory: '商品目录', mappings: '平台映射', images: '图片', suppliers: '供应商/1688链接', purchaseEvidence: '采购证据' };
            const missing = Object.entries(catalog.coverage).filter(([, group]) => group.state !== 'complete' && group.reasons?.some(reason => reason !== 'query_scope_subset')).map(([key, group]) => labels[key] + '缺项 ' + (group.missingCount || 1));
            return { ...response, coverageComplete, message: response?.status === 'success' && !coverageComplete ? '资料已送达，但尚未齐全：' + missing.join('；') + '。可补齐 ERP 资料后继续。' : response?.message };
        } catch (error) {
            rememberSourcePause(run, error);
            if (error.code === 'ERP_COLLECTION_PAUSED') run.pauseRequested = true;
            if (!run.cancelledByUser) showToast('成本已完成；资料补充未完成：' + (error.message || String(error)), 'error');
            return { status: 'failed', message: error.details || error.message || String(error) };
        } finally { hideLoading(); }
    }

    async function taskOperation(input) {
        if (activeRun?.runnerId && input.taskId === activeRun.task?.taskId && (['batch','catalogSeed'].includes(input.action) || ['heartbeat', 'release'].includes(input.control))) input = { ...input, runnerId: activeRun.runnerId };
        const revision = workspaceStateRevision;
        const response = await window.ShopeersErpDeliveryBridge.collectionTask(input);
        applyWorkspaceReset(response?.workspaceReset);
        if (revision !== workspaceStateRevision) throw Object.assign(new CostError('本机数据已清空，请重新登记采集'), { code: 'ERP_WORKSPACE_CLEARED' });
        if (!response?.ok) throw Object.assign(new CostError('采集任务未保存', response?.message || '本机收件服务暂不可用，请重试。'), { code: response?.code });
        return response;
    }

    async function pollCollectionTask() {
        if (managedDesktopUi) return window.ShopeersErpTaskPreview.refresh();
        if (taskPollBusy || activeRun || taskStartPending || !isPurchasePage() || needsLogin() || !window.ShopeersErpDeliveryBridge?.collectionTask) return;
        taskPollBusy = true;
        try {
            const response = await taskOperation({ action: 'list' });
            const tasks = (response.tasks || []).filter(taskForThisPage);
            const queued = tasks.find(task => task.executionProtocol === 2 && task.status === 'ready' && !task.recoveryRequired);
            const current = queued || tasks.find(task => !['stopped', 'completed', 'invalidated'].includes(task.status));
            if (activeRun || taskStartPending) return;
            if (current) updateTaskStatus(current);
            else if (collectionTaskState) { collectionTaskState = null; taskStage = ''; renderPageContext(); }
            if (!queued) return;
            taskStartPending = true;
            capturedListUrl = buildUrl(LIST_PATH, queued.filters, { preserveEmpty: true });
            capturedQueryCapturedAt = queued.queryCapturedAt;
            await calculate(queued.requestId, false, null, null, null, queued);
        } catch (error) {
            if (!['ERP_WORKSPACE_CLEARED', 'ERP_TASK_ALREADY_CLAIMED', 'ERP_TASK_OTHER_RUNNING'].includes(error.code)) {
                taskStage = '任务连接暂未确认；已送达结果保留'; renderPageContext();
            }
        } finally { taskPollBusy = false; taskStartPending = false; }
    }

    function updateTaskStatus(task) {
        if (activeRun?.workspaceCleared) return;
        collectionTaskState = task;
        if (activeRun?.task?.taskId === task.taskId) activeRun.task = task;
        const batches = task.batches || [];
        const collected = batches.filter(batch => batch.collectedAt || ['collected','delivered','incomplete'].includes(batch.status)).reduce((n, batch) => n + batch.platformSkcs.length, 0);
        const delivered = batches.filter(batch => batch.deliveryId || batch.status === 'delivered').reduce((n, batch) => n + batch.platformSkcs.length, 0);
        const total = batches.reduce((n, batch) => n + batch.platformSkcs.length, 0);
        const failed = batches.filter(batch => ['failed','incomplete'].includes(batch.status));
        const stores = [...new Set((task.expectedSkus || task.requestSnapshot?.expectedSkus || []).map(item => item.store).filter(Boolean))];
        const receiptTimes = batches.map(batch => Date.parse(batch.deliveredAt || batch.collectedAt)).filter(Number.isFinite);
        const costFinished = batches.length > 0 && batches.every(batch => batch.deliveryId);
        const costEnd = costFinished ? (receiptTimes.length ? Math.max(...receiptTimes) : NaN) : Date.now();
        const duration = costEnd - Date.parse(task.createdAt || new Date().toISOString());
        const elapsed = Number.isFinite(duration) ? Math.max(0, Math.floor(duration / 1000)) + ' 秒' : '暂无记录';
        taskStage = (task.status === 'stopped' ? '已停止' : task.status === 'invalidated' ? '范围已变化' : task.status === 'ready' ? '继续请求已保存，等待 ERP 接续' : task.status === 'paused' ? task.pauseReason?.code === 'ERP_SERVICE_UNAVAILABLE' ? 'ERP 服务暂不可用，采集已暂停' : '已暂停 · 可在工作台继续原任务' : activeRun?.catalogPhase ? '统一整理商品资料' : delivered === total && total ? task.catalogMode === 'after_costs' ? task.phase === 'cost_adoption' ? '成本全部送达 · 等待本机核算' : '成本核算已完成 · 统一整理暂存资料' : '成本全部送达 · 商品资料按需补齐' : '正在采集与核验采购成本')
            + ' · 任务 ' + task.taskId.slice(-8)
            + ' · 已采集 ' + collected + '/' + total + ' SKC · 已送达 ' + delivered + '/' + total
            + ' SKC · 已采用 ' + (task.summary?.adopted ?? 0) + ' SKU'
            + ' · 原范围 ' + (task.ledgerPeriod || '月份待关联') + (stores.length ? ' / ' + stores.join('、') : '')
            + ' · 成本历时 ' + elapsed
            + (failed.length ? ' · ' + failed.reduce((count, batch) => count + batch.platformSkcs.length, 0) + ' 个 SKC 待核对：' + (failed[0].error?.message || failed[0].error || '证据不完整') : '')
            + (batches.some(batch => batch.catalogStatus) ? ' · 资料已检查 ' + batches.filter(batch => ['completed', 'failed'].includes(batch.catalogStatus)).reduce((count, batch) => count + batch.platformSkcs.length, 0) + '/' + total + ' SKC' : '');
        if (task.pauseReason?.code === 'ERP_SERVICE_UNAVAILABLE') taskStage += ' · 已送达结果保留，服务恢复后继续原任务';
        if (task.status === 'paused' && task.pauseReason?.code === 'ERP_PERMISSION_REQUIRED') taskStage = 'ERP 店铺权限校验未通过，采集已暂停 · 已送达结果保留，请检查 ERP 采购查询后继续原任务';
        if (task.status === 'paused' && task.pauseReason?.code === 'ERP_DELIVERY_FAILED') taskStage = '成本回传未完成，采集已暂停 · ' + (task.pauseReason.message || '本机尚未确认收到本批成本。') + ' 继续原任务会先核对原回传结果；已送达结果保留。';
        renderPageContext();
        renderStatus();
    }

    function addCollectionMetrics(target, source) {
        for (const field of ['requestCount', 'requestRetryCount', 'requestErrorCount', 'rateLimitCount', 'requestDurationMs', 'durationMs', 'bulkExportCount', 'bulkMappingRequests', 'bulkBoundaryOrders']) {
            if (Number.isFinite(source?.[field])) target[field] = (target[field] || 0) + source[field];
        }
        target.peakRequestConcurrency = Math.max(target.peakRequestConcurrency || 0, source?.peakRequestConcurrency || 0);
        return target;
    }

    function partitionCostScope(batch, error) {
        const skcs = batch.platformSkcs;
        if (skcs.length < 2) return [];
        const oversizedWorkbook = error.reason === 'workbook_too_large';
        if (oversizedWorkbook || error.code === 'ERP_COST_PAYLOAD_LARGE') {
            const middle = Math.ceil(skcs.length / 2);
            const sourceMode = oversizedWorkbook ? 'bulk' : batch.sourceMode || 'bulk';
            const fallbackReason = oversizedWorkbook ? error.reason : batch.fallbackReason;
            return [skcs.slice(0, middle), skcs.slice(middle)].map(platformSkcs => ({ platformSkcs, sourceMode,
                ...(fallbackReason ? { fallbackReason } : {}) }));
        }
        const reason = /^[a-z_]{1,80}$/.test(error.reason || '') ? error.reason : 'bulk_source_unavailable';
        const failed = new Set((error.fallbackSkcs || []).map(resultPolicy.canonical));
        if (failed.size && skcs.some(skc => !failed.has(resultPolicy.canonical(skc)))) {
            return [{ platformSkcs: skcs.filter(skc => !failed.has(resultPolicy.canonical(skc))), sourceMode: 'bulk' },
                ...skcs.filter(skc => failed.has(resultPolicy.canonical(skc))).map(skc => ({ platformSkcs: [skc], sourceMode: 'legacy', fallbackReason: reason }))];
        }
        // Only the slower native fallback needs recovery boundaries. Successful
        // exports have one cost receipt regardless of the number of SKCs.
        const size = Math.min(5, Math.ceil(skcs.length / 2)), groups = [];
        for (let i = 0; i < skcs.length; i += size) groups.push({ platformSkcs: skcs.slice(i, i + size), sourceMode: 'legacy', fallbackReason: reason });
        return groups;
    }

    async function runTaskCalculation(run) {
        clearReadCaches(); requestLimit = 8; throttleUntil = 0; requestRecoveryAt = 0; healthyRequests = 0;
        const bridge = window.ShopeersErpDeliveryBridge;
        let task = run.task;
        if (task.status !== 'ready') task = (await taskOperation({ action: 'control', taskId: task.taskId, control: 'request_resume', filters: run.filters, mode: task.catalogOnly ? 'catalog' : 'cost' })).task;
        run.runnerId = makeResultDeliveryId();
        task = (await taskOperation({ action: 'control', taskId: task.taskId, control: 'claim', runnerId: run.runnerId, resumeRequestId: task.resumeRequestId,
            catalogMode: task.catalogMode === 'after_costs' ? 'after_costs' : 'on_demand', ...(collectorRequestId ? { executionRole: 'desktop' } : {}) })).task;
        run.task = task;
        const snapshot = task.requestSnapshot;
        run.previewContext = { ...run.previewContext, requestId: task.requestId, ledgerPeriod: snapshot.ledgerPeriod,
            platformSkcs: snapshot.platformSkcs, requestSnapshot: run.previewContext?.requestSnapshot || JSON.stringify(snapshot) };
        let heartbeatBusy = false;
        const heartbeat = window.setInterval(async () => {
            if (heartbeatBusy || activeRun !== run) return;
            heartbeatBusy = true;
            try {
                let fresh = (await taskOperation({ action: 'get', taskId: task.taskId })).task;
                if (!['paused','stopped','invalidated'].includes(fresh.status)) fresh = (await taskOperation({ action: 'control', taskId: task.taskId, control: 'heartbeat', progress: run.readProgress ? { label: run.readProgress.label, completed: run.readProgress.completed, total: run.readProgress.total, unit: run.readProgress.unit, phase: run.catalogPhase ? 'catalog' : 'cost' } : null })).task;
                task = fresh; run.task = fresh;
                if (fresh.status === 'paused') { run.pauseRequested = true; run.controller.abort(Object.assign(new CostError('采集已暂停'), { code: 'ERP_COLLECTION_PAUSED' })); }
                if (['stopped','invalidated'].includes(fresh.status)) { run.cancelledByUser = true; run.controller.abort(); }
                updateTaskStatus(task);
            } catch { if (!run.workspaceCleared) taskStage = '进度续约暂未确认；已送达结果保留'; renderPageContext(); }
            finally { heartbeatBusy = false; }
        }, 3000);
        try {
            const pending = task.runMode === 'catalog' ? [] : task.deliveryOnly
                ? task.batches.filter(batch => !batch.deliveryId && batch.status === 'collected' && batch.resultDeliveryId) : [...task.batches];
            const unreadSkcs = pending.filter(batch => !batch.deliveryId && ['pending', 'running'].includes(batch.status)).flatMap(batch => batch.platformSkcs);
            const resumeBulkScope = pending.some(batch => batch.deliveryId || batch.status === 'collected') ? new Set(unreadSkcs.map(value => String(value).normalize('NFKC').trim().toUpperCase())) : null;
            while (pending.length) {
                const initial = pending.shift();
                if (run.cancelledByUser || run.pauseRequested) break;
                task = (await taskOperation({ action: 'get', taskId: task.taskId })).task;
                let batch = task.batches.find(item => item.batchId === initial.batchId);
                if (['delivered','failed','incomplete'].includes(batch.status)) continue;
                if (task.deliveryOnly && batch.status !== 'collected') continue;
                if (batch.status === 'collected' && batch.resultDeliveryId) {
                    const retry = await bridge.retry(batch.resultDeliveryId);
                    task = (await taskOperation({ action: 'get', taskId: task.taskId })).task;
                    batch = task.batches.find(item => item.batchId === initial.batchId);
                    if (['delivered','incomplete'].includes(batch.status)) continue;
                    if (batch.status === 'collected' && retry?.status === 'cached') { run.pauseRequested = true; break; }
                    if (batch.status === 'collected') {
                        await taskOperation({ action: 'batch', taskId: task.taskId, batchId: batch.batchId, attemptId: batch.attemptId, state: 'pending' });
                    }
                }
                if (task.deliveryOnly) continue;
                if (task.status === 'paused') { run.pauseRequested = true; break; }
                if (['stopped','invalidated'].includes(task.status)) { run.cancelledByUser = true; break; }
                const started = await taskOperation({ action: 'batch', taskId: task.taskId, batchId: batch.batchId, state: 'running', phase: 'cost' });
                batch = started.batch; task = started.task; run.task = task;
                run.batchId = batch.batchId;
                run.batchSourceMode = batch.sourceMode;
                run.batchFallbackReason = batch.fallbackReason;
                run.bulkExportSkcs = batch.bulkExportSkcs || (batch.sourceMode === 'bulk' && batch.fallbackReason === 'workbook_too_large' ? batch.platformSkcs : null);
                if (resumeBulkScope) {
                    const allowed = new Set([...resumeBulkScope, ...batch.platformSkcs.map(value => String(value).normalize('NFKC').trim().toUpperCase())]);
                    run.bulkExportSkcs = (run.bulkExportSkcs || snapshot.platformSkcs).filter(item => allowed.has(String(item?.platformSkc ?? item).normalize('NFKC').trim().toUpperCase()));
                }
                run.catalogPhase = false; run.readProgress = null;
                run.batchSkcs = batch.platformSkcs; run.controller = new AbortController();
                run.controller.signal.deadlineAt = Date.now() + COST_STAGE_BUDGET_MS;
                run.resultDeliveryId = makeResultDeliveryId();
                const identity = { taskId: task.taskId, batchId: batch.batchId, attemptId: batch.attemptId };
                const budget = window.setTimeout(() => run.controller.abort(new CostError('成本读取时间已到', '60分钟时限已到；已送达结果保留，可继续未完成范围。')), COST_STAGE_BUDGET_MS);
                let deliveryAttempted = false;
                try {
                    updateTaskStatus(task);
                    const state = await runCalculation(run.filters, run);
                    window.clearTimeout(budget);
                    if (run.cancelledByUser) break;
                    const deliveryMeta = addCollectionMetrics({ ...state.meta, collectionTaskId: task.taskId }, run.deferredReadMetrics);
                    if (task.costFlow === 'task') {
                        // Rows can grow when many platform SKUs share one
                        // warehouse. Measure the actual bridge payload before
                        // persisting a collected identity, not the source state.
                        const measured = await bridge.measureCost({ ...state, meta: deliveryMeta, collectionTask: identity,
                            resultDeliveryId: run.resultDeliveryId, querySkcs: batch.platformSkcs });
                        if (!measured?.ok || !Number.isSafeInteger(measured.bytes) || measured.bytes < 0) {
                            throw Object.assign(new CostError('成本回传体积尚未确认', measured?.message || '请继续原任务重试，结果尚未标记为已送达。'), { code: measured?.code });
                        }
                        const limit = (batch.platformSkcs.length > 1 ? 20 : 25) * 1024 * 1024;
                        if (measured.bytes > limit || measured.storageFits === false) {
                            throw Object.assign(new CostError(batch.platformSkcs.length > 1 ? '正在分段保存完整采购证据' : measured.storageFits === false ? '本机成本暂存空间不足' : '当前 SKC 的完整采购证据超过传输上限',
                                measured.storageFits === false ? '本机成本暂存空间不足，本批回传尚未确认。' : '完整证据保留，未截断或采用；请核对该商品范围。'),
                                { code: batch.platformSkcs.length > 1 ? 'ERP_COST_PAYLOAD_LARGE' : measured.storageFits === false ? 'ERP_COST_STORAGE_FULL' : 'ERP_COST_PAYLOAD_TOO_LARGE', readMetrics: state.meta });
                        }
                    }
                    state.meta = deliveryMeta;
                    const evidenceComplete = state.meta.scopeDirectoryComplete && !state.meta.orderCountMismatch && !state.meta.detailFailureCount && !state.meta.mappingFailureCount;
                    const issues = [];
                    if (state.meta.orderCountMismatch) issues.push('采购列表数量未核对一致');
                    if (!state.meta.scopeDirectoryComplete) issues.push('目标商品档案未读齐');
                    if (state.meta.detailFailureCount) issues.push('采购明细读取失败 ' + state.meta.detailFailureCount + ' 单');
                    if (state.meta.mappingFailureCount) {
                        const empty = state.warehouseEvidence.mappingFailures.filter(item => item.message.includes('mapping_empty')).length;
                        issues.push('已使用的平台规格映射未确认 ' + state.meta.mappingFailureCount + ' 项' + (empty ? '（ERP 返回空映射 ' + empty + ' 项）' : ''));
                    }
                    const saved = await taskOperation({ action: 'batch', ...identity, state: 'collected', resultDeliveryId: run.resultDeliveryId, evidenceComplete, error: issues.join('；') });
                    run.deferredReadMetrics = null;
                    task = saved.task;
                    state.meta.collectionTaskId = task.taskId;
                    const deliveryState = { createdAt: new Date().toISOString(), queryCapturedAt: run.queryCapturedAt };
                    const replacingScope = new Set(batch.platformSkcs.map(resultPolicy.canonical));
                    const remaining = lastResults.map(row => ({ ...row,
                        mappings: row.mappings.filter(mapping => !replacingScope.has(resultPolicy.canonical(mapping.platformSkc))),
                        catalogMappings: (row.catalogMappings || []).filter(mapping => !replacingScope.has(resultPolicy.canonical(mapping.platformSkc))) })).filter(row => row.mappings.length);
                    const combined = new Map(remaining.map(row => [resultPolicy.canonical(row.warehouseSku), row]));
                    for (const row of state.results) {
                        const key = resultPolicy.canonical(row.warehouseSku), previous = combined.get(key);
                        combined.set(key, { ...row, mappings: [...new Map([...(previous?.mappings || []), ...row.mappings].map(mapping => [resultPolicy.canonical(mapping.platformSku), mapping])).values()],
                            catalogMappings: [...(previous?.catalogMappings || []), ...(row.catalogMappings || [])] });
                    }
                    lastResults = [...combined.values()];
                    lastMeta = { ...state.meta, querySkcs: [...new Set([...(lastMeta?.querySkcs || []), ...state.meta.querySkcs])], warehouseSkuCount: lastResults.length, platformSkuCount: lastResults.reduce((sum,row) => sum + row.mappings.length, 0) };
                    lastWarehouseEvidence = { ...state.warehouseEvidence, warehouses: [...new Map([...(lastWarehouseEvidence?.warehouses || []).filter(row => combined.has(resultPolicy.canonical(row.warehouseSku))), ...state.warehouseEvidence.warehouses].map(row => [resultPolicy.canonical(row.warehouseSku), row])).values()] };
                    setResultCache(state.results, state.meta, state.warehouseEvidence, capturedListUrl, run.resultDeliveryId, deliveryState);
                    run.readProgress = null;
                    setLoading('成本已采集，正在回传', '等待本机持久收件确认');
                    deliveryAttempted = true;
                    const response = await bridge.submit({ ...deliveryState, ...state, resultDeliveryId: run.resultDeliveryId, querySkcs: batch.platformSkcs, collectionTask: identity });
                    if (response.status !== 'success' && !response.retained) throw Object.assign(new CostError('成本尚未送达', response.message || '请重试未完成项。'), { code: response.code });
                    task = (await taskOperation({ action: 'get', taskId: task.taskId })).task;
                    updateTaskStatus(task); renderResults(); renderStatus(); updateActionState();
                } catch (error) {
                    if (run.cancelledByUser) break;
                    if (!deliveryAttempted && task.costFlow === 'task' && !run.pauseRequested && !run.controller.signal.aborted
                        && ['ERP_BULK_FALLBACK', 'ERP_COST_PAYLOAD_LARGE'].includes(error.code)) {
                        const groups = partitionCostScope(batch, error);
                        if (groups.length > 1) {
                            const partition = await taskOperation({ action: 'batch', ...identity, state: 'partition', groups,
                                ...(error.workbookLimit ? { workbookLimit: error.workbookLimit } : {}) });
                            run.deferredReadMetrics = addCollectionMetrics(run.deferredReadMetrics || {}, error.readMetrics);
                            task = partition.task; run.task = task;
                            pending.unshift(...partition.batches);
                            updateTaskStatus(task);
                            continue;
                        }
                    }
                    if (deliveryAttempted) {
                        // A lost ACK or status read cannot demote a durable receipt.
                        // Preserve the collected identity for receipt reconciliation.
                        run.pauseRequested = true;
                        run.pauseReason = { code: 'ERP_DELIVERY_FAILED', message: error.details || error.message || '本机尚未确认收到本批成本。' };
                        taskStage = '回执待核对 · 点击继续原任务核对并接续';
                        break;
                    }
                    if (['ERP_COST_STORAGE_FULL', 'ERP_STORAGE_CHECK_FAILED'].includes(error.code)) {
                        run.pauseRequested = true;
                        run.pauseReason = { code: 'ERP_DELIVERY_FAILED', message: error.details || error.message };
                    }
                    const paused = rememberSourcePause(run, error) || error.code === 'ERP_COLLECTION_PAUSED' || run.pauseRequested;
                    const result = await taskOperation({ action: 'batch', ...identity, state: paused ? 'pending' : 'failed', error: paused ? null : error.details || error.message });
                    task = result.task;
                    if (paused || error.code === 'ERP_LOGIN_REQUIRED') { run.pauseRequested = true; break; }
                    updateTaskStatus(task);
                } finally { window.clearTimeout(budget); }
            }
            if (!run.cancelledByUser && !run.pauseRequested && task.catalogMode === 'after_costs'
                && task.batches.every(batch => batch.status === 'delivered')) {
                // Wait for durable local calculation outcomes, not just HTTP
                // delivery. Heartbeats/pause stay active while the app adopts.
                while (!task.batches.every(batch => batch.adoptionReportedAt)) {
                    setLoading('成本已送达，等待本机核算完成', '成本处理完成后统一整理暂存资料');
                    await new Promise(resolve => window.setTimeout(resolve, 1000));
                    try { task = (await taskOperation({ action: 'get', taskId: task.taskId })).task; }
                    catch {
                        // A receiver restart during local adoption is neither a
                        // failed ERP read nor permission to begin catalog work.
                        // Its durable lease recovery owns the next continuation.
                        run.costReadComplete = true;
                        taskStage = '成本已送达 · 本机核算连接暂未确认，恢复后继续原任务';
                        return;
                    }
                    run.task = task;
                    if (run.cancelledByUser || run.pauseRequested || ['paused','stopped','invalidated'].includes(task.status) || task.recoveryRequired) break;
                }
            }
            if (!run.cancelledByUser && !run.pauseRequested && !task.recoveryRequired
                && !['paused','stopped','invalidated'].includes(task.status)
                && (task.runMode === 'catalog' || task.catalogMode === 'after_costs'
                    && task.batches.every(batch => batch.status === 'delivered' && batch.adoptionReportedAt))) {
                run.controller = new AbortController();
                task = (await taskOperation({ action: 'get', taskId: task.taskId })).task;
                for (const batch of task.batches) {
                    if (run.cancelledByUser || run.pauseRequested) break;
                    if ((!task.catalogOnly && !['delivered','incomplete'].includes(batch.status)) || batch.catalogStatus === 'completed') continue;
                    const identity = { taskId: task.taskId, batchId: batch.batchId, attemptId: batch.attemptId };
                    task = (await taskOperation({ action: 'batch', ...identity, state: 'catalog_running', phase: 'catalog' })).task;
                    run.task = task; run.batchSkcs = batch.platformSkcs; run.batchId = batch.batchId;
                    let seed;
                    if (!task.catalogOnly && (task.catalogMode === 'after_costs' || task.runMode === 'catalog')) {
                        seed = (await taskOperation({ action: 'catalogSeed', ...identity })).seed;
                        if (!seed) throw new CostError('暂存资料尚未就绪', '成本收件缺少可复用资料，请继续原任务重试。');
                    }
                    const state = { identity, meta: { querySkcs: batch.platformSkcs }, catalogInitial: seed };
                    const response = await completeOptionalCatalog(state, run);
                    if (run.cancelledByUser) break;
                    task = (await taskOperation({ action: 'batch', ...identity, state: response?.status === 'success' && response.coverageComplete ? 'catalog_completed' : 'catalog_failed', error: response?.message || '资料尚未确认送达，可继续补充。' })).task;
                    updateTaskStatus(task);
                }
            }
            if (task.deliveryOnly && !['stopped','invalidated'].includes(task.status)) run.pauseRequested = true;
            if (run.pauseRequested && !run.cancelledByUser) task = (await taskOperation({ action: 'control', taskId: task.taskId, control: 'pause', ...(run.pauseReason ? { reason: run.pauseReason } : {}) })).task;
            run.task = task; run.costReadComplete = true;
            updateTaskStatus(task);
        } finally { window.clearInterval(heartbeat); hideLoading(); }
    }

    async function calculate(expectedRequestId = null, restartCheckpoint = false, previousDeliveryId = null, previewContext = null, resultDeliveryId = null, restoredTask = null) {
        if (activeRun) {
            activeRun.cancelledByUser = true;
            activeRun.controller.abort();
        }

        hideError();
        const keepPreview = restoredTask && lastMeta?.collectionTaskId === restoredTask.taskId;
        if (!keepPreview) {
            lastResults = [];
            lastMeta = null;
            lastWarehouseEvidence = null;
            lastImportEnvelope = null;
            expandedRows.clear(); resultPage = 0;
        }
        updateActionState();
        renderResults();

        let filters;
        try {
            filters = parseCapturedFilters();
        } catch (error) {
            showError(error);
            return;
        }

        const run = {
            controller: new AbortController(),
            cancelledByUser: false,
            expectedRequestId,
            restartCheckpoint,
            previousDeliveryId,
            previewContext,
            resultDeliveryId,
            filters,
            queryCapturedAt: capturedQueryCapturedAt || new Date().toISOString()
        };
        let budgetTimer = window.setTimeout(() => run.controller.abort(new CostError('本次成本读取时间已到', '已达到60分钟上限，任务待继续；原账号未验证，继续时按当前登录会话重新读取采购。未完成证据不会变为正式完整成本。')), COST_STAGE_BUDGET_MS);
        activeRun = run;
        taskStage = '读取中';
        setLoading('准备核算', '正在校验采购查询条件；成本采集最多60分钟，可取消');

        try {
            if (window.ShopeersErpDeliveryBridge.collectionTask) {
                const context = previewContext || (restoredTask?.catalogOnly ? {} : await readPreviewContext(extractQuerySkcs(filters), run.queryCapturedAt));
                if (context.requestId || restoredTask) {
                    const response = restoredTask ? { ok: true, task: restoredTask } : await taskOperation({ action: 'create', requestId: context.requestId, filters, queryCapturedAt: run.queryCapturedAt, executionProtocol: 2, costFlow: 'task', catalogMode: 'on_demand' });
                    if (response.task) {
                        window.clearTimeout(budgetTimer); budgetTimer = null;
                        run.task = response.task; run.previewContext = context;
                        await runTaskCalculation(run);
                        return;
                    }
                }
            }
            const state = await runCalculation(filters, run);
            window.clearTimeout(budgetTimer);
            if (run.cancelledByUser) return;
            lastImportEnvelope = null;
            lastResults = state.results;
            lastMeta = state.meta;
            lastWarehouseEvidence = state.warehouseEvidence;
            const resultDeliveryId = run.resultDeliveryId || makeResultDeliveryId();
            const deliveryState = {
                createdAt: new Date().toISOString(),
                queryCapturedAt: run.queryCapturedAt,
                attemptsTotal: 0,
                deliveryTerminal: false
            };
            setResultCache(lastResults, lastMeta, lastWarehouseEvidence, capturedListUrl, resultDeliveryId, deliveryState);
            run.costReadComplete = true;
            run.costEvidenceComplete = state.meta.scopeDirectoryComplete && !state.meta.orderCountMismatch && !state.meta.detailFailureCount && !state.meta.mappingFailureCount;
            if (!dispatchCostResults(lastResults, lastMeta, lastWarehouseEvidence, resultDeliveryId, deliveryState, run)) taskStage = '本地预览 · 请从工作台登记请求后重新采集';
            expandedRows.clear();
            run.readProgress = null;
            setLoading('核算完成', '正在生成结果表');
            renderResults();
            renderAnomalyBanner();
            renderStatus();
            updateActionState();
            hideLoading();
            showToast('成本采集完成，共 ' + lastResults.length + ' 个仓库 SKU；送达状态以回传提示为准');
            // Uncoordinated preview has no durable all-batch adoption barrier.
            // Only shared tasks can start automatic material completion.
        } catch (error) {
            if (rememberSourcePause(run, error)) {
                taskStage = error.code === 'ERP_PERMISSION_REQUIRED' ? 'ERP 店铺权限校验未通过 · 已暂停，请检查采购查询后继续原任务' : 'ERP 服务暂不可用 · 已暂停，服务恢复后继续原任务';
                showError(error);
            } else if (run.cancelledByUser || (error && error.name === 'AbortError')) {
                hideLoading();
                showToast('核算已取消');
            } else {
                console.error(PREFIX, error);
                hideLoading();
                showError(error);
            }
        } finally {
            window.clearTimeout(budgetTimer);
            if (run.task && run.runnerId && !run.workspaceCleared) {
                try { updateTaskStatus((await taskOperation({ action: 'control', taskId: run.task.taskId, control: 'release' })).task); }
                catch { /* A newer execution or service recovery owns the task. */ }
            }
            if (!run.task && resumableCheckpoint && !run.costReadComplete && !run.pauseReason) taskStage = '待继续 · 原账号未验证，继续时重读';
            if (activeRun === run) activeRun = null;
            renderPageContext();
            renderStatus(); renderResults(); updateActionState();
        }
    }

    function escapeHtml(value) {
        return String(value === undefined || value === null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function buildExportRows(results) {
        const rows = [];
        results.forEach((result) => {
            const mappings = result.mappings.length > 0 ? result.mappings : [{ platformSku: '', platformSkc: '' }];
            mappings.forEach((mapping) => {
                rows.push({
                    warehouseSku: result.warehouseSku,
                    platformSku: mapping.platformSku,
                    platformSkc: mapping.platformSkc || '',
                    orderNumber: selectedPreviewValues(result, 'orderNumber', result.orderNumber).join('\n'),
                    sourceType: selectedPreviewValues(result, 'sourceType', result.sourceType).join('\n'),
                    name: result.name,
                    calcTimes: result.calcTimes,
                    purchaseDates: selectedPreviewValues(result, 'date', result.dateRange).join('\n'),
                    totalQty: result.totalQty,
                    totalPrice: result.totalPrice,
                    unitCost: result.unitCost,
                    supplierName: result.supplierName || '',
                    supplier1688Url: result.supplier1688Url || '',
                    costWarningCount: resultCostWarnings(result).count,
                    costWarningReasons: result.previewDiagnostic?.needsReview
                        ? [result.previewDiagnostic.label, result.previewDiagnostic.action].filter(Boolean).join('；')
                        : resultCostWarnings(result).reasons.map((reason) => resultPolicy.costWarningLabel(reason)).join('；'),
                    costWarningRecords: resultCostWarnings(result).records
                });
            });
        });
        return rows;
    }

    function csvCell(value) {
        const text = String(value === undefined || value === null ? '' : value);
        // Quote escaping alone does not prevent spreadsheet formulas. Textify only
        // the exported value, preserving numeric cells and the raw evidence/cache.
        const safeText = typeof value !== 'number' && /^\s*[=+\-@＝＋－＠\u0000-\u001f\u007f]/.test(text)
            ? "'" + text
            : text;
        return '"' + safeText.replace(/"/g, '""') + '"';
    }

    async function copyTextWithFallback(text) {
        let clipboardError = null;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return;
            } catch (error) {
                clipboardError = error;
            }
        }

        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.setAttribute('aria-hidden', 'true');
        textarea.style.position = 'fixed';
        textarea.style.top = '0';
        textarea.style.left = '-9999px';
        textarea.style.width = '1px';
        textarea.style.height = '1px';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        try {
            textarea.focus({ preventScroll: true });
            textarea.select();
            textarea.setSelectionRange(0, textarea.value.length);
            if (!document.execCommand('copy')) {
                throw clipboardError || new Error('document.execCommand(copy) returned false');
            }
        } finally {
            textarea.remove();
        }
    }

    async function copyCosts() {
        if (lastResults.length === 0) return;
        const lines = ['平台SKU\t平台SKC\t仓库SKU\t所选采购单号\t预览单件成本\t供应商1688链接\t疑似异常\t提示原因\t原始提示JSON\t所选采购日期\t所选单号类型\t预览范围'];
        buildExportRows(lastResults).forEach((row) => {
            lines.push([row.platformSku, row.platformSkc, row.warehouseSku, row.orderNumber.replace(/\n/g, '；'), row.unitCost, row.supplier1688Url, row.costWarningCount, row.costWarningReasons, JSON.stringify(row.costWarningRecords), row.purchaseDates.replace(/\n/g, '；'), row.sourceType.replace(/\n/g, '；'), previewScopeLabel()].join('\t'));
        });
        try {
            await copyTextWithFallback(lastImportEnvelope ? JSON.stringify(lastImportEnvelope, null, 2) : lines.join('\n'));
            showToast(lastImportEnvelope ? '已复制完整证据 JSON，可导入工作台' : '已复制兼容表格预览；尚无已接收证据，不能直接作 ERP 正式成本');
        } catch (error) {
            showError(new CostError('复制失败', '当前页面未允许剪贴板写入，请重试或检查浏览器权限。'));
        }
    }

    function exportCsv() {
        if (lastResults.length === 0) return;
        const headers = [
            '仓库SKU', '平台SKU', '平台SKC', '所选单号类型', '所选采购单号', '产品名称', '供应商', '供应商1688链接', '疑似异常', '提示原因', '原始提示JSON',
            '预览次数', '所选采购日期', '总采购量', '总采购价(￥)', '预览单件成本', '预览范围'
        ];
        const lines = [headers.map(csvCell).join(',')];
        buildExportRows(lastResults).forEach((row) => {
            lines.push([
                row.warehouseSku, row.platformSku, row.platformSkc, row.sourceType, row.orderNumber, row.name, row.supplierName, row.supplier1688Url, row.costWarningCount, row.costWarningReasons, JSON.stringify(row.costWarningRecords),
                row.calcTimes, row.purchaseDates, row.totalQty, row.totalPrice, row.unitCost, previewScopeLabel()
            ].map(csvCell).join(','));
        });
        const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'SKU成本核算_' + (resultPolicy.validLedgerPeriod(lastMeta?.ledgerPeriod) || '月份待关联') + '.csv';
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('已导出 ' + (lines.length - 1) + ' 条成本数据');
    }

    function getFilteredResults() {
        const words = searchText.trim().toLowerCase().split(/\s+/).filter(Boolean);
        return lastResults.filter((result) => {
            if (resultFilter === 'review' && !result.previewDiagnostic?.needsReview) return false;
            const mappings = result.mappings.map((mapping) => [mapping.platformSku, mapping.platformSkc].filter(Boolean).join(' ')).join(' ');
            const haystack = [
                result.warehouseSku, result.name, result.orderNumber, result.sourceType, result.supplierName, result.supplier1688Url, mappings, result.previewDiagnostic?.label, result.previewDiagnostic?.action,
                ...(result.details || []).map((detail) => [detail.date, detail.sourceType, detail.orderNumber].join(' '))
            ].join(' ').toLowerCase();
            return words.every((word) => haystack.includes(word));
        });
    }

    function renderPlatformCell(result) {
        if (result.mappings.length === 0) {
            return '<span class="erpa-muted">未映射（仅保留仓库 SKU 证据）</span>';
        }
        const firstMapping = result.mappings[0];
        const first = escapeHtml(firstMapping.platformSku) + '<br><span class="erpa-platform-skc">' + escapeHtml(firstMapping.platformSkc) + '</span>';
        const extra = result.mappings.length - 1;
        return first + (extra > 0 ? '<span class="erpa-platform-more">+' + extra + '</span>' : '');
    }

    function renderMappingList(result) {
        if (result.mappings.length === 0) return '';
        const visible = result.mappings.slice(0, 120).map((mapping) => (
            escapeHtml(mapping.platformSku) + ' <span class="erpa-platform-skc">· ' + escapeHtml(mapping.platformSkc) + '</span>'
        )).join(' &nbsp; ');
        const remainder = result.mappings.length - 120;
        return '<div style="margin-bottom:10px;color:#5f6d80;line-height:1.7;word-break:break-all;">' +
            '<strong>平台映射（SKU · SKC）：</strong>' + visible + (remainder > 0 ? ' · 其余 ' + remainder + ' 条请查看导出文件' : '') + '</div>';
    }

    function renderSupplier1688Link(url) {
        const normalized = resultPolicy.canonical1688Url(url);
        if (!normalized) return '<span class="erpa-muted">-</span>';
        return '<a class="erpa-offer-link" href="' + escapeHtml(normalized) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(normalized) + '</a>';
    }

    function renderDetail(result) {
        const diagnostic = result.previewDiagnostic;
        const note = diagnostic?.needsReview ? '<p class="erpa-review-note"><strong>' + escapeHtml(diagnostic.label) + '</strong><br>' + escapeHtml(diagnostic.action) + '</p>' : '';
        const records = resultPolicy.previewEvidenceRecords(result, lastWarehouseEvidence);
        const evidence = records.length ? '<details class="erpa-source-evidence"><summary>查看采购证据 · ' + records.length + ' 笔</summary><p>采购总价或数量缺失时不会补成 0。' + (records.length > 30 ? '这里显示前 30 笔，完整证据可在工作台查看。' : '') + '</p><div class="erpa-evidence-list">' + records.slice(0, 30).map(record => '<article><strong>' + escapeHtml(record.purchaseDate || '日期未提供') + '</strong><span>' + escapeHtml(record.order1688 || record.purchaseOrderNo || record.purchaseOrderId || '单号未提供') + '</span><p>数量 ' + escapeHtml(record.quantity ?? '未提供') + ' · 采购总价 ¥' + escapeHtml(record.totalPrice ?? '未提供') + ' · 核算单价 ¥' + escapeHtml(record.unitPrice ?? '未提供') + '</p><small>' + (result.selectedRecordIds?.includes(record.recordId) ? '参与本次最近三笔计算' : '历史或排除记录，未参与本次计算') + '</small></article>').join('') + '</div><details class="erpa-raw-evidence"><summary>原始采购数据</summary><pre>' + escapeHtml(JSON.stringify(records.slice(0, 30), null, 2)) + '</pre></details></details>' : '<p class="erpa-muted">当前没有对应仓库 SKU 的采购记录。</p>';
        if (result.previewStatus && result.previewStatus !== 'ready') return '<tr class="erpa-detail-row"><td colspan="9"><div class="erpa-detail-wrap">' + renderMappingList(result) + note + evidence + '</div></td></tr>';
        const rows = result.details.map((detail) => {
            const reasons = warningReasons(detail);
            const hasWarning = reasons.length > 0;
            const warningState = hasWarning
                ? '<span class="erpa-anomaly-badge erpa-anomaly-pending">疑似异常</span><small class="erpa-anomaly-note">' + escapeHtml(formatWarningReasons(reasons)) + '，请在 Lworkstation 利润核算中处理</small>'
                : '<span class="erpa-muted">正常</span>';
            return '<tr class="' + (hasWarning ? 'erpa-detail-anomaly' : '') + '"><td>' + escapeHtml(detail.date) + '</td>' +
            '<td>' + escapeHtml(detail.sourceType) + '</td>' +
            '<td class="erpa-cell-order">' + escapeHtml(detail.orderNumber || '-') + '</td>' +
            '<td class="erpa-cell-number">' + escapeHtml(detail.qty) + '</td>' +
            '<td class="erpa-cell-number">' + escapeHtml(detail.price) + '</td>' +
            '<td class="erpa-cell-number erpa-cell-cost">' + escapeHtml(detail.unitPrice) + '</td>' +
            '<td class="erpa-anomaly-cell">' + warningState + '</td>' +
            '<td>' + renderSupplier1688Link(detail.supplier1688Url) + '</td></tr>';
        }).join('');
        return '<tr class="erpa-detail-row"><td colspan="9"><div class="erpa-detail-wrap">' +
            renderMappingList(result) + note +
            '<table class="erpa-detail-table"><thead><tr><th>采购日期</th><th>单号类型</th><th>单号</th>' +
            '<th>数量</th><th>总价(￥)</th><th>单价(￥)</th><th>成本状态</th><th>供应商1688链接</th></tr></thead><tbody>' + rows +
            '<tr class="erpa-detail-summary"><td>数量加权平均</td><td></td><td></td>' +
            '<td class="erpa-cell-number">' + escapeHtml(result.totalQty) + '</td>' +
            '<td class="erpa-cell-number">' + escapeHtml(result.totalPrice) + '</td>' +
            '<td class="erpa-cell-number erpa-cell-cost">' + escapeHtml(result.unitCost) + '</td>' +
            '<td><span class="erpa-anomaly-badge erpa-anomaly-confirmed">预览成本</span></td>' +
            '<td>' + renderSupplier1688Link(result.supplier1688Url) + '</td></tr>' +
            '</tbody></table>' + evidence + '</div></td></tr>';
    }

    function selectedPreviewValues(result, field, fallback) {
        return result.details && result.details.length > 0
            ? result.details.map((detail) => detail[field] || '-')
            : [fallback || ''];
    }

    function renderSelectedOrders(result) {
        const details = result.details && result.details.length > 0
            ? result.details
            : [{ sourceType: result.sourceType, orderNumber: result.orderNumber }];
        return details.map((detail) => '<div>' + escapeHtml(detail.sourceType) + ' · ' + escapeHtml(detail.orderNumber || '-') + '</div>').join('');
    }

    function previewRowStatus(result) {
        return result.previewDiagnostic?.label || '按台账预览';
    }

    function renderResults() {
        const body = document.getElementById('erpa-table-body');
        const empty = document.getElementById('erpa-empty');
        const tableWrap = document.getElementById('erpa-table-wrap');
        if (!body || !empty || !tableWrap) return;

        const filtered = getFilteredResults();
        const filter = document.getElementById('erpa-result-filter');
        if (filter) filter.options[1].textContent = '需核对（' + lastResults.filter(result => result.previewDiagnostic?.needsReview).length + ' 个仓库 SKU）';
        const scopeNote = document.getElementById('erpa-result-scope');
        if (scopeNote) scopeNote.textContent = '当前预览 ' + lastResults.length + ' 个仓库 SKU · ' + new Set(lastResults.flatMap(row => row.mappings.map(mapping => resultPolicy.canonical(mapping.platformSku)))).size + ' 个平台 SKU；工作台按全部回传中的当前缺成本店铺 SKU 计数，已确认和人工成本以工作台为准。';
        resultPage = Math.min(resultPage, Math.max(0, Math.ceil(filtered.length / 50) - 1));
        const results = filtered.slice(resultPage * 50, (resultPage + 1) * 50);
        const pagination = document.getElementById('erpa-result-pages');
        if (pagination) {
            pagination.hidden = filtered.length <= 50;
            document.getElementById('erpa-page-label').textContent = '第 ' + (resultPage + 1) + '/' + Math.max(1, Math.ceil(filtered.length / 50)) + ' 页 · 共 ' + filtered.length + ' 项';
            document.getElementById('erpa-page-prev').disabled = resultPage === 0;
            document.getElementById('erpa-page-next').disabled = (resultPage + 1) * 50 >= filtered.length;
        }
        if (results.length === 0) {
            body.innerHTML = '';
            tableWrap.style.display = 'none';
            empty.style.display = 'grid';
            empty.textContent = lastResults.length === 0 ? collectionTaskState?.summary?.delivered > 0
                ? '成本证据已送达，请在工作台原成本核对页查看。历史补查项在“人工更正”中确认；读取失败或证据缺项才需重试。' : '暂无核算结果' : '没有匹配的结果';
            return;
        }

        empty.style.display = 'none';
        tableWrap.style.display = 'block';
        body.innerHTML = results.map((result) => {
            const key = result.warehouseSku;
            const expanded = expandedRows.has(key);
            const warnings = resultCostWarnings(result);
            const warningClass = result.previewDiagnostic?.needsReview ? ' erpa-result-anomaly' : '';
            const costState = result.previewStatus && result.previewStatus !== 'ready'
                ? '<span class="erpa-anomaly-note">' + escapeHtml(previewRowStatus(result)) + '</span>' : warnings.count > 0
                ? '<span class="erpa-anomaly-badge erpa-anomaly-pending">需核对</span><small class="erpa-anomaly-note">' + escapeHtml(previewRowStatus(result)) + '</small>'
                : '<span class="erpa-anomaly-badge erpa-anomaly-confirmed">预览</span>';
            const row = '<tr class="erpa-result-row' + (expanded ? ' erpa-expanded' : '') + warningClass + '" data-sku="' + escapeHtml(key) + '">' +
                '<td class="erpa-cell-sku" title="' + escapeHtml(key) + '">' + escapeHtml(key) + '<button type="button" class="erpa-evidence-button" aria-expanded="' + expanded + '" aria-label="' + escapeHtml(key) + ' · ' + (expanded ? '收起采购证据' : '查看采购证据') + '">' + (expanded ? '收起采购证据' : '查看采购证据') + '</button></td>' +
                '<td class="erpa-cell-platform" title="' + escapeHtml(result.mappings.map((item) => item.platformSku + ' · ' + item.platformSkc).join(', ')) + '">' + renderPlatformCell(result) + '</td>' +
                '<td class="erpa-cell-order erpa-selected-records">' + renderSelectedOrders(result) + '</td>' +
                '<td title="' + escapeHtml(result.name) + '">' + escapeHtml(result.name || '-') + '</td>' +
                '<td class="erpa-cell-number">' + result.calcTimes + '</td>' +
                '<td class="erpa-selected-records">' + selectedPreviewValues(result, 'date', result.dateRange).map((date) => '<div>' + escapeHtml(date) + '</div>').join('') + '</td>' +
                '<td class="erpa-cell-number">' + escapeHtml(result.totalQty ?? '—') + '</td>' +
                '<td class="erpa-cell-number">' + escapeHtml(result.totalPrice ?? '—') + '</td>' +
                '<td class="erpa-cell-number erpa-cell-cost" title="' + escapeHtml(result.previewDiagnostic?.action) + '"><span>' + escapeHtml(result.unitCost ?? '无可用成本') + '</span>' + costState + '</td></tr>';
            return row + (expanded ? renderDetail(result) : '');
        }).join('');
    }

    function splitFilterValues(value) {
        return String(value || '')
            .split(/[\s,，;；、]+/)
            .map((item) => item.trim())
            .filter(Boolean);
    }

    function extractQuerySkcs(filters) {
        const source = filters && typeof filters === 'object' ? filters : {};
        const keys = ['sku', 'skc', 'platformSkc', 'platformSKC', 'platformSku', 'platformSKU'];
        for (const key of keys) {
            const values = splitFilterValues(source[key]);
            if (values.length > 0) return values;
        }
        return [];
    }

    function summarizeFilters(filters) {
        const parts = [];
        const candidates = [
            ['sku', 'SKU'], ['orderNo', '单号'], ['storeId', '店铺'],
            ['createTimePeriod', '时间'], ['purchaseStatus', '状态']
        ];
        candidates.forEach(([key, label]) => {
            if (!filters[key]) return;
            if (key === 'sku') {
                const values = splitFilterValues(filters[key]);
                if (values.length > 1) {
                    const preview = values.slice(0, 2).join('、');
                    parts.push(label + '：已选 ' + values.length + ' 个' + (preview ? '（' + preview + (values.length > 2 ? '…' : '') + '）' : ''));
                    return;
                }
            }
            parts.push(label + '：' + String(filters[key]).slice(0, 80) + (String(filters[key]).length > 80 ? '…' : ''));
        });
        return parts.length > 0 ? parts.join('  ·  ') : '当前采购查询未设置额外条件';
    }

    function renderStatus() {
        renderPageContext();
        const scope = document.getElementById('erpa-preview-scope');
        if (scope) scope.textContent = previewScopeLabel() + (lastMeta?.previewContextMessage ? ' · ' + lastMeta.previewContextMessage : ' · 按时间最近三笔，数量加权');
        const status = document.getElementById('erpa-statusbar');
        const footerLeft = document.getElementById('erpa-footer-left');
        const footerRight = document.getElementById('erpa-footer-right');
        if (!status || !footerLeft || !footerRight) return;
        if (collectionTaskState && (!lastMeta?.collectionTaskId || lastMeta.collectionTaskId === collectionTaskState.taskId)) {
            const batches = collectionTaskState.batches || [];
            const issues = batches.filter(batch => ['failed', 'incomplete'].includes(batch.status) || batch.evidenceComplete === false);
            const confirmed = batches.length > 0 && batches.every(batch => batch.status === 'delivered' && batch.evidenceComplete !== false);
            const paused = collectionTaskState.status === 'paused';
            const countSkcs = values => values.reduce((count, batch) => count + batch.platformSkcs.length, 0);
            const label = paused ? '采集已暂停' : issues.length ? '仍有 ' + countSkcs(issues) + ' 个 SKC 成本证据待核对' : confirmed ? '任务成本证据校验通过' : '任务成本证据仍在读取';
            status.innerHTML = '<span class="erpa-status-item ' + (issues.length || paused ? 'erpa-status-warn' : confirmed ? 'erpa-status-ok' : '') + '"><strong>' + escapeHtml(label) + '</strong></span>'
                + '<span class="erpa-status-item">已送达 <strong>' + countSkcs(batches.filter(batch => batch.deliveryId)) + '/' + countSkcs(batches) + ' SKC</strong></span>'
                + '<span class="erpa-status-item">已采用 <strong>' + (collectionTaskState.summary?.adopted || 0) + ' SKU</strong></span>'
                + '<span class="erpa-status-item">当前预览 <strong>' + lastResults.length + ' 个仓库 SKU / ' + lastResults.reduce((count, row) => count + row.mappings.length, 0) + ' 个平台映射</strong></span>';
            footerLeft.textContent = issues.length ? '历史补查项回工作台确认；读取失败或证据缺项才需重试。' : '范围：原工作区、台账月份、店铺及平台 SKU/SKC';
            footerRight.textContent = previewScopeLabel() + ' · 按时间最近三笔，数量加权';
            return;
        }
        if (!lastMeta) {
            updateIdleStatus();
            footerLeft.textContent = '数据链路：目标平台 SKU/SKC → 仓库档案 → 采购证据';
            footerRight.textContent = '严格完整性校验';
            return;
        }
        const incomplete = lastMeta.scopeDirectoryComplete === false || lastMeta.detailFailureCount > 0 || lastMeta.mappingFailureCount > 0;
        status.innerHTML =
            '<span class="erpa-status-item ' + (incomplete ? 'erpa-status-warn' : 'erpa-status-ok') + '"><strong>' +
            (incomplete ? '已完成，但结果可能不完整' : '完整性校验通过') +
            '</strong></span>' +
            '<span class="erpa-status-separator"></span>' +
            '<span class="erpa-status-item">仓库 SKU <strong>' + lastMeta.warehouseSkuCount + '</strong></span>' +
            '<span class="erpa-status-item">平台映射 <strong>' + lastMeta.platformSkuCount + '</strong></span>' +
            (lastMeta.mappingScopeApplied ? '<span class="erpa-status-item">精确范围 <strong>' + lastMeta.platformSkcCount + ' 个 SKC</strong></span>' : '') +
            '<span class="erpa-status-item">有效采购单 <strong>' + lastMeta.validOrderCount + '</strong></span>' +
            '<span class="erpa-status-item">明细 <strong>' + lastMeta.detailCount + '</strong></span>' +
            (lastMeta.skippedOrderCount ? '<span class="erpa-status-item erpa-status-warn">已排除作废单 <strong>' + lastMeta.skippedOrderCount + '</strong></span>' : '') +
            (lastMeta.detailFailureCount ? '<span class="erpa-status-item erpa-status-warn">明细读取失败 <strong>' + lastMeta.detailFailureCount + '</strong></span>' : '') +
            (lastMeta.mappingFailureCount ? '<span class="erpa-status-item erpa-status-warn">平台映射失败 <strong>' + lastMeta.mappingFailureCount + '</strong></span>' : '') +
            (lastMeta.requestContextError ? '<span class="erpa-status-item erpa-status-warn">自动回传上下文异常，本地结果已保留</span>' : '') +
            (lastMeta.excludedMappingCount ? '<span class="erpa-status-item">已排除范围外映射 <strong>' + lastMeta.excludedMappingCount + '</strong></span>' : '') +
            (lastMeta.excludedWarehouseSkuCount ? '<span class="erpa-status-item">未命中仓库SKU <strong>' + lastMeta.excludedWarehouseSkuCount + '</strong></span>' : '') +
            (lastMeta.costWarningCount ? '<span class="erpa-status-item erpa-status-danger">待核对采购 <strong>' + lastMeta.costWarningCount + ' 笔</strong></span>' : '') +
            '<span class="erpa-status-item">有效采购证据 <strong>' + (lastMeta.evidenceRecordCount || 0) + '</strong></span>' +
            '<span class="erpa-status-item">请求分页 <strong>' + (lastMeta.pageSize || PREFERRED_PAGE_SIZE) + ' 条/页</strong>' + (lastMeta.pageSizeFallback ? '（已回退）' : '') + '</span>' +
            '<span class="erpa-status-item">后台实际返回峰值 <strong>' + (lastMeta.maxReturnedPerPage || 0) + ' 条/页</strong></span>' +
            ((lastMeta.pageSize === PREFERRED_PAGE_SIZE && lastMeta.maxReturnedPerPage > 0 && lastMeta.maxReturnedPerPage < PREFERRED_PAGE_SIZE && lastMeta.reportedOrderCount && lastMeta.reportedOrderCount > lastMeta.maxReturnedPerPage)
                ? '<span class="erpa-status-item erpa-status-warn">ERP 可能将每页限制为 ' + lastMeta.maxReturnedPerPage + ' 条，速度受服务端分页上限影响</span>'
                : '') +
            (lastMeta.orderCountMismatch ? '<span class="erpa-status-item erpa-status-warn">ERP 总数参考值与实际页数据不同，已按分页结果完成读取</span>' : '');
        footerLeft.innerHTML = '筛选：<strong>' + escapeHtml(summarizeFilters(lastMeta.filters)) + '</strong>';
        footerRight.textContent = previewScopeLabel() + ' · 不分单号类型 · 按时间最近' + MAX_RECORDS + '条加权 · ' + (lastMeta.durationMs / 1000).toFixed(1) + '秒' + (lastMeta.cacheRestored ? ' · 临时缓存恢复' : '');
    }

    function updateIdleStatus() {
        const status = document.getElementById('erpa-statusbar');
        if (!status || lastMeta) return;
        status.innerHTML = capturedListUrl ?
            '<span class="erpa-status-item erpa-status-ok"><strong>已捕获最近一次采购查询条件</strong></span>' :
            '<span class="erpa-status-item erpa-status-warn"><strong>等待采购页面查询</strong></span>';
    }

    function beginReadProgress(run, label, total, unit) {
        run.readProgress = { label, total, unit, completed: 0, failures: 0, lanes: new Map() };
        setLoading(label, '');
    }

    function setReadLane(run, key, lane) {
        run.readProgress.lanes.set(key, lane);
        setLoading(run.readProgress.label, '');
    }

    function progressRow(label, completed, total, unit = '', id = '') {
        const known = Number.isFinite(total) && total > 0 && completed != null;
        const amount = known ? completed + ' / ' + total + ' ' + unit : completed != null ? '已读 ' + completed + ' ' + unit + ' · 总量待确认' : '等待响应';
        return '<div class="erpa-progress-row"><div><span>' + escapeHtml(label) + '</span><strong>' + escapeHtml(amount) + '</strong></div>' +
            (id ? '<div id="' + id + '" class="erpa-collection-track" role="progressbar" aria-label="' + escapeHtml(label) + '"' + (known ? ' aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + Math.min(total, Math.max(0, completed)) + '"' : ' aria-valuetext="等待进度确认"') + '><span class="erpa-collection-fill" style="width:' + (known ? Math.min(100, Math.max(0, completed / total * 100)) : 0) + '%"></span><span class="erpa-collection-pulse"></span></div>' : '') + '</div>';
    }

    function renderReadProgress() {
        if (!activeRun || readProgressTimer != null) return;
        readProgressTimer = window.setTimeout(() => {
            readProgressTimer = null;
            paintReadProgress();
        }, 100);
    }

    function paintReadProgress() {
        const run = activeRun;
        if (!run) return;
        const host = document.getElementById(run.catalogPhase ? 'erpa-catalog-meters' : 'erpa-loading-meters');
        if (!host) return;
        const batches = run.task?.batches || [];
        let html = '';
        if (batches.length) {
            const total = batches.reduce((n, batch) => n + batch.platformSkcs.length, 0);
            const delivered = batches.filter(batch => batch.deliveryId).reduce((n, batch) => n + batch.platformSkcs.length, 0);
            html += progressRow('成本总回传', delivered, total, 'SKC');
            if (run.catalogPhase) html += progressRow('商品资料检查', batches.filter(batch => ['completed', 'failed'].includes(batch.catalogStatus)).reduce((count, batch) => count + batch.platformSkcs.length, 0), total, 'SKC');
        }
        const state = run.readProgress;
        const stageId = run.catalogPhase ? 'erpa-catalog-stage-progress' : 'erpa-progress-bar';
        html += state ? progressRow(state.label + ' · 当前阶段', state.completed, state.total, state.unit, stageId) : progressRow('正在处理', null, null, '', stageId);
        if (state?.failures) html += '<p class="erpa-progress-warning">已结束项中 ' + state.failures + ' 项证据不完整，回传后单独核对</p>';
        if (state?.lanes.size) {
            html += '<div class="erpa-progress-lanes"><div class="erpa-concurrency"><strong>正在处理 ' + state.lanes.size + ' 个目标</strong><span>实际读取 ' + requestSlots + ' / ' + requestLimit + ' 个请求</span></div>';
            if (Date.now() < throttleUntil || requestLimit < 8) html += '<p class="erpa-progress-warning">ERP 已限流，正在降低并发并等待重试</p>';
            for (const [key, lane] of state.lanes) html += '<div data-progress-lane="' + escapeHtml(key) + '">' + progressRow(lane.title, lane.completed, lane.total, lane.unit) + (lane.meta ? '<small>' + escapeHtml(lane.meta) + '</small>' : '') + '</div>';
            html += '</div>';
        }
        host.innerHTML = html;
    }

    function setLoading(title, meta) {
        const stage = activeRun?.readProgress;
        const description = (activeRun?.batchSkcs?.length ? '正在处理 ' + activeRun.batchSkcs.length + ' 个 SKC · ' : '') + (stage ? stage.completed + ' / ' + stage.total + ' ' + stage.unit + '已处理' : '');
        if (activeRun?.catalogPhase) {
            const status = document.getElementById('erpa-catalog-progress');
            if (status) { status.hidden = false; document.getElementById('erpa-catalog-message').textContent = title + ' · ' + [description, meta].filter(Boolean).join(' · '); }
            renderReadProgress();
            return;
        }
        const loading = document.getElementById('erpa-loading');
        if (!loading) return;
        loading.classList.add('erpa-visible');
        document.getElementById('erpa-loading-title').textContent = title;
        document.getElementById('erpa-loading-meta').textContent = [description, meta].filter(Boolean).join(' · ');
        renderReadProgress();
    }

    function hideLoading() {
        window.clearTimeout(readProgressTimer); readProgressTimer = null;
        const catalog = document.getElementById('erpa-catalog-progress');
        if (catalog) catalog.hidden = true;
        const loading = document.getElementById('erpa-loading');
        if (loading) loading.classList.remove('erpa-visible');
    }

    function showError(error) {
        const panel = document.getElementById('erpa-error');
        if (!panel) return;
        panel.dataset.tone = error?.code === 'ERP_COLLECTION_PAUSED' ? 'paused' : 'error';
        panel.classList.add('erpa-visible');
        document.getElementById('erpa-error-title').textContent = error && error.message ? error.message : '核算失败';
        document.getElementById('erpa-error-message').textContent = error && error.details ? error.details : '';
        document.getElementById('erpa-error-retry').hidden = error?.code === 'ERP_CHECKPOINT_QUERY_UNSUPPORTED'
            || String(error?.details || '').includes('ERP_CHECKPOINT_QUERY_UNSUPPORTED');
    }

    function hideError() {
        const panel = document.getElementById('erpa-error');
        if (panel) panel.classList.remove('erpa-visible');
    }

    function showToast(message, type) {
        const panel = document.querySelector('#erpa-cost-root .erpa-panel');
        if (!panel) return;
        const existing = document.getElementById('erpa-toast');
        if (existing) existing.remove();
        const toast = document.createElement('div');
        toast.id = 'erpa-toast';
        toast.className = 'erpa-toast' + (type === 'error' ? ' erpa-toast-error' : '');
        toast.textContent = message;
        panel.appendChild(toast);
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => toast.remove(), 2600);
    }

    function renderAnomalyBanner() {
        const banner = document.getElementById('erpa-anomaly-banner');
        if (!banner) return;
        const warningCount = lastResults.reduce((sum, result) => sum + Number(resultCostWarnings(result).count || 0), 0);
        if (warningCount === 0) {
            banner.className = 'erpa-anomaly-banner';
            banner.innerHTML = '';
            return;
        }
        banner.className = 'erpa-anomaly-banner erpa-visible';
        const warehouseCount = lastResults.filter(result => resultCostWarnings(result).count > 0).length;
        banner.innerHTML = '<span class="erpa-anomaly-copy"><strong>' + warehouseCount + ' 个仓库 SKU 采购价待核对 · ' + warningCount + ' 笔采购记录</strong>' +
            '<small>请到工作台成本详情确认真实采购价或修正价格，核价完成后自动采用合格 ERP 成本。这里保留采集时的原始预览。</small></span>';
    }

    function updateActionState() {
        const disabled = lastResults.length === 0;
        const copy = document.getElementById('erpa-copy');
        const csv = document.getElementById('erpa-export');
        if (copy) copy.disabled = disabled;
        if (csv) csv.disabled = disabled;
    }

    async function openPanel() {
        if (managedDesktopUi) { createUi(); document.getElementById('erpa-cost-root')?.classList.add('erpa-open'); return window.ShopeersErpTaskPreview.refresh(); }
        const frame = activePurchaseFrame();
        if (frame) {
            closePanel();
            let origin;
            try { origin = new URL(frame.contentWindow.location.href).origin; } catch { origin = new URL(frame.src).origin; }
            frame.contentWindow.postMessage({ type: 'shopeers.erp.openCostPreview' }, origin);
            return;
        }
        const root = document.getElementById('erpa-cost-root');
        if (!root) return;
        root.classList.add('erpa-open');
        await reportExtensionStatus();
        renderAnomalyBanner();
        renderStatus();
        if (isPurchasePage() && !needsLogin() && capturedListUrl && lastResults.length === 0 && !activeRun) {
            try {
                // Read authoritative tasks, including completed ones, before
                // automatic collection; UI refresh is asynchronous and hides them.
                const context = await readPreviewContext(extractQuerySkcs(parseCapturedFilters()), capturedQueryCapturedAt);
                if (context.requestId && window.ShopeersErpDeliveryBridge.collectionTask) {
                    const tasks = await taskOperation({ action: 'list', requestId: context.requestId });
                    if (tasks.tasks?.length) { collectionTaskState = tasks.tasks[0]; updateTaskStatus(collectionTaskState); return; }
                }
                if (context.requestId) {
                    const response = await window.ShopeersErpDeliveryBridge.collectionCheckpoint({ action: 'list', includeCompleted: true });
                    if (!response?.ok) throw new CostError('原任务状态读取失败', '请稍后重试。');
                    const old = response.records?.find(item => item.requestId === context.requestId);
                    if (old) {
                        resumableCheckpoint = old.state === 'completed' ? null : old;
                        taskStage = old.state === 'completed' ? '原任务已完成 · 需要从头读取时选择重新采集全部' : '原任务未完成 · 请使用继续原任务保留进度';
                        renderPageContext();
                        return;
                    }
                }
                if (!activeRun) await calculate(context.requestId || null, false, null, context);
            } catch (error) { showError(error); }
        }
    }

    async function requestRecalculate() {
        if (activeRun || !isPurchasePage() || needsLogin() || !capturedListUrl) return;
        try {
            const filters = parseCapturedFilters();
            const context = await readPreviewContext(extractQuerySkcs(filters), capturedQueryCapturedAt);
            const response = context.requestId ? await window.ShopeersErpDeliveryBridge.collectionCheckpoint({ action: 'list', includeCompleted: true }) : null;
            if (context.requestId && !response?.ok) throw new CostError('原任务状态读取失败', '请稍后重试。');
            const old = response?.records?.find(item => item.requestId === context.requestId);
            const tasks = context.requestId && window.ShopeersErpDeliveryBridge.collectionTask ? await taskOperation({ action: 'list', requestId: context.requestId }) : null;
            const previousTask = tasks?.tasks?.find(task => task.status !== 'stopped');
            if ((old || previousTask || lastResults.length > 0) && !window.confirm('按当前查询重新采集将从零读取 ERP 采购列表、明细和平台 SKU 映射，并开始新的采集尝试。旧待送达结果会保留；旧任务不能覆盖新任务。确定继续吗？')) return;
            if (activeRun) return;
            if (previousTask) {
                await taskOperation({ action: 'control', taskId: previousTask.taskId, control: 'stop' });
                collectionTaskState = null;
            }
            await calculate(context.requestId || null, Boolean(context.requestId), old?.resultDeliveryId || null, context);
        } catch (error) { showError(error); }
    }

    function closePanel() {
        const root = document.getElementById('erpa-cost-root');
        if (root) root.classList.remove('erpa-open');
    }

    async function exportWarehouseHistory() {
        if (activeRun || !isPurchasePage() || needsLogin()) return;
        const warehouses = [...new Set(String(document.getElementById('erpa-history-skus').value).split(/[\s,，;；]+/).map(value => value.trim()).filter(Boolean))];
        const period = resultPolicy.validLedgerPeriod(document.getElementById('erpa-history-period').value);
        if (!warehouses.length || warehouses.length > 20 || !period || !capturedListUrl) { showToast('请先在采购页查询，再填写核价月份和 1 至 20 个准确仓库 SKU。', 'error'); return; }
        const run = { controller: new AbortController(), filters: parseCapturedFilters(), ledgerPeriod: period, catalogPhase: true };
        activeRun = run;
        const button = document.getElementById('erpa-history-export'); button.disabled = true;
        const evidence = [];
        try {
            clearReadCaches();
            for (const warehouse of warehouses) {
                setLoading('仓库历史核价', `只读取 ${warehouse} · ${evidence.length + 1}/${warehouses.length} 个仓库`);
                evidence.push(await readWarehouseEvidence(warehouse, run));
            }
            if (run.controller.signal.aborted) throw new Error('本次仓库核价已取消。');
            if (evidence.some(entry => !entry.evidenceComplete || entry.sourceWarnings.length)) throw new Error('采购证据尚未完整取得，请重试相关仓库；原任务和已采用成本保留。');
            const cached = getResultCache();
            const historicalMappings = (cached?.results || []).flatMap(row => (row.mappings || []).map(mapping => ({ platformSku: mapping.platformSku, platformSkc: mapping.platformSkc, warehouseSku: row.warehouseSku }))).filter(mapping => warehouses.some(warehouse => resultPolicy.canonical(warehouse) === resultPolicy.canonical(mapping.warehouseSku)));
            const payload = { format: 'shopeers-erp-warehouse-history', formatVersion: 1, generatedAt: new Date().toISOString(), ledgerPeriod: period, warehouseSkus: warehouses,
                historicalMappings, warehouseEvidence: { warehouses: evidence }, sourceMeta: { purpose: 'manual_warehouse_history', complete: true, detailFailureCount: 0 } };
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
            link.download = '仓库历史采购证据_' + period + '.json'; link.click();
            window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
            showToast('已导出完整仓库采购证据；在工作台“历史仓库采购补齐”导入，合格缺项同批自动补齐。');
        } catch (error) { showToast(error.message || String(error), 'error'); }
        finally { activeRun = null; button.disabled = false; hideLoading(); renderPageContext(); }
    }

    function createUi() {
        if (!desktopUiResolved) return false;
        if (managedDesktopUi) return window.ShopeersErpTaskPreview.mount();
        if (!document.body || (!isTopFrame && !isPurchasePage())) return false;

        const existingTrigger = document.getElementById('erpa-cost-trigger');
        const existingRoot = document.getElementById('erpa-cost-root');
        if ((existingTrigger || !isTopFrame) && existingRoot) return true;
        if (existingTrigger) existingTrigger.remove();
        document.getElementById('erpa-history-trigger')?.remove();
        if (existingRoot) existingRoot.remove();

        const trigger = document.createElement('button');
        trigger.id = 'erpa-cost-trigger';
        trigger.type = 'button';
        trigger.innerHTML = '<span class="erpa-trigger-icon" aria-hidden="true">▦</span><span>ERP 成本助手</span>';
        trigger.addEventListener('click', openPanel);

        const root = document.createElement('div');
        root.id = 'erpa-cost-root';
        root.innerHTML =
            '<section class="erpa-panel" role="dialog" aria-modal="true" aria-label="SKU 采购成本预览">' +
                '<header class="erpa-header"><div class="erpa-title-wrap">' +
                    '<div class="erpa-title-line"><h2 class="erpa-title">SKU 采购成本预览</h2><span class="erpa-badge">助手 ' + EXTENSION_VERSION + '</span></div>' +
                    '<p class="erpa-subtitle" id="erpa-preview-scope">按台账当月及以前采购，取时间最近三笔；完整证据回传工作台</p></div>' +
                    '<button class="erpa-icon-button" id="erpa-close" type="button" title="关闭" aria-label="关闭">×</button></header>' +
                '<div class="erpa-page-context" id="erpa-page-context" role="status" aria-live="polite"></div>' +
                '<div class="erpa-anomaly-banner" id="erpa-anomaly-banner" role="alert"></div>' +
                '<div class="erpa-toolbar">' +
                    '<input class="erpa-search" id="erpa-search" type="search" autocomplete="off" aria-label="搜索成本结果或异常原因" placeholder="搜索 SKU、SKC、名称、单号或异常原因">' +
                    '<select class="erpa-button" id="erpa-result-filter" aria-label="成本结果筛选"><option value="all">全部结果</option><option value="review">需核对</option></select>' +
                    '<button class="erpa-button erpa-button-primary" id="erpa-recalculate" type="button"><b aria-hidden="true">↻</b><span>重新采集全部</span></button>' +
                    '<button class="erpa-button" id="erpa-supplement-catalog" type="button" hidden><span>补取商品资料</span></button>' +
                    '<button class="erpa-button erpa-button-primary" id="erpa-resume" type="button" hidden>继续原任务</button>' +
                    '<button class="erpa-button" id="erpa-retry-batches" type="button" hidden>重试未完成项</button>' +
                    '<button class="erpa-button" id="erpa-copy" type="button"><b aria-hidden="true">⎘</b><span>复制成本</span></button>' +
                    '<button class="erpa-button" id="erpa-retry-delivery" type="button"><span>重试回传</span></button>' +
                    '<button class="erpa-button" id="erpa-export" type="button"><b aria-hidden="true">⇩</b><span>导出 CSV</span></button></div>' +
                '<details class="erpa-history-review"><summary>高级：按仓库补充采购证据</summary><p>正常采集会自动补查已知历史仓库，并在工作台原成本核对流程确认。仅在缺少可靠历史关联时，按明确仓库补充完整证据；保留原任务进度。</p><label for="erpa-history-skus">仓库 SKU（每行一个，最多20个）</label><textarea class="erpa-search" id="erpa-history-skus" rows="2"></textarea><label for="erpa-history-period">核价月份</label><input id="erpa-history-period" type="month"><button class="erpa-button" id="erpa-history-export" type="button">定向读取并导出证据</button></details>' +
                '<div class="erpa-status-region"><div id="erpa-task-status" role="status" aria-live="polite"></div><div class="erpa-catalog-progress" id="erpa-catalog-progress" hidden><div><span id="erpa-catalog-message" role="status" aria-live="polite"></span><div id="erpa-catalog-meters"></div></div><button class="erpa-button" id="erpa-cancel-catalog" type="button">取消本次补充</button></div>' +
                '<div class="erpa-statusbar" id="erpa-statusbar"></div><p class="erpa-result-scope" id="erpa-result-scope"></p><p class="erpa-result-scope" id="erpa-catalog-state" hidden></p></div>' +
                '<div class="erpa-table-wrap" id="erpa-table-wrap"><table class="erpa-table">' +
                    '<colgroup><col style="width:180px"><col style="width:175px"><col style="width:180px"><col style="width:220px">' +
                    '<col style="width:70px"><col style="width:150px"><col style="width:90px"><col style="width:105px"><col style="width:168px"></colgroup>' +
                    '<thead><tr><th>仓库 SKU</th><th>平台 SKU / SKC</th><th>所选类型 / 采购单号</th><th>产品名称</th>' +
                    '<th>次数</th><th>所选采购日期</th><th>采购量</th><th>采购价(￥)</th><th>预览成本(￥)</th></tr></thead>' +
                    '<tbody id="erpa-table-body"></tbody></table></div>' +
                '<div id="erpa-result-pages" hidden><button class="erpa-button" id="erpa-page-prev" type="button">上一页</button><span id="erpa-page-label"></span><button class="erpa-button" id="erpa-page-next" type="button">下一页</button></div>' +
                '<div class="erpa-empty" id="erpa-empty">暂无核算结果</div>' +
                '<footer class="erpa-footer"><span id="erpa-footer-left"></span><span id="erpa-footer-right"></span></footer>' +
                '<div class="erpa-loading" id="erpa-loading"><div class="erpa-loading-box"><div class="erpa-loading-heading"><div class="erpa-spinner" aria-hidden="true"></div><div>' +
                    '<p class="erpa-loading-title" id="erpa-loading-title" role="status" aria-live="polite"></p><p class="erpa-loading-meta" id="erpa-loading-meta"></p></div></div>' +
                    '<div id="erpa-loading-meters"></div>' +
                    '<div class="erpa-loading-actions"><small>可暂停或停止采集，已送达结果会保留。</small><button class="erpa-button" id="erpa-pause" type="button">暂停</button><button class="erpa-button erpa-button-danger" id="erpa-cancel" type="button">停止</button></div></div></div>' +
                '<div class="erpa-error" id="erpa-error"><div class="erpa-error-box"><h3 class="erpa-error-title" id="erpa-error-title"></h3>' +
                    '<p class="erpa-error-message" id="erpa-error-message"></p><div class="erpa-error-actions">' +
                    '<button class="erpa-button" id="erpa-error-close" type="button">关闭</button>' +
                    '<button class="erpa-button erpa-button-primary" id="erpa-error-retry" type="button">重试</button></div></div></div>' +
            '</section>';

        if (isTopFrame) document.body.appendChild(trigger);
        document.body.appendChild(root);

        const cachedResult = getResultCache();
        if (cachedResult) {
            lastImportEnvelope = cachedResult.importEnvelope || null;
            lastResults = resultPolicy.previewForLedger(cachedResult.results, cachedResult.warehouseEvidence, null);
            lastMeta = Object.assign({}, cachedResult.meta, buildWarningMeta(lastResults), { cacheRestored: true, ledgerPeriod: null });
            lastWarehouseEvidence = cachedResult.warehouseEvidence || null;
            const restoredSnapshot = requestContextPolicy.mergeQuerySnapshot(
                { capturedUrl: capturedListUrl, queryCapturedAt: capturedQueryCapturedAt },
                querySnapshotRestoreAllowed ? {
                    capturedUrl: cachedResult.capturedUrl,
                    queryCapturedAt: cachedResult.queryCapturedAt || cachedResult.meta?.queryCapturedAt,
                    registeredBefore: cachedResult.registeredBefore
                } : {}
            );
            capturedListUrl = restoredSnapshot.capturedUrl;
            capturedQueryCapturedAt = restoredSnapshot.queryCapturedAt;
            const resultDeliveryId = String(cachedResult.resultDeliveryId || '').trim() || makeResultDeliveryId();
            if (!cachedResult.resultDeliveryId) {
                setResultCache(lastResults, lastMeta, lastWarehouseEvidence, capturedListUrl, resultDeliveryId, cachedResult);
            }
            // Delivery retries are owned by extension background storage. Page-origin cache is preview-only.
            if (isPurchasePage()) void restorePreviewContext(cachedResult);
        }

        document.getElementById('erpa-close').addEventListener('click', closePanel);
        document.getElementById('erpa-history-export').addEventListener('click', () => void exportWarehouseHistory());
        document.getElementById('erpa-recalculate').addEventListener('click', requestRecalculate);
        document.getElementById('erpa-supplement-catalog').addEventListener('click', () => {
            const batches = collectionTaskState?.batches || [];
            if (collectionTaskState && catalogAction?.requestId === collectionTaskState.requestId + '-CATALOG'
                && !['stopped', 'completed', 'invalidated'].includes(collectionTaskState.status) && batches.length
                && batches.every(batch => batch.deliveryId) && batches.some(batch => batch.catalogStatus !== 'completed')) void resumeCollection('catalog');
            else void supplementCatalog();
        });
        document.getElementById('erpa-page-prev').addEventListener('click', () => { resultPage = Math.max(0, resultPage - 1); renderResults(); });
        document.getElementById('erpa-page-next').addEventListener('click', () => { resultPage += 1; renderResults(); });
        document.getElementById('erpa-resume').addEventListener('click', () => { void resumeCollection(collectionTaskState?.batches?.every(batch => batch.deliveryId && !['failed', 'incomplete'].includes(batch.status)) ? 'catalog' : 'cost'); });
        document.getElementById('erpa-pause').addEventListener('click', () => { if (activeRun) { activeRun.pauseRequested = true; activeRun.controller.abort(Object.assign(new CostError('采集已暂停'), { code: 'ERP_COLLECTION_PAUSED' })); taskStage = '正在暂停 · 已送达进度保留'; renderPageContext(); } });
        document.getElementById('erpa-retry-batches').addEventListener('click', () => { void resumeCollection('cost', true); });
        void refreshCheckpoint();
        document.getElementById('erpa-copy').addEventListener('click', copyCosts);
        document.getElementById('erpa-retry-delivery').addEventListener('click', async () => {
            const cached = getResultCache();
            if (!cached?.resultDeliveryId) { showToast('请先采集成本证据'); return; }
            try { handleDeliveryStatus(await window.ShopeersErpDeliveryBridge.retry(cached.resultDeliveryId)); }
            catch (error) { showToast(error.message || '回传重试失败', 'error'); }
        });
        document.getElementById('erpa-export').addEventListener('click', exportCsv);
        document.getElementById('erpa-cancel-catalog').addEventListener('click', () => { if (activeRun) { activeRun.cancelledByUser = true; activeRun.controller.abort(); if (activeRun.task) void taskOperation({ action: 'control', taskId: activeRun.task.taskId, control: 'pause' }).catch(() => {}); } });
        document.getElementById('erpa-cancel').addEventListener('click', () => {
            if (activeRun) {
                activeRun.cancelledByUser = true;
                activeRun.controller.abort();
                if (activeRun.task) void taskOperation({ action: 'control', taskId: activeRun.task.taskId, control: 'stop' }).catch(() => {});
                taskStage = '已取消 · 待继续';
                hideLoading();
                renderPageContext();
            }
        });
        document.getElementById('erpa-error-close').addEventListener('click', hideError);
        document.getElementById('erpa-error-retry').addEventListener('click', () => { if (collectionTaskState) void resumeCollection('cost', true); else if (resumableCheckpoint) void resumeCollection(); else void requestRecalculate(); });
        document.getElementById('erpa-search').addEventListener('input', (event) => {
            searchText = event.target.value; resultPage = 0;
            renderResults();
        });
        document.getElementById('erpa-result-filter').value = resultFilter;
        document.getElementById('erpa-result-filter').addEventListener('change', (event) => {
            resultFilter = event.target.value; resultPage = 0; renderResults();
        });
        document.getElementById('erpa-table-body').addEventListener('click', (event) => {
            const row = event.target.closest('.erpa-result-row');
            if (!row) return;
            const sku = row.getAttribute('data-sku');
            if (expandedRows.has(sku)) expandedRows.delete(sku);
            else expandedRows.add(sku);
            renderResults();
        });
        root.addEventListener('click', (event) => {
            if (event.target === root) closePanel();
        });
        if (!documentEventsBound) {
            document.addEventListener('keydown', (event) => {
                if (event.key === 'Escape' && !activeRun) closePanel();
            });
            documentEventsBound = true;
        }

        updateActionState();
        renderAnomalyBanner();
        renderStatus();
        renderResults();
        return true;
    }

    function scheduleUiRepair() {
        if (!isTopFrame && !isPurchasePage()) return;
        if ((!isTopFrame || document.getElementById('erpa-cost-trigger')) && document.getElementById('erpa-cost-root')) return;
        window.clearTimeout(uiRepairTimer);
        uiRepairTimer = window.setTimeout(() => {
            uiRepairTimer = null;
            if (createUi()) schedulePageSizeUpgrade();
        }, 0);
    }

    function watchUiIntegrity() {
        if (uiRepairObserver || !document.documentElement || !window.MutationObserver) return;
        uiRepairObserver = new MutationObserver(scheduleUiRepair);
        uiRepairObserver.observe(document.documentElement, { childList: true, subtree: true });
    }

    function initWhenReady() {
        if (document.body) {
            createUi();
            schedulePageSizeUpgrade();
            watchUiIntegrity();
            void reportExtensionStatus();
            if (collectorRequestId) void pollCollectionTask();
            return;
        }
        document.addEventListener('DOMContentLoaded', () => {
            createUi();
            schedulePageSizeUpgrade();
            watchUiIntegrity();
            void reportExtensionStatus();
            if (collectorRequestId) void pollCollectionTask();
        }, { once: true });
    }

    function reportExtensionStatus() {
        if (!desktopUiResolved || collectorRequestId) return Promise.resolve();
        if (statusReportPending) { statusReportQueued = true; return statusReportPending; }
        statusReportPending = (async () => {
            do { statusReportQueued = false; await performStatusReport(); } while (statusReportQueued);
        })().finally(() => { statusReportPending = null; });
        return statusReportPending;
    }

    async function performStatusReport() {
        if (!isTopFrame && !isPurchasePage()) return;
        const bridge = window.ShopeersErpDeliveryBridge;
        if (!bridge || typeof bridge.reportStatus !== 'function') return;
        try {
            const loginRequired = needsLogin();
            const response = await bridge.reportStatus({
                ready: true,
                sessionState: loginRequired ? 'login_required' : erpSessionState,
                pageState: loginRequired ? 'login_required' : isPurchasePage() ? (capturedListUrl ? 'query_ready' : 'purchase_ready') : 'page_ready',
                queryAvailable: !loginRequired && isPurchasePage() && Boolean(capturedListUrl),
                userAgent: navigator.userAgent,
            });
            bridgeConnection = response?.ok ? 'connected' : 'disconnected';
            if (response?.ok) applyWorkspaceReset(response.workspaceReset);
            if (!managedDesktopUi && !activeRun && response?.ok) await refreshCatalogAction();
        } catch { bridgeConnection = 'disconnected'; }
        finally {
            renderPageContext();
        }
    }

    function handleRouteChange() {
        if (!desktopUiResolved) return;
        if (managedDesktopUi) { createUi(); void reportExtensionStatus(); return; }
        const changed = currentPageUrl !== window.location.href;
        currentPageUrl = window.location.href;
        if (changed) {
            clearReadCaches(); resumableCheckpoint = null; taskStage = '';
            catalogAction = null; catalogActionRevision++;
            querySnapshotRestoreAllowed = false;
            capturedListUrl = '';
            capturedQueryCapturedAt = '';
            if (activeRun) {
                activeRun.cancelledByUser = true;
                activeRun.controller.abort();
                if (activeRun.task) void taskOperation({ action: 'control', taskId: activeRun.task.taskId, control: 'pause' }).catch(() => {});
            }
            if (pageSizeObserver) pageSizeObserver.disconnect();
            pageSizeObserver = null;
            pageSizeObservedBody = null;
        }
        if (!isTopFrame && !isPurchasePage()) closePanel();
        createUi();
        renderPageContext();
        updateIdleStatus();
        schedulePageSizeUpgrade();
        void reportExtensionStatus();
        if (changed) void refreshCheckpoint();
    }

    window.addEventListener('shopeers:erp-v8-route-changed', handleRouteChange);
    window.addEventListener('pageshow', handleRouteChange);
    window.addEventListener('online', () => { void reportExtensionStatus(); });
    window.addEventListener('shopeers:erp-v8-session-observed', (event) => {
        if (!['authenticated', 'login_required'].includes(event.detail?.state)) return;
        erpSessionState = event.detail.state;
        if (erpSessionState === 'login_required') { clearReadCaches(); if (activeRun) activeRun.controller.abort(new CostError('ERP 登录已失效', '请重新登录后继续，目标证据将重新核验。')); }
        if (!isTopFrame) {
            try { window.top.postMessage({ type: 'shopeers.erp.sessionState', state: erpSessionState }, new URL(window.top.location.href).origin); } catch { /* unsupported parent origins receive no signal */ }
        }
        renderPageContext();
        void reportExtensionStatus();
    });
    window.addEventListener('message', (event) => {
        if (isTopFrame && supportedErpUrl(event.origin) && event.data?.type === 'shopeers.erp.sessionState'
            && ['authenticated', 'login_required'].includes(event.data.state)
            && [...document.querySelectorAll('iframe')].some(frame => frame.contentWindow === event.source)) {
            erpSessionState = event.data.state;
            renderPageContext();
            void reportExtensionStatus();
            return;
        }
        if (isTopFrame || event.source !== window.top || !supportedErpUrl(event.origin)
            || event.data?.type !== 'shopeers.erp.openCostPreview' || !isPurchasePage()) return;
        createUi();
        openPanel();
    });

    function initializeUi(managed) {
        const next = Boolean(managed && !collectorRequestId);
        const first = !desktopUiResolved;
        if (!first && managedDesktopUi === next) return;
        const wasOpen = document.getElementById('erpa-cost-root')?.classList.contains('erpa-open');
        if (!first) {
            if (activeRun) {
                activeRun.pauseRequested = true;
                activeRun.controller.abort(Object.assign(new CostError('ERP 连接配置已更新，采集已暂停'), { code: 'ERP_COLLECTION_PAUSED' }));
            }
            pageSizeObserver?.disconnect(); pageSizeObserver = null; pageSizeObservedBody = null;
            document.getElementById('erpa-cost-root')?.remove(); document.getElementById('erpa-cost-trigger')?.remove();
        }
        managedDesktopUi = next;
        desktopUiResolved = true;
        if (first) initWhenReady();
        else {
            createUi();
            if (wasOpen) document.getElementById('erpa-cost-root')?.classList.add('erpa-open');
        }
        window.dispatchEvent(new CustomEvent('shopeers:erp-v8-session-replay-request'));
        schedulePageSizeUpgrade();
        reportExtensionStatus();
        if (first) {
            window.setInterval(reportExtensionStatus, 15000);
            window.setInterval(() => { if (desktopConfigRetry) void refreshDesktopMode(); return pollCollectionTask(); }, 3000);
            console.info(PREFIX, `v${EXTENSION_VERSION} 已在卓麟 ERP 启动`);
        }
    }

    function refreshDesktopMode() {
        if (collectorRequestId || !window.ShopeersErpTaskPreview) return Promise.resolve();
        if (desktopConfigPending) return desktopConfigPending;
        const read = ++desktopConfigRead, revision = desktopConfigRevision;
        const current = () => read === desktopConfigRead && revision === desktopConfigRevision;
        const apply = managed => { if (current()) { desktopConfigRetry = false; initializeUi(managed); } };
        const pending = Promise.resolve().then(() => window.ShopeersErpTaskPreview.isManaged({ onObserved: apply })).then(managed => {
            if (!current()) return;
            if (managed == null) { desktopConfigRetry = true; if (!desktopUiResolved) initializeUi(true); }
            else apply(managed);
        }).catch(() => {
            if (current()) { desktopConfigRetry = true; if (!desktopUiResolved) initializeUi(true); }
        }).finally(() => { if (desktopConfigPending === pending) desktopConfigPending = null; });
        desktopConfigPending = pending;
        return pending;
    }

    if (!collectorRequestId) window.chrome?.storage?.onChanged?.addListener((changes, area) => {
        if (area !== 'local' || !['shopeersErpDesktopTaskUi', 'shopeersErpWorkspaceId'].some(key => Object.hasOwn(changes, key))) return;
        desktopConfigRevision++; desktopConfigRead++; desktopConfigPending = null;
        if (Object.hasOwn(changes, 'shopeersErpDesktopTaskUi')) {
            desktopConfigRetry = false; initializeUi(changes.shopeersErpDesktopTaskUi.newValue === true);
        } else void refreshDesktopMode();
        void reportExtensionStatus();
        if (managedDesktopUi) void window.ShopeersErpTaskPreview.refresh();
    });
    if (collectorRequestId) initializeUi(false);
    else if (window.ShopeersErpTaskPreview) void refreshDesktopMode();
    else initializeUi(false);
}());
