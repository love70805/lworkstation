import { hasFinishedCostAttemptWithIssues } from '../../../integrations/contracts/erp-cost-attempt.mjs';

export { hasFinishedCostAttemptWithIssues };
export { holdsErpCostRequest } from '../../../integrations/contracts/erp-cost-attempt.mjs';

export function hasPendingErpCatalog(task) {
  return (task?.batches ?? []).some(batch => (task.catalogOnly || batch.deliveryId) && batch.catalogStatus !== 'completed');
}

const scopeKey = value => String(value ?? '').normalize('NFKC').trim().toUpperCase();
export function originalCostScope(task, request) {
  const expected = task.expectedSkus?.length ? task.expectedSkus : task.requestSnapshot?.expectedSkus ?? request?.expectedSkus ?? [];
  const batches = (task.batches ?? []).flatMap(batch => batch.platformSkcs ?? []);
  const recorded = batches.length ? batches : task.platformSkcs?.length ? task.platformSkcs : expected.map(row => row.platformSkc);
  const parents = new Set((recorded.some(scopeKey) ? recorded : request?.platformSkcs ?? []).map(scopeKey).filter(Boolean));
  const rows = expected.filter(row => !row.platformSkc || parents.has(scopeKey(row.platformSkc)));
  return { total:parents.size, skuCount:new Set(rows.map(row => scopeKey(row.platformSku)).filter(Boolean)).size,
    stores:[...new Set(rows.map(row => row.store).filter(Boolean))] };
}

// An incomplete batch can contain fully matched products. Older failed
// batches without a per-product receipt have an unknown mapping status.
function catalogMatches(batches, checked) {
  const matched = new Set(), unmatched = new Map();
  for (const batch of batches) {
    if (batch.catalogStatus !== 'completed' &&
      !(batch.catalogStatus === 'failed' && Array.isArray(batch.catalogUnmatchedSkcs))) continue;
    const missing = new Set((batch.catalogUnmatchedSkcs ?? []).map(scopeKey));
    for (const skc of batch.platformSkcs ?? []) {
      const key = scopeKey(skc);
      if (!key) continue;
      if (missing.has(key)) unmatched.set(key, skc);
      else matched.add(key);
    }
  }
  for (const key of unmatched.keys()) matched.delete(key);
  return { matched: matched.size, unmatched, unconfirmed: Math.max(0, checked - matched.size - unmatched.size) };
}

export function unmatchedCatalogDrafts(scope, groups) {
  return scope?.matches?.unmatched.size
    ? (groups ?? []).filter(group => scope.matches.unmatched.has(scopeKey(group.platformSkc))) : [];
}

export function catalogTaskScope(task) {
  const states = new Map();
  for (const batch of task?.batches ?? []) for (const value of batch.platformSkcs ?? []) {
    const skc = scopeKey(value);
    if (!skc) continue;
    if (!states.has(skc)) states.set(skc, new Set());
    states.get(skc).add(batch.catalogStatus || 'pending');
  }
  const skus = new Set((task?.expectedSkus ?? task?.requestSnapshot?.expectedSkus ?? [])
    .filter(row => !row.platformSkc || states.has(scopeKey(row.platformSkc))).map(row => scopeKey(row.platformSku)).filter(Boolean));
  let checked = 0, complete = 0;
  for (const statuses of states.values()) {
    if ([...statuses].every(status => ['completed', 'failed'].includes(status))) checked++;
    if (statuses.size === 1 && statuses.has('completed')) complete++;
  }
  return { total: states.size, skuCount: skus.size, checked, complete, remaining: states.size - complete,
    ...(task?.catalogOnly && { matches: catalogMatches(task.batches ?? [], checked) }) };
}

export const ERP_COST_ROUND_ENDED = '本轮成本采集已结束';

// Callers supply receipts from the current ledger. A registered request or an
// empty inbox alone cannot establish that a round has been evaluated.
export function canReviewErpCostRound(task, inboxes, hasPublishedCosts = false) {
  const batches = task?.batches ?? [];
  const deliveries = new Set(batches.map(batch => batch.deliveryId).filter(Boolean));
  const related = task ? inboxes.filter(row => deliveries.has(row.deliveryId)
    || !deliveries.size && task.status === 'stopped' && task.requestId && row.requestId === task.requestId) : inboxes;
  const live = related.filter(row => !['voided', 'rejected'].includes(row.status));
  if (live.some(row => row.adoptionPending || row.adoptionFailure || !(row.adoption || row.appliedBatchId || row.status === 'applied'))) return false;
  if (!task) return live.length > 0 || hasPublishedCosts;
  if (task.status === 'invalidated') return false;
  const received = new Set(related.map(row => row.deliveryId));
  if ([...deliveries].some(id => !received.has(id))) return false;
  if (task.status === 'stopped') return live.length > 0;
  return hasFinishedCostAttemptWithIssues(task) || batches.length > 0 && batches.every(batch => batch.deliveryId);
}

