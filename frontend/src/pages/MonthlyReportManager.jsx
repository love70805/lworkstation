import { CheckCircle2, CircleAlert, Download, History, ReceiptText, ShoppingCart, Truck } from "lucide-react";
import { useCostEditingGuard } from '../hooks/useCostEditingGuard';
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Button, Modal, Panel, useToast } from "../components/UI";
import { readMonthlyReportState, previewMonthlySupplement, adoptMonthlySupplement, createCurrentProfitReport } from "../data/repositories/profitReportRepository";
import { inspectSupplementSource, suggestSupplementMapping, supplementFields, supplementHeaders, supplementMarkers, suggestSupplementStore, suggestDeductionStore, supplementRowIdentity, supplementRowLabel, normalizeSupplementCandidate, legacyUnassignedDispatchRows } from "../domain/monthlySupplements";
import { readSupplementWorkbook } from "../lib/monthlySupplementImport";
import { dispatchSourcePeriods } from '../domain/dispatchPeriods';
import { dispatchReceiptReview } from '../domain/dispatchReceiptReview';
import DispatchReceiptNotice from '../components/DispatchReceiptNotice';
import { downloadReportFile } from "../lib/profitReportWorkbook";
import { Exact, displayMoney, exactSum } from "../domain/profitReports";
import ReportHistoryDialog from "./ReportHistoryDialog";
import { displayMoneyToCents, groupAmountText } from "../domain/profitAmounts";
import { deductionCoverage, reportReadiness } from "../domain/ledgerWorkflow";
import { monthlyExportPreview } from '../domain/monthlyProfitSummary';
import { includesSearch } from '../lib/textSearch';
import SupplementSupplierPicker, { ALL_SUPPLEMENT_MARKERS } from '../components/SupplementSupplierPicker';
import DispatchImportStatus, { dispatchImportStatus, sourceDetails } from '../components/DispatchImportStatus';
import { newDispatchCase, recordSupport } from '../lib/supportLog';
import StoreProcurementEditor from './StoreProcurementEditor';

