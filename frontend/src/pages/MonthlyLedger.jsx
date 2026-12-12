import SummaryMetric from '../components/SummaryMetric';
import { useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { BarChart3, CalendarDays, Download, FileSpreadsheet, Plus, Trash2, TrendingUp } from "lucide-react";
import AppShell from "../components/AppShell";
import WorkspaceLedgerControls from "../components/WorkspaceLedgerControls";
import { useWorkspaceLedgerScope } from "../lib/useWorkspaceLedgerScope";
import { Badge, Button, EmptyState, Modal, PageHeader, Panel, ProgressBar, SearchInput, useToast } from "../components/UI";
import { deleteMonthlyLedger, formatLedgerPeriod, listLedgerSummaries } from "../data/database";
import { filterMonthlyLedgers } from "../lib/ledgerFilter";
import { exportWorkbook } from "../lib/spreadsheetExport";
import { withCurrentLedgerResults } from "../data/repositories/ledgerOverviewRepository";
import { currentLedgerResult } from "../domain/ledgerWorkflow";
import { readAccountingMode } from "../data/repositories/inventoryAccountingRepository";
import { confirmSalesSourceCoverage, listLedgerSalesSources } from '../data/repositories/salesSourceCoverageRepository';
import { attachLedgerOriginal, readLedgerOriginal } from '../data/repositories/ledgerSourceFileRepository';

import { CostFraction, Exact, groupedAmount, groupedCurrency as money, displayMoneyToCents } from '../domain/profitAmounts';

const ledgerStateLabels = {
  draft: "草稿",
  cost_pending: "待核对成本",
  approval_pending: "待确认成本",
  ready: "成本已齐",
  finalized: "可继续调整",
  locked: "可继续调整",
};

const ledgerStateTones = {
  draft: "neutral",
  cost_pending: "warning",
  approval_pending: "warning",
  ready: "success",
  finalized: "success",
  locked: "neutral",
};

function ledgerProgress(ledger) {
  const expected = ledger.costSummary?.expectedCount ?? ledger.summary?.skuLineCount ?? 0;
  const matched = ledger.costSummary?.formalMatchedCount ?? ledger.costSummary?.matchedCount ?? 0;
  return expected > 0 ? Math.round((matched / expected) * 100) : 0;
}

function LedgerSourceEntry({ source, busy, onDownload, onAttach, onConfirm }) {
  const input = useRef(null);
  const coverage = source.procurement ? '店铺代采' : source.coverage?.scope === 'partial' ? '部分台账'
    : source.coverage?.scope === 'full_month' ? (source.coverage.supplierNumbers?.length ? '所选货号整月台账' : '整月台账') : '覆盖范围待核实';
  return <article className="ledger-source-entry">
    <h3>{source.fileName || '旧批次未记录文件名'}</h3>
    <p>{source.store || '店铺未记录'} · {coverage}{source.createdAt && <> · {new Date(source.createdAt).toLocaleDateString('zh-CN')} 导入</>}</p>
    <p>{source.rowCount != null && <>导入 {source.rowCount} 行 · </>}当前采用 {source.activeCount} 行</p>
    {source.hasOriginal ? <Button icon={Download} disabled={busy} onClick={onDownload}>下载原始台账</Button> : <>
      <p>{source.canAttach ? '原件未留存，可选择当时导入的文件补回。' : '原件未留存'}{source.missingDigest ? '。旧批次缺少文件指纹，无法核验补存。' : ''}</p>
      {source.canAttach && <><input ref={input} type="file" hidden onChange={event => {
        const file = event.target.files[0]; event.target.value = ''; if (file) onAttach(file);
      }} /><Button disabled={busy} onClick={() => input.current.click()}>补存原件</Button></>}
    </>}
    {source.eligible && <><p>如果当时导入了本店整月全部商品，可确认范围以更新销量参考。</p>
      <Button disabled={busy} onClick={onConfirm}>确认此来源包含本店整月全部商品</Button></>}
  </article>;
}

export default function MonthlyLedger() {
  const navigate = useNavigate();
  const location = useLocation();
  const startImport = () => navigate('/import-preview', { state: { importReturnTo: '/ledger' + location.search } });
  const { notify } = useToast();
  const [refresh, setRefresh] = useState(0);
  const listResult = useLiveQuery(async () => {
    try {
      const items = await listLedgerSummaries();
      const mode = items[0]?.workspaceId ? await readAccountingMode(items[0].workspaceId) : 'weighted';
      return { items, mode };
    }
    catch (error) { return { error: error.message }; }
  }, [refresh], null);
  const scope = useWorkspaceLedgerScope(listResult?.items ?? null);
  function openProfit(id) {
    const query = scope.context?.selected?.id === id ? scope.context.query : 'ledger=' + encodeURIComponent(id);
    navigate('/profit?' + query);
  }
  const computedResult = useLiveQuery(async () => {
    if (!listResult || listResult.error) return null;
    try { return { source: listResult, items: await withCurrentLedgerResults(listResult.items) }; }
    catch (error) { return { source: listResult, items: listResult.items, error: error.message }; }
  }, [listResult, refresh], null);
  const result = computedResult?.source === listResult ? computedResult : listResult;
  const loadingResults = Boolean(listResult && !listResult.error && computedResult?.source !== listResult);
  const items = result?.items ?? [];
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [query, setQuery] = useState("");
  const [sourceLedger, setSourceLedger] = useState(null);
  const [confirmingSource, setConfirmingSource] = useState(false);
  const [sourceAttempt, setSourceAttempt] = useState(0);
  const sourceResult = useLiveQuery(async () => {
    if (!sourceLedger) return null;
    try { return { ledgerId: sourceLedger.id, attempt: sourceAttempt, items: await listLedgerSalesSources(sourceLedger.id) }; }
    catch (error) { return { ledgerId: sourceLedger.id, attempt: sourceAttempt, error: error?.message || '本机数据读取失败。' }; }
  }, [sourceLedger?.id, sourceAttempt], null);
  const sourceState = sourceResult?.ledgerId === sourceLedger?.id && sourceResult?.attempt === sourceAttempt ? sourceResult : null;
  const confirmSource = async batchId => {
    setConfirmingSource(true);
    try { await confirmSalesSourceCoverage({ ledgerId: sourceLedger.id, batchId, confirmed: true }); setSourceAttempt(value => value + 1); notify('已确认整月来源，销量标签将自动刷新。'); }
    catch (error) { notify(error.message, 'error'); }
    finally { setConfirmingSource(false); }
  };
  async function originalFile(batchId, file) {
    setConfirmingSource(true);
    try {
      if (file) {
        await attachLedgerOriginal(sourceLedger.id, batchId, file);
        setSourceAttempt(value => value + 1);
        notify('原文件已核验并补存。');
      } else {
        const { fileName, bytes } = await readLedgerOriginal(sourceLedger.id, batchId);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
        const link = document.createElement('a');
        link.href = url; link.download = fileName || '台账原件'; link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) { notify(error.message, 'error'); }
    finally { setConfirmingSource(false); }
  }

  // The shared list is newest first for default selection and pending tasks.
  // Only the visible cards follow calendar order.
  const filteredItems = useMemo(() => filterMonthlyLedgers(items, query, ledgerStateLabels)
    .toSorted((a, b) => a.period.localeCompare(b.period)), [items, query]);

  const currentYear = String(new Date().getFullYear());
  const yearLedgers = items.filter((item) => item.period.startsWith(currentYear));
  const yearQuantity = yearLedgers.reduce((total, item) => total.plus(item.summary?.quantityExact ?? item.summary?.quantity ?? 0), new Exact(0));
  const yearResults = yearLedgers.map(item => item.currentResult ?? currentLedgerResult(item));
  const currentProfits = yearResults.filter(result => result.profit != null);
  const yearProfit = currentProfits.reduce((total, result) =>
    total.plus(result.profitFraction ?? result.profitExact ?? result.profit), new CostFraction(0n)).decimal();
  const deductionCounts = ['complete', 'partial', 'missing'].map(status => yearResults.filter(result => result.deductionStatus === status).length);
  const pending = items.find(item => item.currentResult?.needsAttention);
  const pendingLabel = pending?.currentResult?.state === 'pending' ? '待补成本' : '待补扣款';

  const deleteLedger = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteMonthlyLedger(deleteTarget.id, "local-user");
      notify(`${formatLedgerPeriod(deleteTarget.period)}账本及关联明细已删除。`);
      setDeleteTarget(null);
    } catch (error) {
      notify(error.message, "error");
    } finally {
      setDeleting(false);
    }
  };

  const exportArchive = async () => {
    setExporting(true);
    try {
      await exportWorkbook(items.map((ledger) => ({
        月份: ledger.period,
        状态: ledgerStateLabels[ledger.status] ?? ledger.status,
        分组数: ledger.summary?.groupCount ?? 0,
        "SKU 明细数": ledger.summary?.skuLineCount ?? 0,
        销量: ledger.summary?.quantity ?? 0,
        销售金额: ledger.summary?.revenue ?? 0,
        当前利润: (ledger.currentResult ?? currentLedgerResult(ledger)).profit ?? "待核算",
        利润来源: (ledger.currentResult ?? currentLedgerResult(ledger)).label,
        更新时间: ledger.updatedAt,
      })), "shopeers-monthly-ledgers.xlsx", "月度账本");
      notify(`已导出 ${items.length} 个月度账本摘要。`);
    } catch (error) {
      notify(`导出失败：${error.message}`, "error");
    } finally {
      setExporting(false);
    }
  };

  return (
    <AppShell pageClass="ledger-page">
      <PageHeader
        title="月度账本"
        description="每个自然月保存独立的销售数据、成本来源和利润结果，人工可以随时补充或修正。"
        actions={<><Button icon={Download} loading={exporting} disabled={exporting || loadingResults || Boolean(result?.error) || items.length === 0} onClick={exportArchive}>导出归档</Button><Button variant={items.length > 0 ? "primary" : "secondary"} icon={Plus} onClick={startImport}>新建或导入账本</Button></>}
      />

      {listResult?.items?.length > 0 && <WorkspaceLedgerControls scope={scope}
        onError={message => notify('切换失败 · ' + message, 'error')}
        onOpenHome={() => navigate('/workspace?' + new URLSearchParams({ ledger: scope.context.selected.id }))} />}

      <div className="ledger-filter-bar">
        <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索月份或账本状态..." />
        <span className="ledger-filter-count">{!result ? '正在读取账本…' : result.error ? '读取失败' : `显示 ${filteredItems.length} / ${items.length} 个账本`}</span>
      </div>

      {result && !result.error && items.length > 0 ? <div className="summary-metrics ledger-stat-grid">
        <SummaryMetric className="ledger-stat" icon={CalendarDays} label="已建立月份" value={items.length} />
        <SummaryMetric className="ledger-stat" icon={TrendingUp} label={currentYear + ' 年当前利润'}
          value={loadingResults ? '正在核算…' : currentProfits.length ? money(displayMoneyToCents(yearProfit)) : '--'}
          detail={<>{loadingResults ? '月份已加载，正在读取利润摘要' : `扣款齐全 ${deductionCounts[0]} 月 · 部分扣款 ${deductionCounts[1]} 月 · 未扣款 ${deductionCounts[2]} 月`}
            {!loadingResults && yearResults.some(result => result.profit == null) && <><br />不含成本未齐月份</>}</>} />
        <SummaryMetric className="ledger-stat" icon={BarChart3} label={currentYear + ' 年导入销量'} value={groupedAmount(yearQuantity)} />
        <SummaryMetric className="ledger-stat pending" icon={CalendarDays} label="当前待处理" tone={pending ? 'warning' : undefined}
          value={loadingResults ? '正在核对…' : pending ? formatLedgerPeriod(pending.period) : '无'}
          detail={loadingResults ? '正在检查成本与扣款' : pending ? pendingLabel : '成本与扣款均已齐全'} />
      </div> : null}

      {!result ? <Panel><p role="status">正在读取月度账本与报告结果…</p></Panel> : result.error ? <Panel><p role="alert">账本读取失败：{result.error}</p><Button onClick={() => setRefresh(value => value + 1)}>重试</Button></Panel> : items.length === 0 ? (
        <Panel><EmptyState icon={FileSpreadsheet} title="还没有月度账本" description="导入第一个月度销售台账后，系统会保存来源批次并进入成本核对。" action={<Button variant="primary" icon={Plus} onClick={startImport}>导入月度台账</Button>} /></Panel>
      ) : filteredItems.length === 0 ? (
        <Panel><EmptyState icon={FileSpreadsheet} title="没有匹配的月度账本" description="可按月份，例如“2026-08”，或账本状态搜索。" /></Panel>
      ) : (
        <div className="ledger-card-grid">
          {filteredItems.map((ledger) => {
            const progress = ledgerProgress(ledger);
            const current = ledger.currentResult ?? currentLedgerResult(ledger);
            return (
              <Panel className="ledger-card" key={ledger.id} aria-current={scope.context?.selected?.id === ledger.id ? 'true' : undefined}>
                <div className="ledger-card-head">
                  <div><h2>{formatLedgerPeriod(ledger.period)}</h2><Badge tone={ledgerStateTones[ledger.status] ?? "neutral"}>{ledgerStateLabels[ledger.status] ?? ledger.status}</Badge></div>
                  <span className="ledger-card-head-actions"><button aria-label={`删除 ${formatLedgerPeriod(ledger.period)} 账本`} title="删除账本" onClick={() => setDeleteTarget(ledger)}><Trash2 size={18} /></button></span>
                </div>
                <div className="ledger-metrics">
                  <span>销售金额 <strong className="mono">{money(ledger.summary?.revenueExact ?? ledger.summary?.revenue ?? 0)}</strong></span>
                  <span>总销量 <strong className="mono">{groupedAmount(ledger.summary?.quantityExact ?? ledger.summary?.quantity ?? 0)}</strong></span>
                  <span className="ledger-month-profit">月度利润 <strong data-result={current.profit == null ? undefined : current.profit < 0 ? 'loss' : 'profit'}>{current.profit != null ? money(displayMoneyToCents(current.profitExact ?? current.profit)) : "待核算"}</strong></span>
                  <small>{current.label}{current.state === 'deduction_pending' ? ' · 当前金额为未扣款基础' : ''}</small>
                  <ProgressBar value={progress} tone={progress === 100 ? "success" : "warning"} label={`成本确认进度 ${progress}%`} />
                </div>
                <div className="ledger-card-footer"><Button icon={BarChart3} onClick={() => openProfit(ledger.id)}>继续核算</Button><Button variant="ghost" onClick={() => setSourceLedger(ledger)}>台账来源</Button></div>
              </Panel>
            );
          })}
        </div>
      )}

      <Modal size="small" open={Boolean(deleteTarget)} title="删除月度账本？" description="将删除该月份的台账原件、销售明细、ERP 回传、成本批次、人工成本、利润结果和报告历史。删除后只能从备份恢复。" onClose={() => { if (!deleting) setDeleteTarget(null); }} footer={<><Button disabled={deleting} onClick={() => setDeleteTarget(null)}>取消</Button><Button variant="danger" loading={deleting} disabled={deleting} onClick={deleteLedger}>确认删除{deleteTarget ? formatLedgerPeriod(deleteTarget.period) : ""}</Button></>}><p className="modal-note">备份不是必需步骤。<button className="inline-link" disabled={deleting} onClick={() => { setDeleteTarget(null); navigate("/data-security"); }}>先去备份中心</button></p></Modal>
      <Modal open={Boolean(sourceLedger)} title={sourceLedger ? `台账来源 · ${formatLedgerPeriod(sourceLedger.period)}` : '台账来源'} onClose={() => { if (!confirmingSource) setSourceLedger(null); }}>
        {!sourceState ? <p role="status">正在读取本月台账来源…</p> : sourceState.error ? <div role="alert"><p>台账来源读取失败：{sourceState.error}</p><Button onClick={() => setSourceAttempt(value => value + 1)}>重试读取来源</Button></div> : sourceState.items.length ? sourceState.items.map(source =>
          <LedgerSourceEntry key={source.id} source={source} busy={confirmingSource}
            onDownload={() => originalFile(source.id)} onAttach={file => originalFile(source.id, file)} onConfirm={() => confirmSource(source.id)} />
        ) : <p>本月没有已记录的台账导入批次。</p>}
      </Modal>
    </AppShell>
  );
}
