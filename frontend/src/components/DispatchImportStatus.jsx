import { useEffect } from 'react';
import { AlertCircle, Info } from 'lucide-react';
import { supplementRowLabel } from '../domain/monthlySupplements';
import { recordSupport } from '../lib/supportLog';
import { Button } from './UI';
import SupportLogButton from './SupportLogButton';

// These are also used for the selected file's structural diagnostics. Position
// and column numbers are one-based, zero means the column is not mapped.
export function sourceDetails(source, index) {
  if (!source) return {};
  const column = key => Number(source.mapping[key]) + 1;
  return {sourceIndex: index + 1, sourceFormat: source.sourceFormat, sourceRows: source.cells.length,
    headerRow: source.headerRow, ownerColumn: column('owner'), quantityColumn: column('quantity'),
    storeColumn: column('store'), dateColumn: column('date'), orderColumn: column('businessId'),
    skcColumn: column('platformSkc'), order1688Column: column('order1688')};
}

export function dispatchImportStatus({busyStage, failure, draft, sources, mode, stores, selection,
  periodCount, availablePeriods, pending, candidate, conflicts, blocked}) {
  if (busyStage) return {message: busyStage === 'read' ? '正在读取代发表，请稍候。' : '正在保存本月代发，请稍候。'};
  if (failure) return failure;
  if (mode === 'files') {
    if (!sources.length) return {message:'请选择代发表（XLSX 或 CSV）。'};
    if (!selection && sources.every(source => Number(source.mapping.owner) < 0)) {
      const source = sources[0];
      return {code:'fields_missing', message:'未识别登记人列。请在该来源的高级设置中选择表头行和登记人列。',
        sourceName:source.fileName, sourceSheet:source.sheetName, fileHash:source.fileHash, sourceRow:source.headerRow};
    }
    if (!periodCount) return {code:'month_missing', message:availablePeriods.length
      ? '所选月份没有代发记录。请核对原表日期，并勾选要计入的来源月份。'
      : '未找到代发记录。请检查表头行和表头下方的数据。'};
    if (!selection) return {message:'请选择登记人，或选择“全部登记人”。'};
  } else if (!stores.length) {
    return {message:'本月没有可手工录入的店铺。可切换为“导入来源表”，选择已完成采购代发导出表。'};
  }
  if (draft.issue) return draft.issue;
  if (draft.error) return {code:'validation_failed', message:draft.error};
  if (!draft.ready) return {message:'请至少填写一家店铺的代发件数，允许填 0。'};
  if (pending || !candidate) return {message:'正在更新代发预览，完成后即可核对。'};
  if (blocked) return {code:'overlap', stage:'preview',
    message:`有 ${conflicts.length} 条跨文件相似记录待核对。请排除重复行，仅在确认没有重复计数时保留全部。`};
  return null;
}

export default function DispatchImportStatus({id, status, context, sources, conflicts, jump, retry}) {
  const {code, message, fileHash, sourceSheet, sourceName, sourceRow, recordRow, sourceFormat, stage, error} = status;
  const index = sources.findIndex(source => source.fileHash === fileHash && source.sheetName === sourceSheet);
  const { caseId } = context;
  useEffect(() => {
    if (code) recordSupport(code, {...context, ...sourceDetails(sources[index], index), conflicts,
      sourceRow, stage:stage || 'validate'}, error);
  }, [code,context,sources,index,conflicts,sourceRow,stage,error]);
  const Icon = code ? AlertCircle : Info;
  const position = sourceRow && supplementRowLabel({sourceRow,recordRow,sourceFormat,sourceSheet});
  return <>
    <div className={`dispatch-import-status${code ? ' is-blocked' : ''}`} id={id} role="status" aria-live="polite" aria-atomic="true">
      <Icon size={18} aria-hidden="true" />
      <div>
        <p>{code && <strong>暂时无法导入</strong>}{message}</p>
        {(sourceName || sourceSheet || position) && <p className="dispatch-issue-location">
          {position && <b>{position}</b>}{sourceSheet && <span>{sourceSheet}</span>}
          {sourceName && <span>{sourceName}</span>}
        </p>}
      </div>
    </div>
    {code && <div className="dispatch-issue-actions">
      <span>排错编号 <b className="mono">{caseId}</b></span>
      <SupportLogButton caseId={caseId} />
      {jump && <Button onClick={jump}>{code === 'overlap' ? '核对相似记录' : '查看异常行'}</Button>}
      {retry && <Button onClick={retry}>重新读取预览</Button>}
    </div>}
  </>;
}
