import crypto from 'node:crypto';
import { ERP_ADOPTION_COUNTS } from '../integrations/contracts/erp-adoption-counts.mjs';
import { hasFinishedCostAttemptWithIssues } from '../integrations/contracts/erp-cost-attempt.mjs';

const PREFIX = '/erp/v1/collection-tasks';
const LEASE_MS = 2 * 60 * 60 * 1000;
export const COST_BATCH_SIZE = 5;
const RUNNER_LEASE_MS = 45000;
const canonical = value => String(value ?? '').normalize('NFKC').trim().toUpperCase();
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value ?? null);
const fail = (code, message, status = 409) => { throw Object.assign(new Error(message), { code, status }); };
const timestamp = now => new Date(now).toISOString();
const hash = value => crypto.createHash('sha256').update(stable(value)).digest('hex');

export function normalizeWorkbookLimit(value) {
  if (!['fileBytes', 'expandedBytes', 'sheetRows', 'sheetColumns'].includes(value?.kind)
    || !Number.isSafeInteger(value.limit) || value.limit <= 0
    || !Number.isSafeInteger(value.actual) || value.actual <= value.limit) return null;
  return { kind: value.kind, actual: value.actual, limit: value.limit };
}

export function collectionScopeHash(request) {
  return hash({ workspaceId: request.workspaceId, ledgerId: request.ledgerId, ledgerPeriod: request.ledgerPeriod,
    ledgerVersion: request.ledgerVersion ?? null,
    ...(request.requestKind === 'catalog' ? {sourceProductIds:request.sourceProductIds.toSorted(),catalogOnly:true} : {}),
    ...(request.discoveryTargets ? { discoveryTargets: request.discoveryTargets } : {}),
    ...(request.historyMappings?.length ? { historyMappings: request.historyMappings } : {}),
    skcs: [...new Set((request.platformSkcs ?? []).map(item => canonical(item?.platformSkc ?? item)))].sort(),
    skus: (request.expectedSkus ?? []).map(item => [canonical(item.platformSku), canonical(item.platformSkc), canonical(item.store ?? item.storeName)]).sort((a,b) => stable(a).localeCompare(stable(b))),
  });
}

function requestFor(records, requestId, catalogOnly = false) {
  const request = records.find(item => item.kind === 'request' && item.requestId === requestId && (item.requestKind === 'catalog') === catalogOnly);
  if (catalogOnly) {
    const parents = new Set(request?.expectedSkus?.filter(item=>canonical(item.platformSku)).map(item=>canonical(item.platformSkc)));
    if (!request?.sourceProductIds?.length || request.sourceRequestId || request.ledgerId !== null || !request.platformSkcs?.length
      || request.platformSkcs.some(item=>!parents.has(canonical(item?.platformSkc ?? item)))) {
      fail('ERP_TASK_REQUEST_INVALID', '预存区档案需要已确认的商品和平台 SKU。');
    }
  }
  if (!request || !['registered', 'expired'].includes(request.status)) fail('ERP_TASK_REQUEST_INVALID', '任务关联的账本请求已变更，请从工作台重新开始。');
  return request;
}

function renew(task, request, records, now) {
  const expires = timestamp(now + LEASE_MS);
  task.leaseExpiresAt = expires;
  task.updatedAt = timestamp(now);
  if (task.runnerId) task.runnerLeaseExpiresAt = timestamp(now + RUNNER_LEASE_MS);
  request.leaseExpiresAt = expires;
  request.status = 'registered';
  for (const companion of records) {
    if (companion.kind === 'request' && companion.requestKind === 'catalog' && companion.requestId === `${request.requestId}-CATALOG`
      && companion.sourceRequestId === request.requestId && companion.workspaceId === request.workspaceId && ['registered','expired'].includes(companion.status)) {
      companion.leaseExpiresAt = expires; companion.status = 'registered';
    }
  }
}

function refresh(task) {
  const count = predicate => task.batches.filter(predicate).reduce((sum, batch) => sum + batch.platformSkcs.length, 0);
  task.summary = { total: count(() => true), collected: count(batch => !!batch.collectedAt), delivered: count(batch => !!batch.deliveryId),
    adopted: task.batches.reduce((sum, batch) => sum + (batch.adoption?.adoptedCount ?? 0), 0),
    manualEffective: task.batches.reduce((sum, batch) => sum + (batch.adoption?.manualEffectiveCount ?? 0), 0),
    adoptedUnit: 'SKU', failedBatches: task.batches.filter(batch => ['failed','incomplete'].includes(batch.status)).length,
    totalBatches: task.batches.length, deliveredBatches: task.batches.filter(batch => !!batch.deliveryId).length };
  if (task.catalogOnly) {
    task.summary.failedBatches = task.batches.filter(batch=>batch.catalogStatus === 'failed').length;
    task.summary.catalogCompleted = count(batch=>batch.catalogStatus === 'completed');
    return task;
  }
  if (task.status === 'running' && task.batches.every(batch => ['delivered', 'failed', 'incomplete'].includes(batch.status))) {
    task.status = task.batches.every(batch => batch.status === 'delivered') ? 'cost_complete' : 'partial';
  }
  if (task.catalogMode === 'after_costs' && task.status === 'cost_complete' && !task.batches.some(batch => batch.catalogStatus)) {
    task.phase = task.batches.every(batch => batch.adoptionReportedAt) ? 'catalog_ready' : 'cost_adoption';
  }
  return task;
}

export function collectionCostsSettled(task) {
  return !task.recoveryRequired && !['paused', 'stopped', 'invalidated'].includes(task.status)
    && task.batches.length > 0 && task.batches.every(batch => batch.status === 'delivered' && batch.deliveryId && batch.adoptionReportedAt);
}