export function unfinishedCostTaskHint(task) {
  if (!task || task.runMode === 'catalog' || ['stopped', 'invalidated', 'completed'].includes(task.status) || hasFinishedCostAttemptWithIssues(task)) return '';
  const batches = task.batches ?? [];
  if (batches.length && batches.every(batch => batch.deliveryId)) return '';
  const pendingSkcs = new Set(batches.filter(batch => !batch.deliveryId).flatMap(batch => batch.platformSkcs ?? [])
    .map(skc => String(skc).trim().toUpperCase()).filter(Boolean));
  const count = pendingSkcs.size ? `，还有 ${pendingSkcs.size} 个 SKC 未送达` : '';
  return `${task.ledgerPeriod ? task.ledgerPeriod + ' ' : ''}采集任务尚未完成${count}。`;
}

// Adoption reports update the task long after procurement has stopped. Cost
// timing ends at the durable receipt, independently of remaining exceptions.
export function erpCostCollectionTiming(task) {
  const batches = task?.batches ?? [];
  const completed = batches.length > 0 && batches.every(batch => batch.deliveryId);
  const deliveredAt = batches.map(batch => Date.parse(batch.deliveredAt ?? batch.collectedAt)).filter(Number.isFinite);
  const end = completed ? (deliveredAt.length ? Math.max(...deliveredAt) : NaN) : Date.parse(task?.updatedAt ?? task?.createdAt);
  const duration = end - Date.parse(task?.createdAt);
  return { completed, endedAt: completed && Number.isFinite(end) ? new Date(end).toISOString() : null,
    elapsedMinutes: Number.isFinite(duration) ? Math.max(0, Math.floor(duration / 60000)) : null };
}

// A finished direct query remains accessible under 商品资料. It must not
// become a permanent progress banner on every page after a targeted retry.
export function isSettledCatalogQuery(task) {
  return Boolean(task?.catalogOnly && task.runMode === 'catalog' && !task.runnerId && !task.recoveryRequired &&
    task.status === 'partial' && task.batches?.length &&
    task.batches.every(batch => ['completed', 'failed'].includes(batch.catalogStatus)));
}

export function isActiveErpCollection(task) {
  if (!task || ['stopped', 'invalidated'].includes(task.status)) return false;
  if (task.runMode === 'catalog' && task.batches?.length && task.batches.every(batch => (task.catalogOnly || batch.deliveryId) && batch.catalogStatus === 'completed')) return false;
  if (task.status === 'completed') return task.runMode === 'catalog' && hasPendingErpCatalog(task);
  if (task.catalogMode === 'on_demand' && task.runMode !== 'catalog'
    && (erpCostCollectionTiming(task).completed || hasFinishedCostAttemptWithIssues(task))) return false;
  if (task.status === 'cost_complete' && task.catalogMode === 'on_demand' && !task.runnerId) return false;
  return task.status !== 'cost_complete' || hasPendingErpCatalog(task);
}

export function isCostCollectionInProgress(task) {
  return isActiveErpCollection(task) && task.runMode !== 'catalog' && !erpCostCollectionTiming(task).completed;
}

// Task lists are newest first. An older paused task must not replace the
// finished round's missing items and retry action on the ledger page.
export function currentLedgerCollectionTask(tasks) {
  const latest = tasks[0];
  if (hasFinishedCostAttemptWithIssues(latest)) {
    return tasks.find(task => task.runnerId && ['running', 'pausing'].includes(task.status) && isActiveErpCollection(task)) ?? latest;
  }
  return tasks.find(isActiveErpCollection) ?? latest ?? null;
}

