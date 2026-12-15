import { operatingLedger, accountingMode, accountingApprovals, LOWEST_ACCOUNTING } from '../../domain/inventoryAccounting';
import { accountingCosts, readAccountingMode, readAccountingSupplement, projectAccountingLedger } from './inventoryAccountingRepository';
import Dexie from 'dexie';
import { assertCachedLedgerCostEditingReady, assertLedgerCostEditingReady } from './erpCostEditingGuard';
import { db } from "../db/clientDatabase";
import { forEachLedgerChunk, readLedgerSalesRows } from './ledgerReadCache';
import { committedCostSource } from './costActionSources';
import { cachedDerived, sourceRevision, assertSourceRevision, retrySourceRead, observeSourceRevision } from '../db/derivedCache';
import { makeId } from "../db/utils";
import { procurementSummary } from '../../domain/storeProcurement';
import { procurementSources } from '../../domain/procurementCostScope';
import { erpLedgerVersion } from '../../domain/erpLedgerVersion';
import { isProcurement } from '../../domain/procurementIdentity';
import { getActiveMemberContext } from "./selectionRepository";
import { getLatestLedgerCosts } from "./profitRepository";
import { normalizeSupplementCandidate } from "../../domain/monthlySupplements";
import { deductionCoverage } from '../../domain/ledgerWorkflow';
import { Exact, exactSum } from '../../domain/profitReports';
import { orderSupplementPresentation } from '../../domain/supplementPresentation';
import { calculateFormalLedgerRows, comparableProfitLines } from "../../domain/ledgerProfit";
import { PROFIT_FORMULA_VERSION } from "../../domain/profitCalculations";
import { REPORT_DOWNLOAD_FORMAT, REPORT_FORMULA_VERSION, REPORT_TEMPLATE_VERSION, buildReportProducts, canonicalJson, displayMoney, exact, legacyReportLine, reportTotals, sha256 } from "../../domain/profitReports";
import { buildProfitReportWorkbook, bytesToBase64 } from "../../lib/profitReportWorkbook";
import { profitReportHeader, readLedgerReportHeaders } from './ledgerOverviewRepository';
import { dispatchRegistrantNames } from '../../domain/profitReportPresentation';
import { reportSourceFingerprint } from '../../domain/reportSourceState';
import { hashCanonicalJson } from '../../domain/canonicalHash';
import { reportSourceDigests, REPORT_SOURCE_DIGEST_VERSION } from '../../domain/reportSourceDigests';
import { runDerivedComputation } from './derivedComputationService';