// Reconstruct metadata from the durable cost receipt, never from a fresh ERP
// lookup or a different attempt. Financial values are not sent back as catalog.
export function collectionCatalogSeed(batch) {
  const results = new Map();
  for (const row of batch.rows ?? []) {
    if (!row.platformSku || !row.platformSkc || !row.warehouseSku) continue;
    const key = canonical(row.warehouseSku);
    let result = results.get(key);
    if (!result) {
      result = { warehouseSku: row.warehouseSku, name: row.productName ?? row.name, imageUrl: row.imageUrl,
        supplierName: row.supplierName, supplierNames: row.supplierNames,
        supplier1688Links: row.supplier1688Links, purchaseCatalog: row.purchaseCatalog,
        mappings: [], catalogMappings: [], catalogMappingsComplete: batch.sourceMeta?.scopeDirectoryComplete === true
          && !batch.sourceMeta?.mappingFailureCount
          && (row.catalogMappingsComplete === true || row.catalogMappingsComplete !== false && batch.sourceMeta?.collectionMethod !== 'bulk_export') };
      results.set(key, result);
    }
    const mapping = { platformSku: row.platformSku, platformSkc: row.platformSkc, warehouseSku: row.warehouseSku,
      productName: row.productName ?? row.name, imageUrl: row.imageUrl, attribute: row.attribute };
    result.mappings.push(mapping);
    if (row.catalogMappingsComplete === false || batch.sourceMeta?.collectionMethod === 'bulk_export' && row.catalogMappingsComplete !== true) result.catalogMappingsComplete = false;
    result.catalogMappings.push(...(row.catalogMappings?.length ? row.catalogMappings : [mapping]));
  }
  return { results: [...results.values()], warehouseEvidence: { formatVersion: 1, warehouses: Array.isArray(batch.warehouseEvidence) ? batch.warehouseEvidence : batch.warehouseEvidence?.warehouses ?? [] },
    directoryComplete: batch.sourceMeta?.scopeDirectoryComplete === true };
}

function finishCatalogRun(task) {
  if (!task.catalogOnly || task.status !== 'running'
    || !task.batches.every(batch => ['completed', 'failed'].includes(batch.catalogStatus))) return false;
  task.status = refresh(task).summary.failedBatches ? 'partial' : 'completed';
  return true;
}

export function recoverCollectionTasks(records, instanceId, now = Date.now()) {
  let changed = false;
  for (const task of records.filter(item => item.kind === 'collection-task')) {
    const unfinishedCatalog = ['cost_complete','partial'].includes(task.status)
      && task.batches.some(batch => batch.deliveryId && batch.catalogStatus !== 'completed');
    const lostRunner = task.runnerId && Date.parse(task.runnerLeaseExpiresAt) <= now;
    const needsRecovery = task.instanceId !== instanceId || Date.parse(task.leaseExpiresAt) <= now || lostRunner;
    if (!needsRecovery) continue;
    if (finishCatalogRun(task) || task.runnerId && task.catalogMode === 'on_demand' && hasFinishedCostAttemptWithIssues(task)) {
      // Closing the app between the last lookup and release leaves a stale
      // executor. Keep the finished outcome and allow an explicit retry.
      delete task.runnerId; delete task.runnerLeaseExpiresAt; changed = true;
    } else if (task.status === 'running' || task.status === 'ready' || unfinishedCatalog && (task.catalogMode !== 'on_demand' || task.runnerId)) {
      task.status = 'paused'; task.recoveryRequired = true; task.updatedAt = timestamp(now); changed = true;
      delete task.runnerId; delete task.runnerLeaseExpiresAt;
    }
  }
  return changed;
}

function resetAttempt(batch) {
  batch.status = 'pending'; batch.attemptId = null;
  // Historical envelopes remain in the inbox; only the current attempt's
  // references are detached so an old receipt cannot skip fresh ERP reads.
  for (const field of ['resultDeliveryId', 'deliveryId', 'collectedAt', 'deliveredAt', 'evidenceComplete', 'error', 'adoption', 'adoptionReportedAt', 'catalogStatus', 'catalogUpdatedAt', 'catalogError']) delete batch[field];
}

function splitPendingBatches(task) {
  if (task.costFlow === 'task') return;
  task.batches = task.batches.flatMap(batch => {
    if (batch.status !== 'pending' || batch.platformSkcs.length <= COST_BATCH_SIZE || batch.resultDeliveryId || batch.deliveryId) return [batch];
    const chunks = [];
    for (let i = 0; i < batch.platformSkcs.length; i += COST_BATCH_SIZE) chunks.push({
      batchId: i === 0 ? batch.batchId : `${batch.batchId}:part:${crypto.randomUUID()}`,
      platformSkcs: batch.platformSkcs.slice(i, i + COST_BATCH_SIZE), status: 'pending', attemptId: null,
    });
    return chunks;
  });
}