const fieldLabels={owner:'登记人',date:'日期',store:'实际店铺',platformSkc:'SKC',supplierNumber:'供方货号',businessId:'业务单号',order1688:'1688单号',quantity:'数量',amount:'采用金额列'};
const ALL_MARKERS=ALL_SUPPLEMENT_MARKERS;
function missingSourceFields(source,kind) {
  return [kind==='dispatch'?'owner':'supplierNumber',kind==='dispatch'?'quantity':'amount'].filter(field=>!(Number(source.mapping[field])>=0));
}
function sourceSelected(source,kind,selection) {
  if(Array.isArray(selection)?!selection.length:!selection)return false;
  if(selection===ALL_MARKERS)return true;
  if(!(Number(source.mapping[kind==='dispatch'?'owner':'supplierNumber'])>=0))return true;
  return supplementMarkers(source,kind).some(marker=>Array.isArray(selection)?selection.includes(marker):marker===selection);
}
function buildSupplementDraft({state,kind,current,mode,sources,selection,retaining,amounts,zeroStores,reviewed,excludedRows,periodIndex,selectedPeriods}) {
  const input={kind,ledgerId:state.ledger.id,workspaceId:state.ledger.workspaceId,period:state.ledger.period,mode,rows:[],sources:[],reviewedCrossFileConflicts:reviewed};
  const stats={addedRows:[],retainedCount:0,dated:0,skipped:0,duplicates:0,sourceCount:0,unassigned:[],unmappedSources:[],receipts:new Map()};
  try {
    if (mode === 'missing') {
      if (!current?.id || kind !== 'deduction') return { ready:false, stats, error:'扣款来源已变化，请重新打开。' };
      const { missingStores } = deductionCoverage(state.stores, current);
      input.mode = 'manual';
      input.appendMissingToId = current.id;
      input.rows = missingStores.filter(store => String(amounts[store] ?? '').trim() !== '')
        .map(store => ({ kind, manual:true, store, signedAmountExact:amounts[store], sourceName:'人工补录', businessId:'', sourceRow:1 }));
      if (!input.rows.length) return {ready:false,stats};
    } else if(mode==='manual') {
      if(kind==='dispatch') {
        input.rows=state.stores.filter(store=>String(amounts[store]??'').trim()!=='').map(store=>({kind,manual:true,store,quantityExact:amounts[store],sourceName:'人工录入',sourceRow:1}));
        if(!input.rows.length)return {ready:false,stats};
        for (const row of input.rows) {
          let valid;
          try { const n = new Exact(row.quantityExact); valid = n.isInteger() && n.gte(0); } catch { valid = false; }
          if (!valid) return {ready:false,stats,issue:{code:'quantity_invalid',message:`请将「${row.store}」的代发件数填写为非负整数。`}};
        }
        input.adoptedQuantityExact=exactSum(input.rows,'quantityExact');
      }
      else {input.rows=state.stores.filter(store=>String(amounts[store]??'').trim()!=='').map(store=>({kind,manual:true,store,signedAmountExact:amounts[store],sourceName:'人工录入',businessId:'',sourceRow:1}));if(!input.rows.length)return {ready:false,stats};}
    } else {
      const selectedCodes=Array.isArray(selection)?selection:null;
      const hasSelection=selectedCodes?selectedCodes.length>0:Boolean(selection);
      if(!hasSelection&&!zeroStores.length)return {ready:false,stats};
      if(kind==='dispatch' && !sources.some(source=>periodIndex.get(source)?.periods.some(period=>selectedPeriods.has(period)))) {
        return {ready:false,error:'所选月份没有代发记录。请核对来源月份或调整勾选。',stats};
      }
      const retained=retaining&&current?state.adoptedRows.filter(row=>row.kind===kind):[];
      // Preserve a previously explicit manual aggregate when adding source files.
      if(retaining&&current?.mode==='manual'&&kind==='dispatch'&&!retained.length)retained.push({kind,manual:true,store:'',quantityExact:current.adoptedQuantityExact,sourceName:'此前手工总代发',sourceRow:1});
      input.rows=[...retained];input.sources=retaining&&current?[...(current.sources??[])]:[];stats.retainedCount=retained.length;
      const priorKeys=new Set(retained.map(supplementRowIdentity)),seen=new Set(priorKeys);
      const retainedIndex = new Map(retained.map((row, i) => [supplementRowIdentity(row), i]));
      for(const source of sources) {
        const includeAll=selection===ALL_MARKERS;
        const months=periodIndex.get(source);
        if(months && !months.periods.some(period=>selectedPeriods.has(period)))continue;
        if(!sourceSelected(source,kind,selection))continue;
        const missing=missingSourceFields(source,kind);
        const location = { sourceName:source.fileName, sourceSheet:source.sheetName, fileHash:source.fileHash, sourceFormat:source.sourceFormat };
        if (kind==='dispatch' && missing.length) {
          return {ready:false,stats,issue:{...location,sourceRow:source.headerRow,code:'fields_missing',
            message:`未识别${missing.map(field=>fieldLabels[field]).join('、')}列。请在该来源的高级设置中核对表头行和列。`}};
        }
        if(missing.length)throw new Error(`${source.fileName} / ${source.sheetName}：未识别${missing.map(field=>fieldLabels[field]).join('、')}列，请展开此来源的高级设置。`);
        stats.sourceCount++;
        const parsed=inspectSupplementSource(source,{kind,headerRow:source.headerRow,mapping:source.mapping,ownerMarker:includeAll||selectedCodes?'':selection,supplierNumbers:selectedCodes??undefined,includeAll,store:source.store,stores:state.stores,
          periodScope:months && {rows:months.rows,dates:months.dates,selected:selectedPeriods}});
        stats.skipped+=parsed.ignored.filter(row=>row.reason==='missing_quantity').length;
        stats.unassigned.push(...parsed.ignored.filter(row=>row.reason==='unassigned_owner').map(row=>({...row,sourceName:source.fileName})));
        if(parsed.errors.length){
          if(parsed.errors.every(row=>row.code==='missing_store')){stats.unmappedSources.push({fileHash:source.fileHash,sheetName:source.sheetName,fileName:source.fileName,rowCount:parsed.errors.length});continue;}
          if (kind==='dispatch') {
            const first = parsed.errors[0];
            return {ready:false,stats,issue:{...location,sourceRow:first.sourceRow,recordRow:first.recordRow,
              code:first.code || 'validation_failed', message:`该来源有 ${parsed.errors.length} 行异常。${first.message}`},
              rowErrors:parsed.errors};
          }
          throw new Error(`${source.fileName} / ${source.sheetName}：${parsed.errors.length} 条异常，${parsed.errors.slice(0,10).map(supplementRowLabel).join('；')}${parsed.errors.length>10?'等':''}。${parsed.errors[0].message}`);
        }
        const removed=[], firstAdded=stats.addedRows.length;
        for(const row of parsed.rows) {
          const key=supplementRowIdentity(row);
          if(excludedRows.includes(key)){removed.push({sourceRow:row.sourceRow,recordRow:row.recordRow,businessId:row.businessId});continue;}
          if (seen.has(key)) {
            const i = retainedIndex.get(key), prior = input.rows[i];
            if (kind === 'dispatch' && row.dispatchDate && prior && !prior.dispatchDate
              && ['store','platformSkc','ownerMarker','quantityExact','businessId'].every(field => (prior[field] ?? '') === (row[field] ?? ''))) {
              input.rows[i] = { ...prior, dispatchDate: row.dispatchDate, dispatchDateSourceRow: row.dispatchDateSourceRow };
              stats.dated++;
            } else stats.duplicates++;
            continue;
          }
          seen.add(key);input.rows.push(row);stats.addedRows.push(row);
        }
        if (kind==='dispatch') stats.receipts.set(source, dispatchReceiptReview(source,stats.addedRows.slice(firstAdded),parsed.ignored));
        if(removed.length||stats.addedRows.length>firstAdded||parsed.ignored.some(row=>['missing_quantity','unassigned_owner'].includes(row.reason)))input.sources.push({...parsed.source,excludedRows:removed});
      }
      if(stats.unmappedSources.length)return {ready:false,error:'涉及来源仍有未映射实际店铺，请先完成店铺选择。',stats};
      if(kind==='deduction')for(const store of zeroStores){
        if(input.rows.some(row=>row.store===store))throw new Error(`${store} 已有来源金额，不能同时标记无扣款。`);
        const row={kind,manual:true,store,signedAmountExact:'0',sourceName:'明确零扣款',sourceRow:1,businessId:''};input.rows.push(row);stats.addedRows.push(row);
      }
      if(!stats.addedRows.length && !stats.dated) {
        const error=stats.duplicates?'所选记录已在当前来源中，不会重复计数。':`所选${kind==='dispatch'?'登记人':'货号'}没有有效记录${stats.skipped?`，已跳过 ${stats.skipped} 条无数量记录`:''}。请调整筛选或来源。`;
        return {ready:false,error,stats,issue:{code:stats.duplicates?'rows_duplicate':'rows_empty',message:error}};
      }
      const normalized=normalizeSupplementCandidate(input,{ledger:state.ledger,stores:state.stores});
      // Previously reviewed overlaps entirely inside retained rows need no new decision.
      if(current?.reviewedCrossFileConflicts&&normalized.conflicts.every(row=>priorKeys.has(supplementRowIdentity(row))&&priorKeys.has(supplementRowIdentity({fileHash:row.previousFileHash,sourceSheet:row.previousSourceSheet,sourceRow:row.previousSourceRow}))))input.reviewedCrossFileConflicts=true;
    }
    return {ready:true,input,stats};
  } catch(failure) {
    return {ready:false,error:failure.message,stats,issue:failure.dispatchIssue || {
      code:'validation_failed',message:failure.message || '校验失败，请核对所选来源和字段。',error:failure}};
  }
}

