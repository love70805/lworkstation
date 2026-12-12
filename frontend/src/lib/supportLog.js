import { getDesktopRuntime } from './desktopRuntime';

// Independent of the business database, audit trail, backup and sync outbox.
// Never store messages, filenames, URLs, application IDs or arbitrary objects.
const KEY = 'lworkstation.support-log.v1';
const LIMIT = 120;
const events = {
  dispatch_open: '打开代发来源', dispatch_read: '开始读取代发表', dispatch_loaded: '代发表读取完成',
  dispatch_filter: '更改代发筛选', dispatch_preview: '开始代发预览', dispatch_ready: '代发预览通过',
  dispatch_save: '开始保存代发', dispatch_saved: '代发保存成功',
  file_failed: '代发表读取失败', file_empty: '没有有效工作表', fields_missing: '缺少必需的列',
  month_missing: '所选月份无记录', rows_empty: '筛选后无有效记录', rows_duplicate: '所选记录已采用',
  store_missing: '店铺不在当月销售台账中', store_ambiguous: '同号店铺无法唯一对应',
  owner_unknown: '无法确定登记人', quantity_invalid: '件数格式有误', identifier_unsafe: '数字编号可能丢失精度',
  overlap: '跨文件相似记录待核对', validation_failed: '代发来源校验失败',
  preview_failed: '代发预览失败', save_failed: '代发保存失败',
  ledger_read: '台账文件解析失败', ledger_preview: '台账预览失败', ledger_save: '台账写入失败',
  erp_start: 'ERP 采集启动失败', erp_sync: 'ERP 接收暂未确认',
  report_read: '月度报告读取失败', report_export: '利润表生成失败', report_download: '已留档报告下载失败',
  deduction_error: '扣款来源操作失败',
  page_error: '页面加载或渲染失败', script_error: '程序运行异常', promise_error: '异步任务异常',
  operation_error: '操作显示错误提示',
};
const pages = {
  '/workspace': '经营概览', '/trends': '趋势分析', '/ledger': '月度账本', '/profit': '利润核算', '/products': '商品资料',
  '/products/edit': '编辑商品', '/import-preview': '导入台账', '/capture': '待处理商品',
  '/diagnostics': '系统与备份', '/data-security': '系统与备份', '/erp-assistant': 'ERP 助手',
};
const codes = new Set(Object.keys(events));
const pageNames = new Set(Object.values(pages));
const counts = ['sourceIndex', 'sourceCount', 'sourceRow', 'sourceRows', 'headerRow', 'ownerColumn',
  'quantityColumn', 'storeColumn', 'dateColumn', 'orderColumn', 'skcColumn', 'order1688Column',
  'periodCount', 'storeCount', 'rowCount', 'skipped', 'unassigned', 'duplicates', 'conflicts', 'excluded',
  'windowWidth','windowHeight'];
const enums = {
  mode: ['manual','new','append','replace'], selection: ['none','all','one'],
  stage: ['read','validate','preview','save'], sourceFormat: ['csv','xlsx'],
  change: ['month','owner','fields','mode','sources','exclude','review'],
  errorType: ['TypeError','ReferenceError','RangeError','SyntaxError','AbortError','ConstraintError',
    'DatabaseClosedError','InvalidStateError','NetworkError','NotFoundError','QuotaExceededError',
    'SecurityError','TimeoutError','TransactionInactiveError','VersionError','Error'],
  cause: ['quota','storage','network','permission','changed','file','unknown'],
};
const version = v => typeof v === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:beta|rc)\.\d{1,4})?$/.test(v) ? v : 'unknown';
const isCase = id => typeof id === 'string' && /^DF-[A-F0-9]{8}$/.test(id);
const integer = n => Number.isSafeInteger(n) && n >= 0 && n < 10_000_000;
export const newDispatchCase = () => 'DF-' + Math.floor(Math.random() * 0x100000000).toString(16).padStart(8,'0').toUpperCase();

// Match only offsets in packaged JS bundles. Keep just Vite's build hash
// and numeric positions so a maintainer can look them up in that release.
function errorDetails(error) {
  if (!error) return {};
  const message = typeof error === 'string' ? error : error.message;
  const cause = typeof message !== 'string' ? 'unknown'
    : /quota|磁盘空间|存储空间不足/i.test(message) ? 'quota'
    : /权限|access denied|denied access/i.test(message) ? 'permission'
    : /已变化|已变更|重新预览/.test(message) ? 'changed'
    : /数据库|dexie|indexeddb|transaction/i.test(message) ? 'storage'
    : /network|fetch|连接|网络|超时/i.test(message) ? 'network'
    : /文件|xlsx|csv|utf-8/i.test(message) ? 'file' : 'unknown';
  const stack = typeof error.stack === 'string' ? error.stack.slice(0,12000) : '';
  const frames = [...stack.matchAll(/^\s*at [^\n]*?shopeers:\/\/workstation\/assets\/[\w-]+-([\w-]{8})\.js:(\d+):(\d+)\)?\s*$/gm)]
    .slice(0,5).map(([,bundle,line,column]) => ({bundle, line:Number(line), column:Number(column)}));
  return {errorType: error.name, cause, frames};
}