const tables = () => [db.settings,db.ledgers,db.salesRows,db.erpCostRequests,db.erpCostInbox,db.erpCostBatches,db.erpCostRows,db.costApprovals,db.profitLines,db.auditEvents,db.monthlySupplementBatches,db.monthlySupplementRows,db.profitReports,db.profitReportLines];
async function scope(ledgerId,write=false) {
  const member=await getActiveMemberContext(),ledger=operatingLedger(await db.ledgers.get(ledgerId));
  if(!ledger || ledger.workspaceId!==member.workspaceId || (write&&!['admin','finance'].includes(member.role)))throw new Error("当前成员无此账本的财务权限。");
  return {ledger,member};
}
const adopted=readAccountingSupplement;
// Keep only the first-seen shop names. Old rows may inherit the owned parent
// ledger's workspace. Explicit foreign rows must still block adoption.
const supplementStores = committedCostSource(['salesRows'], async ledger => {
  const stores = new Set();
  await forEachLedgerChunk(db.salesRows, ledger.id, 1000, row => {
    if (row.workspaceId && row.workspaceId !== ledger.workspaceId) throw new Error('台账存在跨工作区来源记录，请恢复完整备份后再核算。');
    stores.add(row.store);
  });
  return [...stores];
});
async function readSupplementRows(ledger, batch, strict = false) {
  if (!batch) return [];
  const rows = await db.monthlySupplementRows.where('batchId').equals(batch.id).toArray();
  const owned = rows.filter(row => row.ledgerId === ledger.id
    && (row.workspaceId == null || row.workspaceId === ledger.workspaceId)
    && (row.period == null || row.period === ledger.period) && (row.kind == null || row.kind === batch.kind));
  if (strict && rows.length !== owned.length) throw new Error('补充来源明细与本月账本不一致，请核对代发或扣款来源。');
  return owned;
}
async function readAdoptedRows(ledger, dispatch, deduction) {
  const batches = [dispatch, deduction].filter(Boolean);
  const groups = await Promise.all(batches.map(batch => readSupplementRows(ledger,batch)));
  // The former ledger index returned primary-key order across both batches,
  // including legacy IDs that do not encode the adoption position.
  return groups.flat().sort((a, b) => Dexie.cmp(a.id, b.id));
}
async function sourceContext(ledgerId,write=false,forReport=false,{freshnessOnly=false}={}){
  const {ledger,member}=await scope(ledgerId,write);
  const mode=await readAccountingMode(ledger.workspaceId);
  Object.assign(ledger, await projectAccountingLedger(ledger, mode));
  const weightedCosts = forReport && mode !== LOWEST_ACCOUNTING ? getLatestLedgerCosts(ledgerId) : [];
  const sales=readLedgerSalesRows(ledger.workspaceId,ledgerId,{strict:true,cooperative:freshnessOnly,observe:false,fresh:!freshnessOnly});
  const [salesRows,erpCosts,approvals,dispatch,deduction]=await Promise.all([sales,weightedCosts,db.costApprovals.where('ledgerId').equals(ledgerId).toArray(),adopted(ledger,'dispatch'),adopted(ledger,'deduction')]);
  return {ledger,member,salesRows,erpCosts:forReport?await accountingCosts(ledger,erpCosts,mode,salesRows):erpCosts,approvals:accountingApprovals(approvals,mode),dispatch,deduction};
}
const localAudit = (context,action,objectId,after,before=null) => db.auditEvents.add({workspaceId:context.ledger.workspaceId,objectType:'local_profit_report',objectId,action,actorId:context.member.memberId,createdAt:new Date().toISOString(),localOnly:true,syncState:'local_only',before,after});

// Visibility is local history metadata. Report headers, their hashes and revision chains stay immutable.
const historyKey = (ledger, mode) => 'report-history:'+JSON.stringify([ledger.workspaceId,ledger.id,mode]);
async function deletedReportIds(ledger, mode) {
  const ids = new Set();
  await db.auditEvents.where('objectId').equals(historyKey(ledger, mode)).each(event => {
    if (event.workspaceId !== ledger.workspaceId || event.objectType !== 'local_profit_report') return;
    if (event.action === 'report_history_deleted') ids.add(event.after.reportId);
    else if (event.action === 'report_history_restored') ids.delete(event.after.reportId);
  });
  return ids;
}

export async function setReportHistoryDeleted({ workspaceId, ledgerId, mode, reportId, deleted }) {
  return db.transaction('rw', db.settings, db.ledgers, db.profitReports, db.auditEvents, async () => {
    const context = await scope(ledgerId,true);
    const { ledger } = context;
    const activeMode = await readAccountingMode(ledger.workspaceId);
    const report = profitReportHeader(await db.profitReports.get(reportId));
    if (typeof deleted !== 'boolean' || ledger.workspaceId !== workspaceId || activeMode !== accountingMode(mode)
      || !report || report.workspaceId !== workspaceId || report.ledgerId !== ledgerId
      || report.period !== ledger.period || accountingMode(report.accountingMode) !== activeMode) {
      throw new Error('导出记录不属于当前账本或核算方式，请刷新后重试。');
    }
    if ((await deletedReportIds(ledger,activeMode)).has(reportId) === deleted) return;
    await localAudit(context, deleted ? 'report_history_deleted' : 'report_history_restored',
      historyKey(ledger,activeMode), { reportId, revision:report.revision });
  });
}

