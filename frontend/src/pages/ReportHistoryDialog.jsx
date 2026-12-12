import { useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Download, RotateCcw, Trash2 } from 'lucide-react';
import { Button, Modal, useToast } from '../components/UI';
import { readMonthlyReportHistory, readProfitReportDownload, setReportHistoryDeleted } from '../data/repositories/profitReportRepository';
import { downloadReportFile } from '../lib/profitReportWorkbook';
import { displayMoneyToCents, groupAmountText } from '../domain/profitAmounts';
import { recordSupport } from '../lib/supportLog';

const reportName = report => (report.kind === 'financial' ? '利润表' : '未扣款报告') + ' · 第 ' + report.revision + ' 版';

function ReportHistoryRow({ report, deleted, busy, canManage, onAction }) {
  const value = report.totalsExact?.profitExact ?? report.displayTotals?.profit;
  const label = reportName(report);
  return <li className="report-history-row">
    <div><strong>{label}</strong><time dateTime={report.createdAt}>{new Date(report.createdAt).toLocaleString('zh-CN', { hour12: false })}</time></div>
    <span className="report-history-profit" title={value == null ? undefined : '归档利润 ¥' + value}>
      {value == null ? '待核' : '¥' + groupAmountText(displayMoneyToCents(value))}
    </span>
    <span className="report-history-actions">
      {!deleted && <Button icon={Download} disabled={busy} aria-label={'下载原件 ' + label} onClick={() => onAction(report, 'download')}>下载原件</Button>}
      {canManage && <Button icon={deleted ? RotateCcw : Trash2} variant={deleted ? 'secondary' : 'ghost'} disabled={busy}
        aria-label={(deleted ? '恢复' : '删除') + label + '导出记录'} onClick={() => onAction(report, deleted ? 'restore' : 'delete')}>{deleted ? '恢复' : '删除'}</Button>}
    </span>
  </li>;
}

export default function ReportHistoryDialog({ ledgerId, workspaceId, period, onClose }) {
  const { notify } = useToast();
  const [retry, setRetry] = useState(0);
  const [selection, setSelection] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const state = useLiveQuery(async () => {
    try {
      const data = await readMonthlyReportHistory(ledgerId);
      if (data.ledger.workspaceId !== workspaceId || data.ledger.period !== period) throw new Error('账本范围已变化，请重新打开导出记录。');
      return { ledgerId, workspaceId, data };
    } catch (failure) {
      recordSupport('report_read', {}, failure);
      return { ledgerId, workspaceId, error: failure.message };
    }
  }, [ledgerId, workspaceId, period, retry]);
  const ready = state?.ledgerId === ledgerId && state.workspaceId === workspaceId;
  const data = ready && state.data;
  const deletedIds = new Set(data?.deletedReportIds);
  const current = [], deleted = [];
  for (const report of data?.reports ?? []) (deletedIds.has(report.id) ? deleted : current).push(report);
  const showingDeleted = selection ?? (!current.length && deleted.length > 0);
  const rows = showingDeleted ? deleted : current;

  async function actOnReport(report, action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    // Do not change lists under the pointer after the last delete or restore.
    setSelection(showingDeleted);
    try {
      if (action === 'download') {
        const original = await readProfitReportDownload(report.id);
        await downloadReportFile(original.report, { useStoredFile: true });
      } else {
        const remove = action === 'delete';
        await setReportHistoryDeleted({ workspaceId, ledgerId, mode: data.ledger.accountingMode, reportId: report.id, deleted: remove });
        notify(remove ? '记录已移至「已删除」，可随时恢复。' : '记录已恢复，可在「已导出」下载原件。');
      }
    } catch (failure) {
      if (action === 'download') recordSupport('report_download', {}, failure);
      setError(failure.message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <Modal open size="large" className="report-history-dialog" title={period + ' · 导出记录'} onClose={onClose}>
    {!ready ? <p role="status">正在读取导出记录…</p> : state.error ?
      <p role="alert">{state.error} <Button onClick={() => setRetry(n => n + 1)}>重新读取</Button></p> :
      <>
        <div className="report-history-filters" role="group" aria-label="记录状态">
          {[current, deleted].map((items, index) => <button key={index} type="button" aria-pressed={showingDeleted === Boolean(index)}
            disabled={busy} onClick={() => { setSelection(Boolean(index)); setError(''); }}>
            {index ? '已删除' : '已导出'} <span>{items.length}</span>
          </button>)}
        </div>
        {error && <p role="alert">{error}</p>}
        {rows.length ? <ul className="report-history-list" aria-label={showingDeleted ? '已删除记录' : '已导出记录'}>
          {rows.map(report => <ReportHistoryRow key={report.id} report={report} deleted={showingDeleted}
            busy={busy} canManage={data.canManageHistory} onAction={actOnReport} />)}
        </ul> : <p role="status" className="report-history-empty">
          {showingDeleted ? '没有已删除的记录' : deleted.length ? '没有可下载的记录，可切换到「已删除」查看。' : '本月还没有导出记录'}
        </p>}
      </>}
  </Modal>;
}