// Apply the same allowlist again to data recovered from local storage.
function safeEntry(input) {
  if (!codes.has(input?.code) || typeof input.time !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input.time)) return null;
  const row = {time: input.time, version: version(input.version), page: pageNames.has(input.page) ? input.page : '工作台', code: input.code};
  if (isCase(input.caseId)) row.caseId = input.caseId;
  for (const key of counts) if (integer(input[key])) row[key] = input[key];
  for (const [key, allowed] of Object.entries(enums)) if (allowed.includes(input[key])) row[key] = input[key];
  if (Array.isArray(input.frames) && input.frames.length) {
    row.frames = input.frames.slice(0,5).filter(frame => typeof frame?.bundle === 'string'
      && /^[\w-]{8}$/.test(frame.bundle) && integer(frame.line) && integer(frame.column))
      .map(({bundle,line,column}) => ({bundle,line,column}));
  }
  return row;
}

let journal, persisted;
function loadJournal() {
  if (journal) return;
  journal = [];
  try {
    const data = window.localStorage.getItem(KEY);
    if (data && data.length < 256 * 1024) journal = JSON.parse(data).slice(-LIMIT).map(safeEntry).filter(Boolean);
    persisted = true;
  } catch { persisted = false; }
}

export function recordSupport(code, details = {}, error) {
  try {
    if (!codes.has(code)) return;
    loadJournal();
    const row = safeEntry({ ...details, ...errorDetails(error), code, time:new Date().toISOString(),
      page:pages[window.location.pathname.replace(/\/$/, '')], version:getDesktopRuntime()?.version,
      windowWidth:window.innerWidth, windowHeight:window.innerHeight });
    const last = journal.at(-1);
    if (last && Date.parse(row.time)-Date.parse(last.time) < 1500
      && JSON.stringify({...row,time:last.time}) === JSON.stringify(last)) return;
    journal.push(row);
    if (journal.length > LIMIT) journal.shift();
    window.localStorage.setItem(KEY, JSON.stringify(journal));
    persisted = true;
  } catch { persisted = false; } // Keep the in-memory journal usable if storage fails.
}

export function readSupportLog() {
  loadJournal();
  return { persisted, events:journal.map(row => ({ ...row, description:events[row.code] })) };
}

export function installSupportListeners(target) {
  const onError = event => recordSupport('script_error', {}, event.error);
  const onReject = event => recordSupport('promise_error', {}, event.reason);
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onReject);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onReject);
  };
}

export async function buildSupportReport(caseId) {
  const runtime = getDesktopRuntime();
  const { persisted, events } = readSupportLog();
  let desktop = null, timer;
  if (runtime?.readRuntimeDiagnostics) {
    try {
      const result = await Promise.race([runtime.readRuntimeDiagnostics(),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]);
      // The trusted desktop bridge rebuilds every runtime entry from an allowlist.
      if (result?.ok) desktop = result.report;
    } catch { /* Export workspace events even if desktop diagnostics are unavailable. */ }
    finally { clearTimeout(timer); }
  }
  const now = new Date();
  return { format:'lworkstation-support-log', formatVersion:1,
    generatedAt:now.toISOString(), utcOffsetMinutes:-now.getTimezoneOffset(),
    version:version(runtime?.version), edition:runtime?.desktop ? (runtime.edition === 'beta' ? 'beta' : 'stable') : 'browser',
    ...(isCase(caseId) ? {caseId} : {}), persisted, events, desktop };
}

export async function downloadSupportLog(caseId) {
  const report = await buildSupportReport(caseId);
  const blob = new Blob([JSON.stringify(report,null,2)], {type:'application/json;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = 'Lworkstation-排错日志-' + (report.caseId || report.generatedAt.replace(/[^\d]/g,'')) + '.json';
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return report.edition !== 'browser' && !report.desktop ? '未取得桌面运行记录，已请求保存页面日志。' : '已请求保存排错日志，请确认文件保存完成。';
}