export async function readMonthlyReportState(ledgerId,{includeReports=true}={}){
  return retrySourceRead(() => readMonthlyReportStateOnce(ledgerId,includeReports));
}
function reportHeadersForMode(ledger, reports) {
  return reports.filter(report => accountingMode(report.accountingMode) === ledger.accountingMode)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.revision - a.revision);
}

// Opening a history dialog should neither load the source editor's rows nor
// invalidate the running calculation if an archive cannot be read.
export function readMonthlyReportHistory(ledgerId) {
  return retrySourceRead(async () => {
    await observeSourceRevision();
    const revision = sourceRevision();
    const { ledger, member } = await scope(ledgerId);
    ledger.accountingMode = await readAccountingMode(ledger.workspaceId);
    const [reports, deleted] = await Promise.all([readLedgerReportHeaders(ledger, revision), deletedReportIds(ledger, ledger.accountingMode)]);
    assertSourceRevision(revision);
    return { ledger, reports: reportHeadersForMode(ledger, reports), deletedReportIds: [...deleted],
      canManageHistory: ['admin', 'finance'].includes(member.role) };
  });
}

async function readStoreProcurement(ledger) {
  const batches = await db.importBatches.where('ledgerId').equals(ledger.id)
    .filter(batch => batch.workspaceId === ledger.workspaceId && isProcurement(batch)).toArray();
  const batchIds = batches.map(batch => batch.id);
  const rows = batchIds.length ? await db.salesRows.where('batchId').anyOf(batchIds)
    .filter(row => row.ledgerId === ledger.id && row.workspaceId === ledger.workspaceId && isProcurement(row)).toArray() : [];
  return { ...procurementSummary(rows), sources:procurementSources(rows,batches), version:erpLedgerVersion(batches) };
}
async function readMonthlyReportStateOnce(ledgerId,includeReports){
    await observeSourceRevision();
    const revision = sourceRevision();
    const {ledger, member}=await scope(ledgerId);
    ledger.accountingMode=await readAccountingMode(ledger.workspaceId);
    Object.assign(ledger, await projectAccountingLedger(ledger, ledger.accountingMode));
    // The source editor needs stores and adopted batches, not ERP cost rows or
    // a complete calculation context. Keep those reads for actual previews.
    const [stores,dispatch,deduction,reports,procurement,deleted]=await Promise.all([supplementStores(ledger),adopted(ledger,'dispatch'),adopted(ledger,'deduction'),includeReports?readLedgerReportHeaders(ledger,revision):[],readStoreProcurement(ledger),includeReports?deletedReportIds(ledger,ledger.accountingMode):[]]);
    const batches=await db.monthlySupplementBatches.where('ledgerId').equals(ledgerId).toArray();
    const adoptedRows=orderSupplementPresentation(await readAdoptedRows(ledger, dispatch, deduction));
    assertSourceRevision(revision);
    return {ledger,stores:[...stores],dispatch,deduction,procurement,batches,adoptedRows,deletedReportIds:[...deleted],canManageHistory:['admin','finance'].includes(member.role),reports:reportHeadersForMode(ledger, reports)};
}
export async function readSavedProfitReport(reportId){
  return db.transaction('r',tables(),async()=>{
    const report=await db.profitReports.get(reportId);
    if(!report)throw new Error("报告不存在。");
    const {ledger}=await scope(report.ledgerId);
    if(report.workspaceId!==ledger.workspaceId)throw new Error('报告不属于当前工作区。');
    return report;
  });
}
export async function readProfitReportDownload(reportId) {
  const current=await readSavedProfitReport(reportId);
  if(current.operationWorkflow===2){
    const lines=(await db.profitReportLines.where('reportId').equals(current.id).toArray()).toSorted((a,b)=>a.ordinal-b.ordinal);
    const {payloadHash,...header}=current;
    if(lines.length!==current.lineCount||lines.some((row,index)=>row.ordinal!==index||row.workspaceId!==current.workspaceId||row.ledgerId!==current.ledgerId)||!payloadHash||await hashCanonicalJson({report:header,lines})!==payloadHash)throw new Error('历史报告来源校验失败，请检查备份。');
    return {report:current,dispatchRows:lines.filter(row=>row.lineKind==='dispatch'),deductionRows:lines.filter(row=>row.lineKind==='deduction')};
  }
  const snapshot = await db.transaction('r', tables(), async () => {
    const report = await db.profitReports.get(reportId);
    if (!report) throw new Error('报告不存在。');
    await scope(report.ledgerId);
    const base = report.kind === 'financial' ? await db.profitReports.get(report.baseReportId) : report;
    if (!base || base.kind !== 'pre_deduction' || base.workspaceId !== report.workspaceId || base.ledgerId !== report.ledgerId || base.period !== report.period) throw new Error('报告冻结来源缺失，请检查完整报告备份。');
    const lines = (await db.profitReportLines.where('reportId').equals(base.id).toArray()).toSorted((a,b) => a.ordinal-b.ordinal);
    const deductionLines=report.kind==='financial'?(await db.profitReportLines.where('reportId').equals(report.id).toArray()).toSorted((a,b)=>a.ordinal-b.ordinal):[];
    return { report, base, lines, deductionLines };
  });
  const { report, base, lines } = snapshot, { payloadHash, ...header } = base;
  if (lines.length !== base.lineCount || lines.some((line,i) => line.ordinal !== i || line.workspaceId !== base.workspaceId || line.ledgerId !== base.ledgerId) || !payloadHash || await hashCanonicalJson({ report:header, lines }) !== payloadHash) throw new Error('报告冻结来源校验失败，未修改原始报告。');
  if(report.kind==='financial'){
    const {payloadHash:reportHash,...reportHeader}=report;
    if(snapshot.deductionLines.length!==report.lineCount||snapshot.deductionLines.some((line,i)=>line.ordinal!==i||line.lineKind!=='deduction'||line.workspaceId!==report.workspaceId||line.ledgerId!==report.ledgerId)||!reportHash||await hashCanonicalJson({report:reportHeader,lines:snapshot.deductionLines})!==reportHash)throw new Error('报告冻结扣款校验失败，未修改原始报告。');
  }
  return { report, dispatchRows: lines.filter(line => line.lineKind === 'dispatch'), ...(report.kind==='financial'?{deductionRows:snapshot.deductionLines}:{}) };
}
const supplementTables = () => [db.settings,db.ledgers,db.salesRows,db.monthlySupplementBatches,db.monthlySupplementRows,db.auditEvents];
async function supplementContext(input) {
  const { ledger, member } = await scope(input.ledgerId, true);
  const [mode, stores] = await Promise.all([readAccountingMode(ledger.workspaceId), supplementStores(ledger)]);
  ledger.accountingMode = mode;
  const previous = await adopted(ledger, input.kind);
  let source = input;
  if (input.appendMissingToId != null) {
    if (input.kind !== 'deduction' || !previous || previous.id !== input.appendMissingToId)
      throw new Error('已有扣款已变化，请重新打开扣款来源。');
    const missing = new Set(deductionCoverage(stores, previous).missingStores);
    if (!input.rows?.length || input.rows.some(row => !row.manual || !missing.delete(row.store)))
      throw new Error('只能补录尚未登记扣款的店铺，每家店仅填一次。');
    // Never depend on a subset of the UI rows to rebuild existing sources.
    // Re-read and revalidate the adopted batch in both preview and commit.
    const rows = orderSupplementPresentation(await readSupplementRows(ledger, previous, true));
    const covered = new Set(rows.map(row => row.store));
    if (rows.length !== previous.rowCount || !new Exact(exactSum(rows, 'signedAmountExact')).eq(previous.signedAmountExact)
      || covered.size !== previous.coveredStores?.length || previous.coveredStores.some(store => !covered.has(store))) {
      throw new Error('已有扣款与来源明细不符，请核对原始来源后重试。');
    }
    // Older manual batches can identify the entry method only on the batch.
    // Never infer manual entry for a file-backed row or alter the prior batch.
    const retained = previous.mode === 'manual' && !previous.sources?.length
      ? rows.map(row => row.manual == null && !row.fileHash && !row.sourceSheet && !row.sourceFormat
        ? { ...row, manual:true } : row) : rows;
    source = { ...input, mode: previous.mode, sources: previous.sources ?? [], rows: [...retained, ...input.rows],
      reviewedCrossFileConflicts: previous.reviewedCrossFileConflicts };
  }
  const candidate = normalizeSupplementCandidate(source, { ledger, stores });
  return { ledger, member, candidate, previous };
}
export async function previewMonthlySupplement(input){
  return db.transaction('r',supplementTables(),async()=>{
    const {ledger,candidate,previous}=await supplementContext(input);
    return {candidate,expectedBatchId:previous?.id??null,inputSignature:canonicalJson(candidate),accountingMode:ledger.accountingMode};
  });
}
export async function adoptMonthlySupplement(input,{expectedBatchId,inputSignature,accountingMode:expectedMode='weighted'}={}){
  return db.transaction('rw',supplementTables(),async()=>{
    const context=await supplementContext(input);
    const {candidate,previous}=context;
    const signature=canonicalJson(candidate);
    if(expectedMode!==context.ledger.accountingMode)throw new Error('核算上下文已变化，请重新预览。');
    if(candidate.conflicts.length&&!candidate.reviewedCrossFileConflicts)throw new Error('跨文件相似业务记录尚未核对，请检查来源后重新预览。');
    if(signature!==inputSignature)throw new Error("采用预览已变化，请重新预览。");
    if(previous?.inputSignature===signature)return previous;
    if((previous?.id??null)!==expectedBatchId)throw new Error("该月份已有新的采用版本，请刷新后核对完整候选集合。");
    const prior=await db.monthlySupplementBatches.where('ledgerId').equals(input.ledgerId).filter(row=>row.workspaceId===context.ledger.workspaceId&&row.period===context.ledger.period&&row.kind===input.kind).toArray();
    const id=makeId('SUPPLEMENT'),createdAt=new Date().toISOString();
    const {rows,...header}=candidate;
    const batch={...header,id,workspaceId:context.ledger.workspaceId,ledgerId:context.ledger.id,rowCount:rows.length,revision:Math.max(0,...prior.map(row=>row.revision))+1,status:'adopted',inputSignature:signature,replacesBatchId:previous?.id??null,createdAt,createdBy:context.member.memberId};
    for (const row of prior) if (row.status === 'adopted') await db.monthlySupplementBatches.update(row.id,{status:'superseded'});
    await db.monthlySupplementBatches.add(batch);
    if(rows.length)await db.monthlySupplementRows.bulkAdd(rows.map((row,index)=>({...row,id:`${id}:${index}`,batchId:id,workspaceId:context.ledger.workspaceId,ledgerId:context.ledger.id})));
    await localAudit(context,'supplement_adopted',id,{kind:input.kind,revision:batch.revision,rowCount:rows.length,replacesBatchId:batch.replacesBatchId});
    return batch;
  });
}