export function SupplementEditor({ state, kind, onClose, fillMissing = false }) {
  const {notify}=useToast(),current=state[kind];
  const dispatch=kind==='dispatch';
  const [caseId]=useState(newDispatchCase);
  const statusId=useId(), issueTarget=useRef(null);
  const [selection,setSelection]=useState(kind==='deduction'?[]:''),[search,setSearch]=useState(''),[reviewed,setReviewed]=useState(false),[excludedRows,setExcludedRows]=useState([]);
  const missingStores = dispatch ? [] : deductionCoverage(state.stores, current).missingStores;
  const canAppend = Boolean(current && missingStores.length);
  const [mode,setMode]=useState(fillMissing && canAppend ? 'missing' : 'files'),[sources,setSources]=useState([]),[retaining,setRetaining]=useState(true),[amounts,setAmounts]=useState({}),[zeroStores,setZeroStores]=useState([]);
  const [selectedPeriods,setSelectedPeriods]=useState(()=>new Set([state.ledger.period]));
  const periodIndex=useMemo(()=>new Map(kind==='dispatch' ? sources.map(source=>[source,dispatchSourcePeriods(source,state.ledger.period)]) : []),[sources,kind,state.ledger.period]);
  const availablePeriods=useMemo(()=>[...new Set([...periodIndex.values()].flatMap(source=>source.periods))].sort(),[periodIndex]);
  const [failure,setFailure]=useState(null),[notice,setNotice]=useState(''),[busyStage,setBusyStage]=useState(''),[previewPending,setPreviewPending]=useState(false),[preview,setPreview]=useState(null),[retry,setRetry]=useState(0);
  const busy=Boolean(busyStage), error=failure?.message;
  const [showAllSources,setShowAllSources]=useState(false),storeInputs=useRef(new Map());
  const markers=useMemo(()=>[...new Set(sources.flatMap(source=>supplementMarkers(source,kind)))].sort((a,b)=>a.localeCompare(b,'zh-CN')),[sources,kind]);
  const draft=useMemo(()=>buildSupplementDraft({state,kind,current,mode,sources,selection,retaining,amounts,zeroStores,reviewed,excludedRows,periodIndex,selectedPeriods}),[state,kind,current,mode,sources,selection,retaining,amounts,zeroStores,reviewed,excludedRows,periodIndex,selectedPeriods]);
  const activePreview=preview?.draft===draft?preview:null;
  const finalCandidate=activePreview?.candidate;
  const hasSelection=Array.isArray(selection)?selection.length>0:Boolean(selection);
  const selectedSources=sources.map((source,index)=>({source,index})).filter(({source})=>sourceSelected(source,kind,selection));
  const visibleSources=kind==='deduction'&&hasSelection&&!showAllSources?selectedSources:sources.map((source,index)=>({source,index}));
  const periodCount = availablePeriods.filter(period=>selectedPeriods.has(period)).length;
  const logContext = useMemo(()=>({caseId, mode: mode==='manual' ? 'manual' : !current ? 'new' : retaining ? 'append' : 'replace',
    selection: !selection ? 'none' : selection===ALL_MARKERS ? 'all' : 'one',
    periodCount, storeCount:state.stores.length, sourceCount:sources.length, skipped:draft.stats.skipped,
    duplicates:draft.stats.duplicates, unassigned:draft.stats.unassigned.length, excluded:excludedRows.length,
  }),[caseId,mode,current,retaining,selection,periodCount,state.stores.length,sources.length,draft,excludedRows.length]);
  useEffect(()=>{ if (dispatch) recordSupport('dispatch_open', {caseId}); },[dispatch,caseId]);
  function reportFailure(error,stage,sourceName) {
    if(!dispatch) recordSupport('deduction_error',{stage},error);
    const prefix = {read:'读取代发表失败',preview:'预览失败',save:'保存失败'}[stage];
    const hint = stage==='read' ? '请核对文件格式后重新选择。' : '请重新读取预览，核对后再导入。';
    setFailure({code:stage==='read'?'file_failed':stage+'_failed', stage,error,sourceName,
      message:dispatch ? `${prefix}。${error?.message || ''} ${hint}` : error?.message,
      ...error?.dispatchIssue});
  }
  useEffect(()=>{
    let cancelled=false;
    setPreview(null);setFailure(null);
    if(!draft.ready){setPreviewPending(false);return ()=>{cancelled=true;};}
    setPreviewPending(true);
    if (dispatch) recordSupport('dispatch_preview',logContext);
    previewMonthlySupplement(draft.input).then(check=>{
      if (cancelled) return;
      setPreview({draft,input:draft.input,...check});
      if (dispatch && (!check.candidate.conflicts?.length || check.candidate.reviewedCrossFileConflicts)) {
        recordSupport('dispatch_ready',{...logContext,rowCount:check.candidate.rows.length});
      }
    }).catch(error=>{if(!cancelled) reportFailure(error,'preview');}).finally(()=>{if(!cancelled)setPreviewPending(false);});
    return ()=>{cancelled=true;};
  },[draft,retry,dispatch,logContext]);
  function noteChange(change, extra={}) { if(dispatch) recordSupport('dispatch_filter',{caseId,change,...extra}); }
  function invalidate(change){if(change)noteChange(change);setPreview(null);setFailure(null);setReviewed(false);setExcludedRows([]);}
  function patch(index,value){
    invalidate();
    noteChange('fields',sourceDetails({...sources[index],...value},index));
    setSources(items=>items.map((item,i)=>i===index?{...item,...value}:item));
  }
  async function upload(files){
    if(!files?.length)return;
    setBusyStage('read');setFailure(null);setNotice('');
    if(dispatch) recordSupport('dispatch_read',{caseId,sourceCount:files.length});
    let failedFile;
    try {
      const loaded=(await Promise.all([...files].map(async file=>{
        try { return await readSupplementWorkbook(file,kind); }
        catch (error) { failedFile??=file.name; throw error; }
      }))).flat();
      const keys=new Set(sources.map(item=>`${item.fileHash}/${item.sheetName}`));
      const added=loaded.filter(source=>{const key=`${source.fileHash}/${source.sheetName}`;if(keys.has(key))return false;keys.add(key);return true;}).map(source=>({...source,headerRow:source.headerRow??1,mapping:suggestSupplementMapping(supplementHeaders(source,source.headerRow??1),kind),store:(kind==='deduction'?suggestDeductionStore:suggestSupplementStore)(source.sheetName,state.stores)}));
      if(added.length){
        if (dispatch) added.slice(0,12).forEach((source,index)=>recordSupport('dispatch_loaded',
          {caseId,sourceCount:sources.length+added.length,...sourceDetails(source,sources.length+index)}));
        invalidate();setSources(previous=>[...previous,...added]);
        const term=search.trim().normalize('NFKC');
        if(kind==='deduction'&&term&&selection!==ALL_MARKERS){
          const newMatches=added.flatMap(item=>supplementMarkers(item,kind)).filter(marker=>includesSearch(marker,term)&&!markers.includes(marker));
          setSelection(previous=>[...new Set([...previous,...newMatches])].sort((a,b)=>a.localeCompare(b,'zh-CN')));
        }
      }
      if(added.length<loaded.length)setNotice('重复文件/工作表已跳过，不会重复计数。');
      if(!loaded.length){
        if(dispatch)setFailure({code:'file_empty',stage:'read',sourceName:files.length===1?files[0].name:'',
          message:'文件没有有效工作表。请确认表头下方有代发记录，再重新选择文件。'});
        else setNotice('文件没有有效工作表，请检查来源。');
      }
    }catch(error){reportFailure(error,'read',failedFile);}finally{setBusyStage('');}
  }
  async function adopt(){
    if(importDisabled)return;
    setBusyStage('save');setFailure(null);
    if(dispatch)recordSupport('dispatch_save',logContext);
    try{
      await adoptMonthlySupplement(activePreview.input,activePreview);
      if(dispatch)recordSupport('dispatch_saved',{...logContext,rowCount:finalCandidate.rows.length});
      notify(mode==='missing' ? state.ledger.period + ' 扣款已补录，原有扣款已保留。'
        : `${state.ledger.period} ${kind==='dispatch'?'代发':'扣款'}已导入${draft.stats.skipped?`，已跳过 ${draft.stats.skipped} 条无数量记录`:''}`);onClose();
    }
    catch(error){reportFailure(error,'save');setPreview(null);}finally{setBusyStage('');}
  }
  const label=kind==='dispatch'?'登记人':'供方货号',unit=kind==='dispatch'?'件':'元';
  const oldTotal=current?.adoptedQuantityExact??current?.signedAmountExact;
  const finalTotal=finalCandidate?.adoptedQuantityExact??finalCandidate?.signedAmountExact;
  const showTotal = value => dispatch ? value : displayMoneyToCents(value);
  const dispatchOnlyStores = useMemo(() => {
    const totals = new Map(), salesStores = new Set(state.stores);
    for (const row of finalCandidate?.rows ?? []) {
      if (row.kind === 'dispatch' && row.store && !salesStores.has(row.store)) {
        totals.set(row.store, (totals.get(row.store) ?? new Exact(0)).plus(row.quantityExact));
      }
    }
    return [...totals].map(([store, quantity]) => `${store}（${quantity.toFixed()} 件）`).join('、');
  }, [finalCandidate, state.stores]);
  const blocked=Boolean(finalCandidate?.conflicts?.length&&!finalCandidate.reviewedCrossFileConflicts);
  const priorKeys=new Set(state.adoptedRows.filter(row=>row.kind===kind).map(supplementRowIdentity));
  const visibleConflicts=(finalCandidate?.conflicts??[]).filter(row=>!(current?.reviewedCrossFileConflicts&&retaining&&priorKeys.has(supplementRowIdentity(row))&&priorKeys.has(supplementRowIdentity({fileHash:row.previousFileHash,sourceSheet:row.previousSourceSheet,sourceRow:row.previousSourceRow}))));
  const status = dispatch && dispatchImportStatus({busyStage,failure,draft,sources,mode,stores:state.stores,
    selection,periodCount,availablePeriods,pending:previewPending,candidate:finalCandidate,conflicts:visibleConflicts,blocked});
  const importDisabled = busy || previewPending || !activePreview || blocked || Boolean(status);
  function jumpToIssue() {
    issueTarget.current?.focus({preventScroll:true});
    issueTarget.current?.scrollIntoView?.({block:'start'});
  }
  return <Modal open size="large" className="report-import" title={`${state.ledger.period} · ${kind==='dispatch'?'代发':'扣款'}来源`} description={kind==='dispatch'?'默认只计入核算月的代发记录。':'本工作区整月全部店铺，收到或录入日期不改变账本月份。'} onClose={()=>!busy&&onClose()} footer={<>
    {current&&finalCandidate?<p className="report-replacement">整月 {showTotal(oldTotal)} → {showTotal(finalTotal)} {unit}；导入后更新 r{current.revision}，旧版本保留。{mode==='missing'||(mode==='files'&&retaining)?'已有来源保留。':'全部已有来源将被本次内容替换。'}</p>:null}
    {status && <DispatchImportStatus id={statusId} status={status} context={logContext} conflicts={visibleConflicts.length}
      sources={sources} jump={!failure && (status.code==='overlap' || draft.rowErrors) ? jumpToIssue : null}
      retry={failure && draft.ready && !busy && !previewPending ? ()=>setRetry(value=>value+1) : null} />}
    <div className="report-import-buttons">
      <Button disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={importDisabled}
        aria-describedby={status?statusId:undefined} onClick={adopt}>{mode==='missing'?'保存补录':current?'导入并更新本月来源':'导入本月来源'}</Button>
    </div>
  </>}>
    <label className="report-mode">来源方式<select disabled={busy} value={mode} onChange={event=>{
      invalidate('mode');
      if (mode === 'missing' || event.target.value === 'missing') setAmounts({});
      setMode(event.target.value);
    }}>
      <option value="files">导入来源表</option>
      {canAppend || mode === 'missing' ? <option value="missing">只补未登记店铺，保留已录扣款</option> : null}
      <option value="manual">手工录入{dispatch?'各店代发件数':current?'各店扣款，替换全月来源':'各店扣款'}</option>
    </select></label>
    {!dispatch && missingStores.length > 0 && <p className="report-missing-shops">待补扣款（{missingStores.length} 家店） {missingStores.join('、')}</p>}
    {mode === 'missing' && !canAppend && <p role="status">扣款状态已变化，请重新打开核对。</p>}
    {kind==='dispatch' && retaining && current ? <AdoptedDispatchNotice rows={state.adoptedRows} /> : null}
    {mode==='files'?<>
      <label className="report-upload">选择文件<input type="file" multiple accept={kind==='dispatch'?'.xlsx,.csv':'.xlsx'} disabled={busy} onChange={event=>{void upload(event.target.files);event.target.value='';}} /></label>
      {sources.length?<div className="report-selection">
        {kind==='deduction'?<SupplementSupplierPicker markers={markers} selection={selection} search={search} onSearch={setSearch} onChange={value=>{invalidate();setSelection(value);}} disabled={busy}/>:<>
          <fieldset className="dispatch-month-options"><legend>计入的来源月份</legend>
            {availablePeriods.map(period=><label key={period}><input type="checkbox" checked={selectedPeriods.has(period)} disabled={busy}
              onChange={event=>{const checked=event.target.checked;invalidate('month');setSelectedPeriods(previous=>{const next=new Set(previous);if(checked)next.add(period);else next.delete(period);return next;});}}/>
              {period}{period===state.ledger.period?'（核算月）':''}</label>)}
            {!availablePeriods.includes(state.ledger.period) && <small>来源中未找到 {state.ledger.period} 的记录。</small>}
          </fieldset>
          <label>搜索登记人<input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="搜索源表姓名" disabled={busy}/></label>
          <label>登记人<select aria-label="登记人" value={selection} disabled={busy} onChange={event=>{invalidate('owner');setSelection(event.target.value);}}><option value="">请选择登记人</option><option value={ALL_MARKERS}>全部登记人（所有有效记录）</option>{markers.filter(marker=>marker===selection||includesSearch(marker,search)).map(marker=><option key={marker}>{marker}</option>)}</select></label>
        </>}
        <p>{(Array.isArray(selection)?selection.length:selection)?`当前筛选：${selection===ALL_MARKERS?'全部记录':Array.isArray(selection)?`已选 ${markers.filter(marker=>selection.includes(marker)).length} 个完整货号`:selection} · ${draft.stats.sourceCount} 个来源`:'先选择筛选范围，预览会自动更新'}。{kind==='dispatch'?'不发、退款等仅作备注，按有数量记录计入。':'保留源金额正负，分摊金额优先。'}</p>
      </div>:null}
      {draft.stats.unmappedSources.length?<Panel className="report-store-alert"><p role="alert">还有 {draft.stats.unmappedSources.length} 个涉及工作表、{draft.stats.unmappedSources.reduce((count,source)=>count+source.rowCount,0)} 条选中记录缺少实际店铺。选择下列来源的店铺后，整月预览自动更新。</p>{draft.stats.unmappedSources.map(source=><Button key={`${source.fileHash}/${source.sheetName}`} disabled={busy} onClick={()=>{const index=sources.findIndex(item=>item.fileHash===source.fileHash&&item.sheetName===source.sheetName),input=storeInputs.current.get(index);input?.scrollIntoView?.({block:'center'});input?.focus();}}>定位 {source.sheetName}（{source.rowCount} 条）</Button>)}</Panel>:null}
      {current?<label className="report-mode">已有来源处理<select aria-label="已有来源处理" disabled={busy} value={retaining?'append':'replace'} onChange={event=>{invalidate('mode');setRetaining(event.target.value==='append');}}><option value="append">保留已有来源，加入本次筛选</option><option value="replace">以本次筛选替换全部已有来源</option></select></label>:null}
      {kind==='deduction'&&hasSelection?<div className="report-source-scope"><p>当前货号涉及 {selectedSources.length} / {sources.length} 个工作表。</p><label><input type="checkbox" disabled={busy} checked={showAllSources} onChange={event=>setShowAllSources(event.target.checked)}/>显示未涉及的工作表</label></div>:null}
      <div className="report-source-list">{visibleSources.map(({source,index})=>{
        const missing=missingSourceFields(source,kind);
        return <div className="report-source" key={`${source.fileHash}/${source.sheetName}`}><div className="report-source-heading"><strong>{source.fileName} / {source.sheetName}</strong><Button disabled={busy} onClick={()=>{invalidate('sources');setSources(items=>items.filter((_,i)=>i!==index));}}>移除此来源</Button></div>
          <p>{source.cells.length} 条表格记录 · {missing.length?`未识别${missing.map(field=>fieldLabels[field]).join('、')}列，请展开高级设置修复。`:`已识别${kind==='dispatch'?'登记人、数量':'供方货号、金额'}${kind==='deduction'?`（${supplementHeaders(source,source.headerRow)[Number(source.mapping.amount)]}）`:''}`}</p>
          {<><label>店铺号（源记录为空时采用）<select aria-label={`${source.sheetName} 实际店铺`} ref={node=>{if(node)storeInputs.current.set(index,node);else storeInputs.current.delete(index);}} disabled={busy} value={source.store} onChange={event=>patch(index,{store:event.target.value})}><option value="">请选择实际店铺</option>{state.stores.map(store=><option key={store}>{store}</option>)}</select></label>{kind==='deduction'&&source.store&&suggestDeductionStore(source.sheetName,state.stores)===source.store?<p className="report-store-match">已识别工作表 {source.sheetName} 对应 {source.store}，可在上方修改。</p>:null}</>}
          {dispatch && <DispatchReceiptNotice source={source} review={draft.stats.receipts.get(source)} />}
          <details><summary>高级设置 · 表头与字段映射</summary><label>表头行（{source.sourceFormat==='csv'?'CSV 物理行':'工作表行'}）<input disabled={busy} type="number" min="1" max={source.sourceRows?.at(-1)??source.cells.length} value={source.headerRow} onChange={event=>patch(index,{headerRow:Number(event.target.value),mapping:suggestSupplementMapping(supplementHeaders(source,Number(event.target.value)),kind)})}/></label>
            <div className="report-mapping">{Object.keys(supplementFields).filter(field=>kind==='dispatch'?field!=='amount':field!=='quantity').map(field=><label key={field}>{fieldLabels[field]}<select disabled={busy} value={source.mapping[field]} onChange={event=>patch(index,{mapping:{...source.mapping,[field]:event.target.value}})}><option value="-1">未映射</option>{supplementHeaders(source,source.headerRow).map((header,column)=><option key={column} value={column}>{column+1} · {String(header)}</option>)}</select></label>)}</div>
          </details>
        </div>;
      })}</div>
    </>:kind==='dispatch'?state.stores.map(store=><label className="form-field" key={store}>{store} 代发件数<input className="text-input" aria-label={`${store} 代发件数`} type="number" min="0" step="1" placeholder="未登记可留空" disabled={busy} value={amounts[store]??''} onChange={event=>{invalidate();setAmounts(previous=>({...previous,[store]:event.target.value}));}}/></label>):(mode === 'missing' ? missingStores : state.stores).map(store=><label className="form-field" key={store}>{store} 扣款金额（保留正负，真实零填 0，未取得留空）<input className="text-input" type="number" step="any" disabled={busy} value={amounts[store]??''} onChange={event=>{invalidate();setAmounts(previous=>({...previous,[store]:event.target.value}));}}/></label>)}
    {kind==='deduction'&&mode==='files'?<details><summary>没有扣款来源的店铺：明确真实零值</summary>{state.stores.map(store=><label key={store}><input type="checkbox" disabled={busy} checked={zeroStores.includes(store)} onChange={event=>{invalidate();setZeroStores(previous=>event.target.checked?[...previous,store]:previous.filter(name=>name!==store));}}/>{store} 本月扣款为 0</label>)}</details>:null}
    {notice?<p role="status">{notice}</p>:null}
    {draft.stats.skipped?<p role="status">已跳过 {draft.stats.skipped} 条无数量记录，来源位置已保留。</p>:null}
    {draft.stats.unassigned.length?<Panel className="report-source-notice"><p role="status">来源表有 {draft.stats.unassigned.length} 条登记人不明记录，已排除，未计入任何登记人。可在原表补齐登记人后重新导入。</p><details><summary>查看未归属记录</summary>{draft.stats.unassigned.slice(0,100).map(row=><p key={`${row.sourceName}/${row.sourceSheet}/${row.sourceRow}`}>{row.sourceName} / {row.sourceSheet} · {supplementRowLabel(row)} · {row.rawQuantity || '无数量'} 件</p>)}{draft.stats.unassigned.length>100?<p>仅显示前 100 条，完整位置保留在来源记录中。</p>:null}</details></Panel>:null}
    {draft.stats.addedRows.some(row=>row.quantityFromText)?<p role="status">已将 {draft.stats.addedRows.filter(row=>row.quantityFromText).length} 条文本数量识别为有效数字，共 {exactSum(draft.stats.addedRows.filter(row=>row.quantityFromText),'quantityExact')} 件，已计入预览。</p>:null}
    {draft.stats.dated > 0 && <p>已从原表补全 {draft.stats.dated} 行登记日期，原代发件数保留。</p>}
      {draft.stats.duplicates?<p>已有 {draft.stats.duplicates} 条重复源记录已跳过。</p>:null}
    {previewPending&&!dispatch?<p role="status">正在更新预览…</p>:null}
    {finalCandidate?<Panel className="report-adoption-preview"><strong>{state.ledger.period} 整月导入预览</strong>
      {mode==='files'?<p>本次筛选新增 {draft.stats.addedRows.length} 行 / {showTotal(exactSum(draft.stats.addedRows,dispatch?'quantityExact':'signedAmountExact'))} {unit}；保留已有 {draft.stats.retainedCount} 行{current&&retaining?`（原采用 ${showTotal(oldTotal)} ${unit}）`:''}。</p>:null}
      <p className="report-final-total">最终整月：{kind==='dispatch'?`采用 ${finalTotal} 件`:`有符号扣款合计 ${displayMoneyToCents(finalTotal)} 元`} · 共 {finalCandidate.rows.length} 行</p>
      {dispatchOnlyStores && <p>{dispatchOnlyStores} 本月仅有代发，件数已计入合计。</p>}
      {kind==='dispatch'?<p className="report-dispatch-amount">代发金额 ¥{displayMoney(new Exact(finalTotal).times(state.ledger.warehouseRate??'0.7'))}（{finalTotal} 件 × 每件 {state.ledger.warehouseRate??'0.7'} 元）。这笔仓储节省采用后立即计入整月利润汇总。</p>:null}
      {finalCandidate.missingStores.length?<p>尚未取得扣款：{finalCandidate.missingStores.join('、')}。</p>:null}
      <div className="report-preview-rows"><table><thead><tr><th>来源 / 位置</th><th>店铺 / {label}</th><th>单号 / SKC</th><th>{kind==='dispatch'?'件数':'金额'}</th><th>来源说明 / 备注</th></tr></thead><tbody>{finalCandidate.rows.slice(0,100).map((row,index)=><tr key={index}><td>{row.sourceName} / {row.sourceSheet}<br/>{supplementRowLabel(row)}</td><td>{row.store} / {row.ownerMarker}</td><td>{row.businessId} / {row.platformSkc}</td><td title={dispatch ? undefined : row.signedAmountExact}>{dispatch ? row.quantityExact : displayMoneyToCents(row.signedAmountExact)}</td><td>{row.inheritedFrom?`登记人沿用${row.sourceFormat==='csv'?'CSV 物理':'来源'}第 ${row.inheritedFrom} 行；`:''}{row.amountHeader}{(row.remarks??[]).map(note=>`${note.header||`第${note.column}列`}：${note.value}`).join('；')}</td></tr>)}</tbody></table></div>
      {finalCandidate.rows.length>100?<p>预览前 100 行，导入包含全部 {finalCandidate.rows.length} 行。</p>:null}
    </Panel>:null}
    {visibleConflicts.length?<Panel className="report-conflicts"><strong ref={issueTarget} tabIndex={-1}>跨文件相似记录 · {visibleConflicts.length} 条</strong><p>核对后可排除重复行，或保留合法分摊；预览自动更新。</p><ul>{visibleConflicts.map((row,index)=><li key={index}><span>{row.previousSourceName} / {supplementRowLabel({sourceSheet:row.previousSourceSheet,sourceRow:row.previousSourceRow,recordRow:row.previousRecordRow,sourceFormat:row.previousSourceFormat,businessId:row.businessId})} 与 {row.sourceName} / {supplementRowLabel(row)} · {row.platformSkc}</span><Button disabled={busy} onClick={()=>{noteChange('exclude',{sourceRow:row.sourceRow});setPreview(null);setReviewed(false);setExcludedRows(previous=>[...previous,supplementRowIdentity(row)]);}}>排除此条</Button></li>)}</ul>{blocked?<Button disabled={busy} onClick={()=>{noteChange('review');setPreview(null);setReviewed(true);}}>保留全部记录</Button>:<p role="status">已核对并保留全部记录。</p>}</Panel>:null}
    {dispatch && draft.rowErrors && <section className="report-row-errors" ref={issueTarget} tabIndex={-1} aria-label="异常行">
      <strong>{draft.issue.sourceName} / {draft.issue.sourceSheet}</strong>
      {draft.rowErrors.slice(0,100).map(row=><p key={row.sourceRow}>{supplementRowLabel(row)}　{row.message}</p>)}
      {draft.rowErrors.length>100 && <p>显示前 100 行。修正后请重新选择文件。</p>}
    </section>}
    {!dispatch&&((draft.error&&!draft.stats.unmappedSources.length)||error)?<p role="alert">{error||draft.error}</p>:null}
    {!dispatch&&error&&draft.ready?<Button disabled={busy||previewPending} onClick={()=>setRetry(value=>value+1)}>重新读取预览</Button>:null}
  </Modal>;
}