function partitionRunningBatch(task, batch, payload, now) {
  if (task.executionProtocol !== 2 || task.costFlow !== 'task') fail('ERP_TASK_PARTITION_UNSUPPORTED', '当前任务不支持按异常范围拆分。');
  if (task.status !== 'running' || task.runMode !== 'cost'
    || !Number.isFinite(Date.parse(task.runnerLeaseExpiresAt)) || Date.parse(task.runnerLeaseExpiresAt) <= now) {
    fail('ERP_TASK_NOT_RUNNING', '任务未在有效的成本执行期间，不能拆分范围。');
  }
  if (!payload.attemptId || payload.attemptId !== batch.attemptId) fail('ERP_TASK_STALE_ATTEMPT', '旧尝试不能拆分当前范围。');
  if (batch.status !== 'running' || batch.deliveryId || batch.resultDeliveryId || batch.collectedAt) fail('ERP_TASK_BATCH_TERMINAL', '已采集或已送达的结果不能拆分。');
  const groups = payload.groups;
  const original = new Map(batch.platformSkcs.map(skc => [canonical(skc), skc]));
  if (!Array.isArray(groups) || groups.length < 2 || groups.length > original.size) fail('ERP_TASK_PARTITION_INVALID', '拆分必须包含至少两个非空范围。', 400);
  const seen = new Set();
  const normalized = groups.map(group => {
    if (!group || !Array.isArray(group.platformSkcs) || !group.platformSkcs.length
      || !['bulk', 'legacy'].includes(group.sourceMode)
      || group.fallbackReason != null && (typeof group.fallbackReason !== 'string' || !/^[a-z_]{1,80}$/.test(group.fallbackReason))) {
      fail('ERP_TASK_PARTITION_INVALID', '拆分范围、来源方式或原因格式无效。', 400);
    }
    const platformSkcs = group.platformSkcs.map(value => {
      if (typeof value !== 'string' || !canonical(value)) fail('ERP_TASK_PARTITION_INVALID', '拆分范围缺少有效的 SKC。', 400);
      const key = canonical(value);
      if (!original.has(key) || seen.has(key)) fail('ERP_TASK_PARTITION_INVALID', '拆分范围重复或超出原任务。', 400);
      seen.add(key);
      return original.get(key);
    });
    return { platformSkcs, sourceMode: group.sourceMode,
      ...(group.fallbackReason == null ? {} : { fallbackReason: group.fallbackReason }) };
  });
  if (seen.size !== original.size) fail('ERP_TASK_PARTITION_INVALID', '拆分范围未覆盖全部原目标。', 400);
  const workbookLimit = normalizeWorkbookLimit(payload.workbookLimit);
  if (payload.workbookLimit != null) {
    const middle = Math.ceil(batch.platformSkcs.length / 2);
    if (!workbookLimit || normalized.length !== 2 || normalized[0].platformSkcs.length !== middle
      || normalized.some(group => group.sourceMode !== 'bulk' || group.fallbackReason !== 'workbook_too_large')
      || normalized.flatMap(group => group.platformSkcs).some((skc, index) => skc !== batch.platformSkcs[index])) {
      fail('ERP_TASK_PARTITION_INVALID', '采购表超限时须按原顺序对半拆分并重新批量导出。', 400);
    }
  }
  // Validate every group before touching the task. Retire the original attempt
  // so a delayed result cannot overlap any newly assigned scope.
  const batches = normalized.map(group => {
    // A workbook split changes the ERP query. A receipt split keeps its verified source scope.
    const bulkExportSkcs = workbookLimit ? group.platformSkcs : batch.bulkExportSkcs;
    return { ...group, batchId: `${task.taskId}:part:${crypto.randomUUID()}`,
      ...(group.sourceMode === 'bulk' && bulkExportSkcs ? { bulkExportSkcs } : {}),
      ...(workbookLimit || batch.parentWorkbookLimit ? { parentWorkbookLimit: workbookLimit || batch.parentWorkbookLimit } : {}),
      parentBatchId: batch.batchId, status: 'pending', attemptId: null };
  });
  if (workbookLimit && !task.firstWorkbookLimit) task.firstWorkbookLimit = { ...workbookLimit, skcCount: batch.platformSkcs.length };
  task.batches.splice(task.batches.indexOf(batch), 1, ...batches);
  task.updatedAt = timestamp(now);
  return { status: 200, body: { task: refresh(task), batches } };
}