// Independent of export revision, ledger status and report projections. Include
// adopted deductions even for a pre-deduction report so newly received sources
// tell the user to export again. Historical reports are never backfilled.
async function reportSourceInput(context) {
  const { ledger, salesRows, erpCosts, approvals, dispatch, deduction } = context;
  const rows = await readAdoptedRows(ledger, dispatch, deduction);
  return { ledger, salesRows, erpCosts, approvals, dispatch, deduction, supplementRows: rows };
}
export async function readProfitReportFreshness(reportId) {
  return retrySourceRead(async () => {
    // Every live consumer observes edits even when it reuses a shared result.
    await observeSourceRevision();
    await Promise.all(tables().map(table => table.count()));
    const revision = sourceRevision();
    const member = await getActiveMemberContext();
    return cachedDerived({ scope: [member.workspaceId, reportId], formula: 'report-freshness@1', revision, persist: false,
      compute: async () => {
        const snapshot = await db.transaction('r', tables(), async () => {
          const report = profitReportHeader(await db.profitReports.get(reportId));
          if (!report) throw new Error('报告不存在。');
          const { ledger } = await scope(report.ledgerId);
          const mode = await readAccountingMode(ledger.workspaceId);
          if (report.workspaceId !== ledger.workspaceId || accountingMode(report.accountingMode) !== mode) throw new Error('报告不属于当前核算范围。');
          // Old reports need no full source read; leave their bytes untouched.
          if (!report.sourceStateFingerprint) return null;
          const context = await sourceContext(report.ledgerId, false, true, { freshnessOnly: true });
          return { expected: report.sourceStateFingerprint, input: { ...await reportSourceInput(context), formula: report.formulaVersion, template: report.templateVersion, fingerprintVersion: report.sourceFingerprintVersion } };
        });
        if (!snapshot) return { reportId, status: 'unknown', sourceRevision: revision };
        const fingerprint = await runDerivedComputation('report-source-fingerprint', snapshot.input);
        assertSourceRevision(revision);
        return { reportId, status: fingerprint === snapshot.expected ? 'current' : 'changed', sourceRevision: revision };
      },
    });
  });
}