// Task preparation and a durable receipt are not proof of an active ERP read.
// Use batch activity to avoid asking users to resume a task that is still running.
export function erpCollectionPresentation(task) {
  const batches = task?.batches ?? [];
  const catalogPending = hasPendingErpCatalog(task);
  const catalogAttempt = task?.runMode === 'catalog' || task?.catalogMode !== 'on_demand'
    && task?.phase === 'catalog' && batches.some(batch => batch.catalogStatus === 'failed');
  const costDelivered = batches.length > 0 && batches.every(batch => batch.deliveryId);
  // A retained executor lease is not another cost read after durable delivery.
  const costOnlyDelivered = costDelivered && task?.catalogMode === 'on_demand' && task.runMode !== 'catalog';
  const adoptionUnconfirmed = costDelivered && task?.executionProtocol === 2 && batches.some(batch => !batch.adoptionReportedAt);
  const inactive = !task || task.recoveryRequired || ['ready', 'paused', 'interrupted', 'expired', 'stopped', 'completed', 'invalidated'].includes(task.status);
  const catalogExecution = task?.catalogMode !== 'on_demand' || task?.runMode === 'catalog' && task?.runnerId;
  const catalogRunning = !inactive && catalogExecution && batches.some(batch => batch.catalogStatus === 'running');
  const costRunning = !inactive && batches.some(batch => batch.status === 'running' && !batch.deliveryId);
  const delivering = !inactive && batches.some(batch => batch.status === 'collected' && !batch.deliveryId);
  const preparingCatalog = !inactive && (task.runMode === 'catalog' && task.runnerId
    || task.catalogMode === 'after_costs' && task.runnerId && task.phase === 'catalog_ready'
    || task.executionProtocol !== 2 && task.status === 'running' && task.phase === 'catalog')
    && batches.some(batch => (task.catalogOnly || batch.deliveryId) && !batch.catalogStatus);
  const awaitingAdoption = !inactive && task?.catalogMode === 'after_costs' && Boolean(task.runnerId) && task.phase === 'cost_adoption';
  const running = catalogRunning || costRunning || delivering || preparingCatalog || awaitingAdoption || task?.status === 'pausing';
  const terminal = !task || ['stopped', 'completed', 'invalidated'].includes(task.status);
  const costIssues = batches.some(batch => ['failed', 'incomplete'].includes(batch.status));
  const finishedWithIssues = hasFinishedCostAttemptWithIssues(task);
  const catalogOnly = Boolean(task?.catalogOnly) || costDelivered && !costIssues && catalogPending;
  const neverStarted = batches.every(batch => batch.status === 'pending' && !batch.deliveryId && !batch.catalogStatus);
  const pendingCost = batches.some(batch => ['pending', 'running', 'collected'].includes(batch.status));
  const queued = task?.executionProtocol === 2 && task.status === 'ready' && !costOnlyDelivered;
  const claimed = task?.executionProtocol === 2 && Boolean(task.runnerId) && !inactive && !costOnlyDelivered;
  const canResume = !running && !terminal && !queued && !claimed && (task.recoveryRequired
    || ['ready', 'paused', 'interrupted', 'expired'].includes(task.status)
    || ['partial', 'failed'].includes(task.status) && (pendingCost || catalogPending && (task.catalogOnly || task.catalogMode !== 'on_demand'))
    || task.status === 'cost_complete' && catalogPending);
  let state = 'waiting', title = '等待开始或继续原任务';
  let description = '点击继续原任务后，已登录的 ERP 采购管理页会接续读取；两端显示同一个任务，无需再次点击。';
  let tone = 'info';
  if (task?.status === 'stopped' || task?.status === 'invalidated') {
    state = 'stopped'; title = task.status === 'invalidated' ? '采集范围已变化' : '采集已停止';
    description = '已送达结果保留；再次采集前请核对当前账本范围。'; tone = 'warning';
  } else if (task?.status === 'pausing') {
    state = 'pausing'; title = '正在暂停后台采集';
    description = '等待当前操作结束；已送达结果保留。';
  } else if (task?.executionTarget === 'desktop' && (queued && !task.runnerId || task.status === 'paused' && task.pauseReason?.code === 'ERP_LOGIN_REQUIRED') && task.desktopStatus === 'waiting_login') {
    state = 'waiting_login'; title = '等待软件内 ERP 登录'; tone = 'warning';
    description = '请在工作台上方的 ERP 标签页登录。后台确认后自动接续原任务；已经登录可点击“核验登录并继续”。';
  } else if (queued && !task.runnerId && task?.desktopStatus === 'sync_error') {
    state = 'sync_error'; title = '后台 ERP 尚未接单'; tone = 'warning';
    description = '请在采集入口点击“重新连接 ERP”，继续当前的月份和商品范围。';
  } else if (task?.status === 'paused' && task.pauseReason?.code === 'ERP_PERMISSION_REQUIRED') {
    state = 'paused'; title = 'ERP 店铺权限校验未通过，采集已暂停';
    description = '请在软件内 ERP 确认采购管理可正常查询，再点击继续原任务。已送达结果和已采用成本保留，未完成部分会重新核验。'; tone = 'warning';
  } else if (task?.status === 'paused' && task.pauseReason?.code === 'ERP_DELIVERY_FAILED') {
    state = 'paused'; title = '成本回传未完成，采集已暂停'; tone = 'warning';
    description = `${task.pauseReason.message || '本机尚未确认收到本批成本。'} 点击继续原任务，先核对原回传结果，再接续未完成范围。已送达结果和已采用成本保留。`;
  } else if (awaitingAdoption) {
    state = 'cost_adoption'; title = '成本已送达，正在完成本机核算';
    description = '整项任务核算完成后，统一复用暂存资料补全商品并自动建档；无需再次请求已取得的 ERP 资料。';
  } else if (queued || claimed && !running && !finishedWithIssues) {
    state = 'queued'; title = queued ? '继续请求已保存，等待 ERP 接续' : 'ERP 已接续，正在准备读取';
    description = task.executionTarget === 'desktop'
      ? '工作台正在等待后台 ERP 确认接收；请保持 ERP 已登录。若连接未确认，可使用重新连接 ERP 接续原任务。'
      : '无需重复点击。请保持 ERP 采购管理页已打开且已登录；连接恢复后会接续这个任务。';
  } else if (catalogOnly && !running && !catalogAttempt) {
    state = 'cost_completed'; title = '成本采集已完成';
    description = task.catalogMode === 'after_costs'
      ? '继续原任务后，待全部成本核算回执确认，再统一复用暂存资料补全商品并自动建档。'
      : adoptionUnconfirmed
        ? '采购证据已完整送达，本机核算结果尚未确认；请以成本采用明细为准。商品图片、链接等资料仍可按需补齐。'
        : '商品图片、链接等资料可按需补齐；已采用成本可以继续核算利润，无需重新采集成本。'; tone = adoptionUnconfirmed ? 'info' : 'success';
  } else if (task?.status === 'paused' && task.pauseReason?.code === 'ERP_SERVICE_UNAVAILABLE') {
    state = 'paused'; title = 'ERP 服务暂不可用，采集已暂停';
    description = '有限重试后仍未取得完整响应。已送达结果和已采用成本保留；服务恢复后点击继续原任务，成本证据缺项可重试未完成项。'; tone = 'warning';
  } else if (task?.recoveryRequired || ['interrupted', 'expired'].includes(task?.status) || task?.status === 'paused' && !neverStarted) {
    state = 'paused'; title = '后台采集已暂停，等待继续';
    description = '点击继续原任务，自动核验原月份、店铺和商品范围并接续；已送达结果不重采，已采用成本保持有效。'; tone = 'warning';
  } else if (catalogRunning || preparingCatalog) {
    state = 'catalog_running'; title = catalogRunning ? '正在后台获取商品档案' : '正在准备获取商品档案';
    description = '后台获取 ERP 表格档案，匹配后自动补齐商品资料。可以继续使用工作台，已采用成本保持有效。';
  } else if (costRunning || delivering) {
    state = 'cost_running'; title = delivering ? '正在后台确认成本送达' : '正在后台采集采购成本';
    description = task.costFlow === 'task'
      ? '优先读取整项任务的采购表，缺项与异常按需补查。可以继续使用工作台；完整证据核验后自动采用。'
      : '可以继续使用工作台，无需重复启动。已送达结果通过证据校验后自动采用，异常项单独核对。';
  } else if (task?.runMode === 'catalog' && (costDelivered || task.catalogOnly) && !catalogPending) {
    state = 'completed'; title = '商品档案检查已结束'; tone = 'success';
    description = '本次范围的 ERP 档案均已取回。';
  } else if (catalogAttempt && (costDelivered || task?.catalogOnly) && catalogPending) {
    state = 'attention'; title = '商品档案仍有缺项，待继续补齐'; tone = 'warning';
    description = '继续获取会重试尚未完成的批次。可展开采集详情查看涉及的 SKC 和原因。';
  } else if ((costDelivered && !catalogPending && !costIssues) || task?.status === 'completed') {
    state = 'completed'; title = task.runMode === 'catalog' ? '商品档案检查已结束' : '成本采集与资料检查已结束';
    description = adoptionUnconfirmed ? '采集与资料检查已结束，本机核算结果尚未确认；请以成本采用明细为准。'
      : '成本是否已采用以明细为准；无需继续采集。'; tone = adoptionUnconfirmed ? 'info' : 'success';
  } else if (costIssues || batches.some(batch => batch.catalogStatus === 'failed')) {
    state = 'attention'; title = task.runMode === 'catalog' ? '商品档案仍有缺项，待继续补齐' : finishedWithIssues ? ERP_COST_ROUND_ENDED : costIssues ? '仍有采购成本待采集' : '成本已回传，商品资料仍需处理';
    description = finishedWithIssues ? '请核对已回传的采购证据，仍可重试未完成项。' : '请查看具体 SKU、SKC 和异常原因。图片、链接缺项单独补齐，已采用成本可继续核算利润。'; tone = 'warning';
  }
  return { state, title, description, tone, running, catalogPending, catalogOnly, canResume, adoptionUnconfirmed,
    canStop: isActiveErpCollection(task) && (!finishedWithIssues || running), canRetry: !running && !terminal && !queued && !claimed && costIssues };
}