export function handleCollectionTaskRequest(records, { method, url, payload = {}, instanceId, now = Date.now() }) {
  if (!url.pathname.startsWith(PREFIX)) return null;
  const requestedWorkspace = String(payload.workspaceId ?? url.searchParams.get('workspaceId') ?? '').trim();
  if (!requestedWorkspace) fail('ERP_TASK_WORKSPACE_REQUIRED', '任务操作缺少工作区。', 400);
  const parts = url.pathname.slice(PREFIX.length).split('/').filter(Boolean).map(decodeURIComponent);
  if (!parts.length && method === 'GET') {
    const tasks = records.filter(item => item.kind === 'collection-task' && ['workspaceId','ledgerId','requestId'].every(key => !url.searchParams.get(key) || item[key] === url.searchParams.get(key)));
    const progressOnly = url.searchParams.get('view') === 'progress';
    const sorted = tasks.toSorted((left,right) => String(right.createdAt).localeCompare(String(left.createdAt)));
    return { status: 200, body: { tasks: sorted.map(task => {
      if (!progressOnly) return refresh(structuredClone(task));
      const { requestSnapshot, ...header } = task;
      return refresh({ ...header, expectedSkus: task.expectedSkus ?? requestSnapshot?.expectedSkus ?? [] });
    }) } };
  }
  if (!parts.length && method === 'POST') {
    if (payload.costFlow != null && (payload.executionProtocol !== 2 || payload.costFlow !== 'task')) fail('ERP_TASK_MODE_INVALID', '成本任务执行方式无效。', 400);
    const catalogOnly = payload.catalogOnly === true;
    if (catalogOnly && (payload.costFlow != null || payload.executionProtocol !== 2 || payload.executionTarget !== 'desktop' || payload.catalogMode !== 'on_demand')) {
      fail('ERP_TASK_MODE_INVALID','预存区只支持桌面档案采集。',400);
    }
    const request = requestFor(records, payload.requestId, catalogOnly);
    if (requestedWorkspace !== request.workspaceId) fail('ERP_TASK_WORKSPACE_MISMATCH', '任务工作区不匹配。', 403);
    if (request.status !== 'registered') fail('ERP_TASK_REQUEST_EXPIRED', '请求已过期，请在工作台重新核对范围后继续。');
    const filters = payload.filters && typeof payload.filters === 'object' && !Array.isArray(payload.filters) ? payload.filters : {};
    if (JSON.stringify(filters).length > 20000) fail('ERP_TASK_FILTERS_INVALID', '查询条件过大。', 400);
    const existing = records.find(item => item.kind === 'collection-task' && item.requestId === request.requestId && item.status !== 'stopped');
    if (existing) {
      if (hash(existing.filters) !== hash(filters) || existing.scopeHash !== collectionScopeHash(request)) fail('ERP_TASK_SCOPE_CHANGED', '任务查询条件或账本范围已变化。');
      return { status: 200, body: { task: refresh(existing), idempotent: true } };
    }
    const skcs = [...new Map(request.platformSkcs.map(item => [canonical(item?.platformSkc ?? item), String(item?.platformSkc ?? item).trim()])).values()];
    const coordinated = payload.executionProtocol === 2;
    const task = { kind: 'collection-task', schemaVersion: 1, taskId: crypto.randomUUID(), requestId: request.requestId,
      workspaceId: request.workspaceId, ledgerId: request.ledgerId, ledgerPeriod: request.ledgerPeriod, ledgerVersion: request.ledgerVersion ?? null,
      requestSnapshot: structuredClone(request), expectedSkus: structuredClone(request.expectedSkus ?? []), scopeHash: collectionScopeHash(request),
      filters: structuredClone(filters), queryCapturedAt: payload.queryCapturedAt ?? timestamp(now), status: 'paused', phase: 'cost',
      createdAt: timestamp(now), updatedAt: timestamp(now), instanceId, batches: [] };
    if (coordinated) Object.assign(task, { executionProtocol: 2, catalogMode: payload.catalogMode === 'after_costs' ? 'after_costs' : 'on_demand', runMode: 'cost',
      ...(payload.costFlow === 'task' ? { costFlow: 'task' } : {}), ...(payload.executionTarget === 'desktop' ? { executionTarget: 'desktop' } : {}) });
    if (request.discoveryTargets) task.discoverVariants = true;
    if (catalogOnly) Object.assign(task,{catalogOnly:true,phase:'catalog',runMode:'catalog'});
    const batchSize = catalogOnly ? 20 : task.costFlow === 'task' ? Math.max(1, skcs.length) : coordinated ? COST_BATCH_SIZE : 20;
    for (let i = 0; i < skcs.length; i += batchSize) task.batches.push({ batchId: `${task.taskId}:${i / batchSize + 1}`, platformSkcs: skcs.slice(i,i+batchSize), status: catalogOnly ? 'catalog' : 'pending', attemptId: null });
    records.push(refresh(task));
    return { status: 201, body: { task } };
  }
  const task = records.find(item => item.kind === 'collection-task' && item.taskId === parts[0]);
  if (!task) fail('ERP_TASK_NOT_FOUND', '采集任务不存在。', 404);
  if (requestedWorkspace !== task.workspaceId) fail('ERP_TASK_WORKSPACE_MISMATCH', '任务工作区不匹配。', 403);
  if (method === 'GET' && parts.length === 1) return { status: 200, body: { task: refresh(structuredClone(task)) } };
  if (method === 'GET' && parts[1] === 'batches' && parts[3] === 'catalog-seed') {
    if (task.catalogOnly) fail('ERP_TASK_MODE_INVALID','预存区档案没有成本收件。');
    if (collectionScopeHash(requestFor(records, task.requestId)) !== task.scopeHash) fail('ERP_TASK_SCOPE_CHANGED', '任务账本范围已变化。');
    const batch = task.batches.find(item => item.batchId === parts[2]);
    if (!batch || batch.attemptId !== url.searchParams.get('attemptId')) fail('ERP_TASK_STALE_ATTEMPT', '资料种子的批次尝试已变化。');
    if (!task.runnerId || task.runnerId !== url.searchParams.get('runnerId')) fail('ERP_TASK_RUNNER_CHANGED', '执行者已变化。');
    const onDemand = task.catalogMode === 'on_demand' && task.runMode === 'catalog' && !task.recoveryRequired
      && !['paused', 'stopped', 'invalidated'].includes(task.status) && batch.deliveryId && ['delivered', 'incomplete'].includes(batch.status);
    if (!onDemand && !collectionCostsSettled(task)) fail('ERP_TASK_COST_FIRST', '全部成本采集和本机核算完成后才能统一整理资料。');
    const receipt = records.find(item => item.kind === 'batch' && item.deliveryId === batch.deliveryId
      && item.workspaceId === task.workspaceId && item.requestId === task.requestId);
    if (!receipt) fail('ERP_TASK_RECEIPT_NOT_FOUND', '资料种子没有对应的持久成本收件。');
    return { status: 200, body: { catalogSeedReceipt: receipt.deliveryId } };
  }
  if (method !== 'POST') fail('METHOD_NOT_ALLOWED', '不支持的任务操作。', 405);
  if (parts[1] === 'control') {
    const action = payload.action;
    if (task.catalogOnly && (payload.requestId && payload.requestId !== task.requestId
      || action === 'request_resume' && payload.mode !== 'catalog'
      || payload.catalogMode && payload.catalogMode !== 'on_demand'
      || payload.progress && payload.progress.phase !== 'catalog')) fail('ERP_TASK_MODE_INVALID','预存区任务只能按原范围获取档案。',400);
    if (['request_resume', 'claim', 'release', 'reconnect'].includes(action)) {
      if (action === 'release') {
        if (!payload.runnerId || payload.runnerId !== task.runnerId) fail('ERP_TASK_RUNNER_CHANGED', '执行者已变化，请刷新任务状态。');
        delete task.runnerId; delete task.runnerLeaseExpiresAt;
        if (!finishCatalogRun(task)) refresh(task);
        if (task.status === 'running') { task.status = 'paused'; task.recoveryRequired = true; }
        if (task.catalogMode === 'after_costs' && task.batches.some(batch => batch.catalogStatus === 'running')) {
          task.status = 'paused'; task.recoveryRequired = true;
          for (const batch of task.batches) if (batch.catalogStatus === 'running') {
            batch.catalogStatus = 'failed'; batch.catalogError = '资料整理已中断；成本保留，可继续原任务复用暂存资料。';
          }
        }
        task.updatedAt = timestamp(now);
        return { status: 200, body: { task: refresh(task) } };
      }
      const request = requestFor(records, task.requestId, task.catalogOnly);
      if (payload.requestId && payload.requestId !== task.requestId || collectionScopeHash(request) !== task.scopeHash
        || payload.filters && hash(payload.filters) !== hash(task.filters)) fail('ERP_TASK_SCOPE_CHANGED', '任务月份、店铺、SKU/SKC 或导入版本已变化，请从当前账本重新准备采集。');
      const reopenCatalog = task.status === 'completed' && action === 'request_resume' && payload.mode === 'catalog'
        && task.batches.length > 0 && (task.catalogOnly || task.batches.every(batch => batch.deliveryId))
        && (payload.refreshCatalog === true || task.batches.some(batch => batch.catalogStatus !== 'completed'));
      if (['stopped', 'completed', 'invalidated'].includes(task.status) && !reopenCatalog) fail('ERP_TASK_STOPPED', '任务已结束，请从当前账本准备新任务。');
      if (action === 'reconnect') {
        if (task.executionProtocol !== 2 || task.executionTarget !== 'desktop' || task.status !== 'ready' || task.runnerId
          || !payload.resumeRequestId || payload.resumeRequestId !== task.resumeRequestId) fail('ERP_TASK_HANDOFF_CHANGED', '任务接收状态已变化，请读取最新状态。');
        if (payload.catalogMode != null) {
          if (!['on_demand', 'after_costs'].includes(payload.catalogMode)) fail('ERP_TASK_MODE_INVALID', '商品资料整理方式无效。', 400);
          task.catalogMode = payload.catalogMode;
        }
        task.resumeRequestId = crypto.randomUUID(); task.resumeRequestedAt = timestamp(now);
        renew(task, request, records, now);
        return { status: 200, body: { task: refresh(task) } };
      }
      if (request.status === 'expired' && payload.scopeHash !== task.scopeHash) fail('ERP_TASK_REVALIDATION_REQUIRED', '任务已过期，请在工作台核对当前账本后点击继续原任务。');
      if (action === 'request_resume') {
        if (payload.catalogMode != null && !['on_demand', 'after_costs'].includes(payload.catalogMode)) fail('ERP_TASK_MODE_INVALID', '商品资料整理方式无效。', 400);
        if (payload.executionTarget === 'desktop') task.executionTarget = 'desktop';
        const mode = payload.mode ?? 'cost';
        if (payload.deliveryOnly != null && (typeof payload.deliveryOnly !== 'boolean' || mode !== 'cost')) fail('ERP_TASK_MODE_INVALID', '暂存回传方式无效。', 400);
        if (!['cost', 'catalog'].includes(mode) || payload.retryFailed != null && typeof payload.retryFailed !== 'boolean'
          || payload.refreshCatalog != null && (typeof payload.refreshCatalog !== 'boolean' || mode !== 'catalog')) fail('ERP_TASK_MODE_INVALID', '任务继续方式无效。', 400);
        if (mode === 'catalog' && !task.catalogOnly && task.batches.some(batch => !batch.deliveryId)) fail('ERP_TASK_COST_FIRST', '请先完成成本采集，再按需补齐商品资料。');
        if (mode === 'catalog' && task.catalogMode === 'after_costs' && task.batches.some(batch => batch.status !== 'delivered')) fail('ERP_TASK_COST_FIRST', '成本证据尚未完整，请先重试失败批次。');
        if (!reopenCatalog && (task.runnerId && Date.parse(task.runnerLeaseExpiresAt) > now && task.status !== 'paused'
          || task.status === 'ready' && task.runMode === mode && !payload.retryFailed
            && (!payload.catalogMode || payload.catalogMode === task.catalogMode))) return { status: 200, body: { task: refresh(task), idempotent: true } };
        if (payload.deliveryOnly) task.deliveryOnly = true; else delete task.deliveryOnly;
        if (mode === 'cost') for (const batch of task.batches) {
          if (batch.status === 'running' || !task.deliveryOnly && payload.retryFailed && ['failed', 'incomplete'].includes(batch.status)) resetAttempt(batch);
        }
        if (payload.refreshCatalog) for (const batch of task.batches) {
          delete batch.catalogStatus; delete batch.catalogError; delete batch.catalogUpdatedAt;
        }
        if (task.catalogOnly) {
          delete task.progress;
          for (const batch of task.batches) {
            if (batch.catalogStatus === 'completed') continue;
            batch.attemptId = crypto.randomUUID();
            delete batch.catalogStatus; delete batch.catalogError; delete batch.catalogUpdatedAt;
            delete batch.catalogDeliveryId; delete batch.catalogUnmatchedSkcs;
          }
        }
        if (mode === 'cost') splitPendingBatches(task);
        Object.assign(task, { executionProtocol: 2, catalogMode: payload.catalogMode ?? (task.catalogMode === 'after_costs' ? 'after_costs' : 'on_demand'), runMode: mode, status: 'ready', recoveryRequired: false,
          resumeRequestId: crypto.randomUUID(), resumeRequestedAt: timestamp(now), instanceId });
        delete task.runnerId; delete task.runnerLeaseExpiresAt; delete task.pauseReason;
      } else {
        if (task.executionTarget === 'desktop' && payload.executionRole !== 'desktop') fail('ERP_TASK_ROLE_MISMATCH', '该任务由工作台后台执行，请从工作台继续。');
        if (task.executionProtocol !== 2 || task.status !== 'ready' || payload.resumeRequestId !== task.resumeRequestId) fail('ERP_TASK_ALREADY_CLAIMED', '任务已由其他页面接续或继续请求已失效，请查看统一任务状态。');
        if (typeof payload.runnerId !== 'string' || payload.runnerId.length < 8 || payload.runnerId.length > 200) fail('ERP_TASK_RUNNER_INVALID', '缺少有效执行者标识。', 400);
        if (records.some(item => item.kind === 'collection-task' && item.taskId !== task.taskId && item.workspaceId === task.workspaceId
          && item.runnerId && !['paused', 'stopped', 'completed', 'invalidated'].includes(item.status) && Date.parse(item.runnerLeaseExpiresAt) > now)) fail('ERP_TASK_OTHER_RUNNING', '当前工作区已有任务正在采集，本任务等待执行。');
        // The upgraded helper can continue an older task without rereading its
        // durable cost batches. Older helpers keep their existing protocol.
        if (payload.catalogMode != null) {
          if (!['on_demand','after_costs'].includes(payload.catalogMode)) fail('ERP_TASK_MODE_INVALID', '商品资料整理方式无效。', 400);
          task.catalogMode = payload.catalogMode;
        }
        task.runnerId = payload.runnerId; task.status = 'running';
      }
      renew(task, request, records, now);
      return { status: 200, body: { task: refresh(task) } };
    }
    if (['resume','retry_failed','heartbeat'].includes(action)) {
      if (task.executionProtocol === 2 && action !== 'heartbeat') fail('ERP_TASK_USE_COORDINATED_RESUME', '请更新 ERP 助手，使用统一的继续原任务入口。');
      if (task.executionProtocol === 2 && (!task.runnerId || payload.runnerId !== task.runnerId)) fail('ERP_TASK_RUNNER_CHANGED', '执行者已变化，请刷新任务状态。');
      const request = requestFor(records, payload.requestId ?? task.requestId, task.catalogOnly);
      if (collectionScopeHash(request) !== task.scopeHash || (payload.filters && hash(payload.filters) !== hash(task.filters))) fail('ERP_TASK_SCOPE_CHANGED', '店铺、月份、SKU/SKC、查询条件或台账导入版本已变化，请新建采集任务。');
      if (action === 'heartbeat' && (task.status === 'stopped' || task.recoveryRequired || request.status !== 'registered')) fail('ERP_TASK_RESUME_REQUIRED', '需要核对范围并点击继续。');
      if (action === 'heartbeat' && payload.progress !== undefined) {
        const progress = payload.progress;
        if (progress == null) task.progress = null;
        else {
          if (typeof progress.label !== 'string' || !Number.isSafeInteger(progress.completed) || progress.completed < 0
            || progress.completed > 100000000 || progress.total != null && (!Number.isSafeInteger(progress.total) || progress.total < progress.completed || progress.total > 100000000)
            || !['cost', 'catalog'].includes(progress.phase)) fail('ERP_TASK_PROGRESS_INVALID', '采集进度格式无效。', 400);
          task.progress = { label: progress.label.slice(0, 100), completed: progress.completed, total: progress.total ?? null,
            unit: String(progress.unit ?? '').slice(0, 20), phase: progress.phase, updatedAt: timestamp(now) };
        }
      }
      if (task.status === 'stopped') fail('ERP_TASK_STOPPED', '任务已停止，请新建采集任务。');
      if (request.status === 'expired' && payload.scopeHash !== task.scopeHash) fail('ERP_TASK_REVALIDATION_REQUIRED', '过期任务需要工作台核对当前账本范围。');
      task.requestId = request.requestId; task.requestSnapshot = structuredClone(request); task.instanceId = instanceId;
      if (action !== 'heartbeat') {
        if (task.status === 'running' && !task.recoveryRequired) return { status: 200, body: { task: refresh(task), idempotent: true } };
        for (const batch of task.batches) if (batch.status === 'running' || (action === 'retry_failed' && ['failed','incomplete'].includes(batch.status))) {
          resetAttempt(batch);
        }
        task.status = 'running'; task.recoveryRequired = false; delete task.pauseReason;
      }
      renew(task, request, records, now);
    } else if (action === 'pause' || action === 'stop') {
      if (payload.reason != null && (action !== 'pause' || !['ERP_SERVICE_UNAVAILABLE', 'ERP_PERMISSION_REQUIRED', 'ERP_DELIVERY_FAILED'].includes(payload.reason?.code))) fail('ERP_TASK_PAUSE_REASON_INVALID', '暂停原因格式无效。', 400);
      task.status = action === 'pause' ? 'paused' : 'stopped'; task.updatedAt = timestamp(now);
      if (payload.reason) task.pauseReason = { code: payload.reason.code, message: String(payload.reason.message || (payload.reason.code === 'ERP_PERMISSION_REQUIRED'
        ? 'ERP 店铺权限校验未通过，请检查采购查询后继续原任务。' : payload.reason.code === 'ERP_DELIVERY_FAILED'
          ? '成本回传尚未确认，请继续原任务核对原结果。' : 'ERP 服务暂不可用，请在服务恢复后继续原任务。')).slice(0, 500), at: timestamp(now) };
      else delete task.pauseReason;
    } else fail('ERP_TASK_ACTION_INVALID', '未知任务操作。', 400);
    return { status: 200, body: { task: refresh(task) } };
  }
  if (parts[1] === 'batches' && parts[2]) {
    const batch = task.batches.find(item => item.batchId === parts[2]);
    if (!batch) fail('ERP_TASK_BATCH_NOT_FOUND', '任务批次不存在。', 404);
    if (task.status === 'stopped' || task.recoveryRequired) fail('ERP_TASK_NOT_RUNNING', '任务已经停止或等待恢复。');
    if (task.executionProtocol === 2 && (!task.runnerId || payload.runnerId !== task.runnerId)) fail('ERP_TASK_RUNNER_CHANGED', '执行者已变化，旧页面不能继续写入任务。');
    const request = requestFor(records, task.requestId, task.catalogOnly);
    if (task.catalogOnly) {
      if (request.status !== 'registered' || collectionScopeHash(request) !== task.scopeHash) fail('ERP_TASK_SCOPE_CHANGED', '预存区档案范围已变化。');
      if (task.status !== 'running' || task.runMode !== 'catalog') fail('ERP_TASK_NOT_RUNNING','预存区档案已暂停或停止。');
      if (!['catalog_running','catalog_completed','catalog_failed'].includes(payload.state)) fail('ERP_TASK_MODE_INVALID','预存区任务不能采集成本。');
      if (batch.catalogStatus === 'completed' || (payload.state !== 'catalog_running' && batch.catalogStatus !== 'running')) fail('ERP_TASK_BATCH_TERMINAL','资料批次状态已变化。');
      if (payload.state === 'catalog_completed' && !batch.catalogDeliveryId) fail('ERP_TASK_CATALOG_UNDELIVERED','本机尚未确认收到档案。');
    }
    if (payload.state === 'partition') {
      if (request.status !== 'registered' || collectionScopeHash(request) !== task.scopeHash) fail('ERP_TASK_SCOPE_CHANGED', '任务账本范围或有效期已变化，不能拆分旧范围。');
      return partitionRunningBatch(task, batch, payload, now);
    }
    if (['catalog_running','catalog_completed','catalog_failed'].includes(payload.state)) {
      if (task.catalogMode === 'after_costs' && !collectionCostsSettled(task)) fail('ERP_TASK_COST_FIRST', '全部成本采集和本机核算完成后才能统一整理资料。');
      if (!payload.attemptId || payload.attemptId !== batch.attemptId) fail('ERP_TASK_STALE_ATTEMPT', '旧尝试不能更新当前资料批次。');
      if (!task.catalogOnly && (!batch.deliveryId || !['delivered','incomplete'].includes(batch.status))) fail('ERP_TASK_COST_FIRST', '成本批次送达后才能补充资料。');
      if (payload.state === 'catalog_running' && task.status === 'paused') fail('ERP_TASK_NOT_RUNNING', '任务已暂停。');
      const incomplete = task.catalogOnly && payload.state === 'catalog_completed' && batch.catalogUnmatchedSkcs?.length;
      batch.catalogStatus = incomplete ? 'failed' : payload.state.slice('catalog_'.length);
      batch.catalogUpdatedAt = timestamp(now);
      batch.catalogError = incomplete ? '部分 SKU 未收到归属一致的档案。'
        : payload.state === 'catalog_failed' ? String(payload.error ?? '资料采集失败').slice(0,2000) : null;
      task.phase = 'catalog'; task.updatedAt = timestamp(now);
      return { status: 200, body: {task: refresh(task), batch} };
    }
    if (payload.state === 'running') {
      if (task.status !== 'running' || batch.status !== 'pending') fail('ERP_TASK_BATCH_NOT_PENDING', '批次不在等待执行状态。');
      if (batch.deliveryId) fail('ERP_TASK_BATCH_TERMINAL', '已送达结果不能重新开始读取。');
      // Older pending records may still carry an abandoned collected identity.
      // Starting a new attempt must not inherit that unsent result or outcome.
      resetAttempt(batch);
      batch.attemptId = crypto.randomUUID(); batch.status = 'running'; batch.startedAt = timestamp(now); batch.error = null;
    } else {
      if (!payload.attemptId || payload.attemptId !== batch.attemptId) fail('ERP_TASK_STALE_ATTEMPT', '旧尝试不能更新当前批次。');
      if (!['running','collected'].includes(batch.status) || batch.deliveryId) fail('ERP_TASK_BATCH_TERMINAL', '批次已经完成，请通过重试操作开始新尝试。');
      if (!['collected','failed','pending'].includes(payload.state)) fail('ERP_TASK_STATE_INVALID', '未知批次状态。', 400);
      if (payload.state === 'pending') resetAttempt(batch);
      else batch.status = payload.state;
      if (payload.state === 'collected') {
        batch.collectedAt = timestamp(now); batch.evidenceComplete = payload.evidenceComplete !== false;
        batch.error = batch.evidenceComplete ? null : String(payload.error || '成本证据未齐，请展开本批回传结果核对。').slice(0,2000);
        if (payload.resultDeliveryId) batch.resultDeliveryId = String(payload.resultDeliveryId).slice(0,200);
      }
      if (payload.state === 'failed') batch.error = String(payload.error ?? '采集失败').slice(0,2000);
    }
    batch.updatedAt = timestamp(now); task.updatedAt = timestamp(now); task.phase = String(payload.phase ?? task.phase).slice(0,100);
    return { status: 200, body: { task: refresh(task), batch } };
  }
  if (parts[1] === 'adoption') {
    if (task.catalogOnly) fail('ERP_TASK_MODE_INVALID', '预存区档案不参与成本采用。');
    const batch = task.batches.find(item => item.deliveryId === payload.deliveryId);
    if (!batch) fail('ERP_TASK_RECEIPT_NOT_FOUND', '采用报告没有对应的已送达批次。');
    // Older clients also used "pending" for a finished evaluation with zero
    // adopted prices. Those reports carry the local evaluation timestamp.
    if (payload.state === 'pending' && !payload.processedAt) {
      if (!batch.adoption && !batch.adoptionReportedAt) return { status: 200, body: { task: refresh(task), idempotent: true } };
      batch.adoption = null; delete batch.adoptionReportedAt; task.updatedAt = timestamp(now);
      return { status: 200, body: { task: refresh(task) } };
    }
    const adoption = {};
    for (const key of ERP_ADOPTION_COUNTS) {
      const value = Number(payload[key] ?? 0);
      if (!Number.isSafeInteger(value) || value < 0) fail('ERP_TASK_ADOPTION_INVALID', '采用报告数量无效。', 400);
      adoption[key] = value;
    }
    if (adoption.adoptedCount + adoption.manualEffectiveCount > task.expectedSkus.filter(item => batch.platformSkcs.some(skc => canonical(skc) === canonical(item.platformSkc))).length) fail('ERP_TASK_ADOPTION_INVALID', '采用数量超出批次账本范围。',400);
    if (batch.adoptionReportedAt && ERP_ADOPTION_COUNTS.every(key => batch.adoption?.[key] === adoption[key])) {
      return { status: 200, body: { task: refresh(task), idempotent: true } };
    }
    batch.adoption = adoption; batch.adoptionReportedAt = timestamp(now); task.updatedAt = timestamp(now);
    return { status: 200, body: { task: refresh(task) } };
  }
  fail('NOT_FOUND', '未知任务接口。', 404);
}