async function reportSources(input,write,{includeFreshness=false}={}){
  const context=await sourceContext(input.ledgerId,write,true);
  const {ledger,dispatch,deduction}=context;
  const expected = input.expectedSummary;
  if (expected && (expected.workspaceId !== ledger.workspaceId || expected.period !== ledger.period ||
      expected.mode !== ledger.accountingMode || expected.kind !== input.kind ||
      expected.dispatchId !== (dispatch?.id ?? null) || expected.deductionId !== (deduction?.id ?? null))) {
    throw new Error('本月导出范围或来源已变化，请核对最新金额后重新导出。');
  }
  if(!['pre_deduction','financial'].includes(input.kind))throw new Error('报告类型无效。');
  if(input.expectedLegacyLines?.some(line=>!line.finalizable))throw new Error('仍有平台 SKU 缺少正式成本。');
  if(input.expectedLegacyLines&&input.legacyFormulaVersion===PROFIT_FORMULA_VERSION&&canonicalJson(comparableProfitLines(input.expectedLegacyLines))!==canonicalJson(comparableProfitLines(calculateFormalLedgerRows(context))))throw new Error('成本或台账已变化，请刷新后重新导出。');
  const dispatchRows=orderSupplementPresentation(await readSupplementRows(ledger,dispatch,true),{rememberAdoptedOrdinal:true});
  const deductionRows=input.kind==='financial'?await readSupplementRows(ledger,deduction,true):[];
  const previous=await db.profitReports.where('[ledgerId+revision]')
    .between([ledger.id, Dexie.minKey], [ledger.id, Dexie.maxKey]).reverse()
    .filter(row=>row.workspaceId===ledger.workspaceId && row.kind===input.kind && accountingMode(row.accountingMode)===ledger.accountingMode)
    .first(row=>row && {id:row.id, revision:row.revision});
  const revision=(previous?.revision??0)+1;
  // Keep the native transaction open across WebCrypto. Both reads check the
  // actual records. Only the draft reuses its row hashes for the freshness view.
  const { digests, fingerprint } = await Dexie.waitFor(async () => {
    const digests = await reportSourceDigests(context, includeFreshness);
    const fingerprint = await hashCanonicalJson({ version: REPORT_SOURCE_DIGEST_VERSION, kind:input.kind, ledger,
      salesRows:digests.salesRows.ordered, erpCosts:digests.erpCosts.ordered, approvals:context.approvals,
      dispatch, dispatchRows, deduction:input.kind==='financial'?deduction:null, deductionRows, revision });
    return { digests, fingerprint };
  }, Infinity);
  return {context,dispatchRows,deductionRows,previous,revision,fingerprint,digests};
}