export function AdoptedDispatchNotice({ rows = [], locked = false }) {
  const inherited = legacyUnassignedDispatchRows(rows);
  return inherited.length ? <Panel className="report-source-notice"><p role="status">当前采用包含 {inherited.length} 条由上一登记人顺延归属的 XLSX 记录，共 {exactSum(inherited,'quantityExact')} 件，源表没有明确登记人归属。历史采用值保持不变。</p><p>请核对源表后重新导入；替换已有来源即可应用新的归属规则。</p><details><summary>查看原采用中的未明确归属行</summary>{inherited.slice(0,100).map(row=><p key={supplementRowIdentity(row)}>{row.sourceName} / {row.sourceSheet} · {supplementRowLabel(row)} · {row.quantityExact} 件</p>)}</details></Panel> : null;
}

function SourceActions({ data, busy, onEdit, missingStores }) {
  const { dispatch, procurement, deduction, ledger } = data;
  const money = amount => '¥' + groupAmountText(displayMoneyToCents(amount));
  const dispatchHint = dispatch
    ? '已登记 ' + dispatch.adoptedQuantityExact + ' 件 · ' + money(new Exact(dispatch.adoptedQuantityExact).times(ledger.warehouseRate ?? '0.7'))
    : '代发可选填，未录入时利润不含代发。';
  const procurementHint = procurement?.count
    ? '已导入 ' + procurement.stores.length + ' 家店 · ' + procurement.quantity + ' 件 · 货款 ' + money(procurement.revenue)
    : '按店铺导入代采记账表';
  const deductionHint = deduction
    ? '已登记 ' + money(deduction.signedAmountExact) + (missingStores.length ? ' · 部分店铺待取得' : '')
    : '扣款未齐时可导出未扣款报告。';
  return <div className="report-source-actions" role="group" aria-label="本月补充来源">
    <Button icon={Truck} variant="ghost" disabled={busy} aria-haspopup="dialog" title={dispatchHint} onClick={() => onEdit('dispatch')}>{dispatch ? '更新代发' : '登记代发'}</Button>
    <Button icon={ShoppingCart} variant="ghost" disabled={busy} aria-haspopup="dialog" title={procurementHint} onClick={() => onEdit('procurement')}>{procurement?.count ? '管理代采记录' : '导入代采记账表'}</Button>
    <Button icon={ReceiptText} variant="ghost" disabled={busy} aria-haspopup="dialog" title={deductionHint} onClick={() => onEdit('deduction')}>{deduction ? '更新扣款' : '登记扣款'}</Button>
  </div>;
}