// Direct requests have no cost batch. Bind each receipt to the running
// attempt so a delayed delivery cannot advance a later or stopped task.
export function directCatalogDelivery(records, request, payload) {
  const task = records.findLast(item => item.kind === 'collection-task' && item.catalogOnly
    && item.requestId === request.requestId && item.workspaceId === request.workspaceId);
  if (!task && !payload.collectionTask) return null;
  const identity = payload.collectionTask;
  const batch = task?.batches.find(item=>item.batchId === identity?.batchId);
  if (!task || !batch || task.taskId !== identity.taskId || !task.runnerId || task.runnerId !== identity.runnerId
    || !batch.attemptId || batch.attemptId !== identity.attemptId || batch.catalogStatus !== 'running' || task.status !== 'running'
    || task.recoveryRequired || batch.catalogDeliveryId) fail('ERP_TASK_STALE_ATTEMPT','预存区档案的采集批次已变化。');
  if (task.scopeHash !== collectionScopeHash(request) || payload.platformScopePolicy !== 'ledger_platform_pair'
    || !Array.isArray(payload.querySkcs) || hash(payload.querySkcs.map(canonical).sort()) !== hash(batch.platformSkcs.map(canonical).sort())) {
    fail('ERP_TASK_SCOPE_CHANGED','回传范围与预存区档案不一致。');
  }
  return batch;
}