async function reportDraft(input,write=false){
  const {context,dispatchRows,deductionRows,previous,revision,fingerprint,digests}=await reportSources(input,write,{includeFreshness:true});
  const {ledger,dispatch,deduction}=context;
  const products=buildReportProducts({...context,freezeSources:true});
  if(input.kind==='financial'){
    if(!deduction)throw new Error('扣款尚未取得，请登记扣款或明确录入零。');
    if([...new Set(products.map(row=>row.store))].some(store=>!deduction.coveredStores.includes(store)))throw new Error('部分店铺扣款尚未取得，可先导出未扣款报告。');
  }
  const rate=exact(ledger.warehouseRate??'0.7',{nonnegative:true});
  const totalsExact=reportTotals(products,dispatch ? dispatch.adoptedQuantityExact : null,rate,deductionRows);
  if (input.expectedSummary && (input.expectedSummary.amount !== totalsExact.profitExact ||
    canonicalJson(input.expectedSummary.stores) !== canonicalJson(totalsExact.stores.map(row => row.store).sort()))) {
    throw new Error('本月导出店铺或利润已变化，请刷新后核对整月金额。');
  }
  const report={workspaceId:ledger.workspaceId,ledgerId:ledger.id,period:ledger.period,kind:input.kind,revision,operationWorkflow:2,accountingMode:ledger.accountingMode,baseReportId:null,supersedesReportId:previous?.id??null,formulaVersion:REPORT_FORMULA_VERSION,templateVersion:REPORT_TEMPLATE_VERSION,warehouseRateExact:rate,adoptedBatchIds:[...(dispatch?[dispatch.id]:[]),...(input.kind==='financial'?[deduction.id]:[])],dispatchState:dispatch?'recorded':'not_recorded',registrantNames:dispatchRegistrantNames(dispatchRows),totalsExact,displayTotals:{profit:displayMoney(totalsExact.profitExact),preDeduction:displayMoney(totalsExact.preDeductionExact)},createdBy:context.member.memberId};
  report.sourceFingerprintVersion = REPORT_SOURCE_DIGEST_VERSION;
  const sourceState = await reportSourceInput(context);
  const sourceStateFingerprint = await Dexie.waitFor(() => reportSourceFingerprint({ ...sourceState, fingerprintVersion: REPORT_SOURCE_DIGEST_VERSION }, digests));
  // Retain the export lines and small scope only. Raw sales and full purchase
  // evidence must become collectible before constructing the workbook.
  return {report,products,dispatchRows,deductionRows,fingerprint,sourceStateFingerprint};
}
export async function previewProfitReport(input){
  return db.transaction('r',tables(),async()=>{const draft=await reportDraft(input,true);return {report:draft.report,fingerprint:draft.fingerprint};});
}
async function buildSavedReport(draft,createdAt){
  const workbook=buildProfitReportWorkbook({report:draft.report,products:draft.products,dispatchRows:draft.dispatchRows,deductionRows:draft.deductionRows});
  const sourceFingerprint=draft.fingerprint,fileSha256=await sha256(workbook.bytes);
  const sourceStateFingerprint=draft.sourceStateFingerprint;
  const id=makeId('PROFIT-REPORT');
  const report={...draft.report,...(workbook.shopSheets ? {shopSheets:workbook.shopSheets} : {}),id,createdAt,sourceFingerprint,sourceStateFingerprint,fileSha256,fileName:workbook.fileName,fileBase64:bytesToBase64(workbook.bytes),downloadFormat:REPORT_DOWNLOAD_FORMAT};
  const lines=([...draft.products,...draft.dispatchRows,...draft.deductionRows]).map((line,ordinal)=>{const {id:_id,reportId:_reportId,...data}=line;return {...data,id:`${id}:${ordinal}`,lineKind:line.lineKind??line.kind,ordinal,reportId:id,workspaceId:report.workspaceId,ledgerId:report.ledgerId};});
  report.lineCount=lines.length;
  report.payloadHash=await hashCanonicalJson({report,lines});
  return {report,lines,bytes:workbook.bytes};
}
export async function saveProfitReport(input,{expectedFingerprint}={}){
  await assertLedgerCostEditingReady(input.ledgerId);
  const draft=await db.transaction('r',tables(),async()=>await reportDraft(input,true));
  if(!expectedFingerprint||draft.fingerprint!==expectedFingerprint)throw new Error("报告预览已过期，请重新核对。");
  return savePreparedReport(input,draft);
}