export default function MonthlyReportManager({ ledgerId, workspaceId, missingCostCount, calculation, onOpenCosts, onState, editor, onEdit, compact = false, selectedStore = 'all', procurementProfits, onProcurementImported }) {
  const costGuard = useCostEditingGuard(workspaceId, ledgerId);
  const {notify}=useToast();
  const [retry,setRetry]=useState(0),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const exportingRef=useRef(false);
  const [exportStage,setExportStage]=useState('');
  const [historyOpen,setHistoryOpen]=useState(false);
  const state=useLiveQuery(async()=>{try{return {ledgerId,workspaceId,data:await readMonthlyReportState(ledgerId,{includeReports:false})};}catch(error){recordSupport('report_read',{},error);return {ledgerId,workspaceId,error:error.message};}},[ledgerId,workspaceId,retry]);
  useEffect(()=>{onState?.(state);},[state,onState]);
  if(!state||state.ledgerId!==ledgerId||state.workspaceId!==workspaceId)return <Panel>正在读取本月报告...</Panel>;
  if(state.error)return <Panel><p role="alert">{state.error}</p><Button onClick={()=>setRetry(value=>value+1)}>重新读取报告</Button></Panel>;
  const data=state.data;
  const missing=missingCostCount===undefined?data.ledger.costSummary?.missingCount:missingCostCount;
  const readiness=reportReadiness({...data,ledger:{...data.ledger,operationWorkflow:2},missingCount:missing});
  const nextKind=readiness.financialReady?'financial':'pre_deduction';
  const preview = !costGuard.blocked && readiness.baseReady ? monthlyExportPreview(data, calculation, nextKind) : null;
  const awaitingPreview = calculation !== undefined && readiness.baseReady && !preview;
  const money = amount => '¥' + groupAmountText(displayMoneyToCents(amount));
  const financialReady = nextKind === 'financial' && !costGuard.blocked && missing === 0;
  let costStatus = nextKind === 'financial' ? '本次包含各店扣款' : '本次为未扣款利润';
  if (costGuard.blocked) costStatus = costGuard.title;
  else if (missing == null) costStatus = '正在核对成本';
  else if (awaitingPreview) costStatus = data.stores?.length ? '正在核对整月导出金额…' : '请先导入本月台账';
  else if (missing > 0) costStatus = [costGuard.title, `还有 ${missing} 条店铺 SKU 待补成本`].filter(Boolean).join('，');
  async function exportCurrent(){
    if(exportingRef.current || costGuard.blocked)return;
    exportingRef.current=true;
    setBusy(true);setError('');
    let archived;
    try{
      const input={ledgerId,kind:nextKind,...(preview ? { expectedSummary: preview } : {})};
      archived=await createCurrentProfitReport(input,{onProgress:setExportStage});
      setExportStage('正在准备 Excel 下载…');
      await downloadReportFile(archived);
      notify('利润表已导出并留档。');
    }catch(error){
      recordSupport(archived?'report_download':'report_export',{},error);
      setError(archived?'报告已留档，可在“导出记录”中重新下载。'+error.message:error.message);
    }finally{exportingRef.current=false;setBusy(false);setExportStage('');}
  }
  return <Panel className="monthly-report-manager" id="monthly-reports" tabIndex={-1}>
    {!compact ? <div className="report-heading"><h2>本月报告 · {data.ledger.period}</h2></div> : null}
    <div className="report-primary-actions">
      <p role="status" className={financialReady ? 'report-ready' : 'report-notice'}>
        {financialReady
          ? <CheckCircle2 size={16} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
        {preview ? <span className="report-export-summary">
          <span>导出全部 {preview.stores.length} 家店 · {nextKind === 'financial' ? '扣后利润' : '未扣款利润'} <strong>{money(preview.amount)}</strong></span>
          {preview.excludedDeduction != null && <small>本次未计入已登记扣款 {money(preview.excludedDeduction)}</small>}
        </span> : costStatus}
      </p>
      {missing>0&&onOpenCosts?<Button onClick={onOpenCosts}>{costGuard.lastConfirmedFinished?'查看缺成本项':costGuard.blocked?'查看临时结果':'补齐成本'}</Button>:null}
      <SourceActions data={data} busy={busy} onEdit={onEdit} missingStores={readiness.missingStores} />
      <div className="report-export-actions">
        <Button icon={History} aria-haspopup="dialog" disabled={busy} onClick={() => setHistoryOpen(true)}>导出记录</Button>
        <Button icon={Download} variant="primary" loading={busy} disabled={busy||costGuard.blocked||!readiness.baseReady||awaitingPreview} onClick={exportCurrent}>{nextKind==='financial'?'导出利润表':'导出未扣款报告'}</Button>
      </div>
    </div>

    {exportStage ? <div className="erp-collection-meter" role="status"><span>{exportStage}</span><progress aria-label="报告导出进度" /></div> : null}
    <AdoptedDispatchNotice rows={data.adoptedRows} />
    {historyOpen && <ReportHistoryDialog key={JSON.stringify([workspaceId, ledgerId])} ledgerId={ledgerId} workspaceId={workspaceId} period={data.ledger.period} onClose={() => setHistoryOpen(false)} />}
    {editor==='procurement' ? <StoreProcurementEditor key={ledgerId} state={data} defaultStore={selectedStore} profits={procurementProfits} onImported={onProcurementImported} onClose={()=>onEdit(null)} />
      : editor ? <SupplementEditor key={ledgerId+'/'+editor} state={data} kind={editor === 'missing-deductions' ? 'deduction' : editor}
          fillMissing={editor === 'missing-deductions'} onClose={()=>onEdit(null)} /> : null}
    {error?<p role="alert">{error}</p>:null}
  </Panel>;
}