// Count only SKU–SKC pairs in the validated receipt. Optional-field gaps
// are separate from an absent mapping, even when both fail the same batch.
export function recordDirectCatalogDelivery(batch, request, envelope) {
  const pending = new Map();
  for (const row of request.expectedSkus) {
    const key = canonical(row.platformSkc);
    if (!pending.has(key)) pending.set(key, new Set());
    pending.get(key).add(canonical(row.platformSku));
  }
  if (request.discoveryTargets) {
    const groups = new Map(envelope.catalog.discovery.map(group => [canonical(group.platformSkc), group]));
    batch.catalogUnmatchedSkcs = batch.platformSkcs.filter(skc => !groups.get(canonical(skc))?.complete);
    batch.catalogDeliveryId = envelope.deliveryId;
    return;
  }
  for (const row of envelope.catalog.rows) {
    pending.get(canonical(row.platformSkc))?.delete(canonical(row.platformSku));
  }
  batch.catalogUnmatchedSkcs = batch.platformSkcs.filter(skc => pending.get(canonical(skc))?.size !== 0);
  batch.catalogDeliveryId = envelope.deliveryId;
}

export function validateCollectionDelivery(records, payload) {
  if (!payload.collectionTask) return null;
  const { taskId, batchId, attemptId } = payload.collectionTask;
  const task = records.find(item => item.kind === 'collection-task' && item.taskId === taskId);
  const batch = task?.batches.find(item => item.batchId === batchId);
  if (task?.catalogOnly) fail('ERP_TASK_MODE_INVALID','档案任务不能回传成本。');
  if (!task || !batch || !attemptId || batch.attemptId !== attemptId) fail('ERP_TASK_STALE_ATTEMPT', '采集批次已被新尝试替代。');
  if (task.status === 'stopped' || task.recoveryRequired) fail('ERP_TASK_STOPPED', '任务已停止，不能接收未完成读取。');
  if (payload.requestId !== task.requestId || payload.workspaceId !== task.workspaceId || payload.ledgerId !== task.ledgerId || hash([...new Set(payload.querySkcs.map(item => canonical(item?.platformSkc ?? item)))].sort()) !== hash(batch.platformSkcs.map(canonical).sort())) fail('ERP_TASK_SCOPE_CHANGED', '回传范围与任务批次不一致。');
  if (!['running','collected','delivered','incomplete'].includes(batch.status)) fail('ERP_TASK_BATCH_TERMINAL', '批次不接受回传。');
  if (batch.resultDeliveryId && batch.status === 'delivered' && batch.resultDeliveryId !== payload.resultDeliveryId) fail('ERP_TASK_DELIVERY_CONFLICT', '批次已经绑定另一投递。');
  return { task, batch };
}

export function recordCollectionDelivery(context, receipt, now = Date.now()) {
  if (!context) return;
  const {task,batch} = context;
  if (receipt.evidenceComplete === false) batch.evidenceComplete = false;
  batch.status = batch.evidenceComplete === false ? 'incomplete' : 'delivered';
  if (batch.status === 'incomplete') batch.error ||= 'ERP 回传缺少本批台账 SKU 的完整成本证据，请展开回传结果核对。';
  batch.collectedAt ||= timestamp(now); batch.deliveredAt = timestamp(now); batch.deliveryId = receipt.deliveryId; batch.resultDeliveryId = receipt.resultDeliveryId;
  batch.adoption = null; task.updatedAt = timestamp(now); refresh(task);
}