export async function createCurrentProfitReport(input,{onProgress}={}){
  onProgress?.('正在核对台账与成本…');
  await assertLedgerCostEditingReady(input.ledgerId);
  const draft=await db.transaction('r',tables(),async()=>await reportDraft(input,true));
  return savePreparedReport(input,draft,{onProgress,currentExport:true});
}

async function savePreparedReport(input,draft,{onProgress,currentExport=false}={}){
  // Build the file and hashes before writing; commit its source lines and
  // audit together after confirming that the current inputs still match.
  const createdAt=new Date().toISOString();
  onProgress?.('正在生成本次报告…');
  const saved=await buildSavedReport(draft,createdAt);
  const {report}=saved;
  onProgress?.('正在核对并保存报告…');
  await assertLedgerCostEditingReady(input.ledgerId);
  return db.transaction('rw',tables(),async()=>{
    let current=await reportSources(input,true);
    if(current.fingerprint!==draft.fingerprint || (current.previous?.id??null)!==report.supersedesReportId)throw new Error("保存期间账本或采用来源已变化，请刷新后重试。");
    if(current.context.member.memberId!==report.createdBy)throw new Error('保存期间当前成员已切换，请重新导出。');
    await assertCachedLedgerCostEditingReady(current.context.ledger);
    const currentContext={ledger:current.context.ledger,member:current.context.member};
    current=null;
    await db.profitReports.add(report);
    if(saved.lines.length)await db.profitReportLines.bulkAdd(saved.lines);
    await localAudit(currentContext,'report_saved',report.id,{kind:report.kind,revision:report.revision,baseReportId:report.baseReportId,fileSha256:report.fileSha256});
    if (!currentExport && report.accountingMode === 'weighted') {
      // Compatibility/reference projection of the latest ordinary inventory.
      // The report's own persisted file and lines remain immutable revisions.
      await db.profitLines.where('ledgerId').equals(report.ledgerId).delete();
      await db.profitLines.bulkAdd(draft.products.map(row=>({...legacyReportLine(row),workspaceId:report.workspaceId,ledgerId:report.ledgerId,period:report.period,calculatedAt:createdAt,formulaVersion:REPORT_FORMULA_VERSION})));
      const totals=report.totalsExact;
      await db.ledgers.put({...currentContext.ledger,status:'ready',latestInventoryReportId:report.id,
        profitSummary:{revenue:Number(totals.revenueExact),quantity:Number(totals.quantityExact),purchaseCost:Number(totals.purchaseCostExact),warehouseCost:Number(totals.warehouseCostExact),penalty:0,profit:Number(totals.productProfitExact),missingSkuCount:0},updatedAt:createdAt});
    }
    return currentExport ? {...report,bytes:saved.bytes} : report;
  });
}
