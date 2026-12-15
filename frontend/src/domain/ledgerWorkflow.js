const frozen = ledger => ['finalized', 'locked'].includes(ledger?.status);
const latest = reports => [...reports].sort((a, b) => (b.revision || 0) - (a.revision || 0) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];

export function hasSavedFinancialReport(ledger, reports = []) {
  return Boolean(ledger?.operationWorkflow !== 2 && frozen(ledger) && ledger.currentBaseReportId && reports.some(report => report.kind === 'financial' && report.workspaceId === ledger.workspaceId && report.ledgerId === ledger.id && report.period === ledger.period && report.baseReportId === ledger.currentBaseReportId));
}

// Projection only. Never replace the frozen base or rewrite a historical file.
export function currentLedgerResult(ledger, reports = [], deduction = null) {
  if (!ledger) return { state: 'empty', label: '尚无账本', profit: null, report: null };
  if (ledger.operationWorkflow === 2) return ledger.liveResult ?? { state: 'pending', label: '待核算', profit: null, report: null };
  if (!frozen(ledger)) return { state: ledger.reportWorkflowVersion ? 'reopened' : 'pending', label: ledger.reportWorkflowVersion ? '基础已重开，待重算' : '待核算', profit: null, report: null };
  if (!ledger.currentBaseReportId) {
    return { state: 'legacy', label: '历史定稿', profit: ledger.profitSummary?.profit ?? null, report: null };
  }
  const scoped = reports.filter(report => report.workspaceId === ledger.workspaceId && report.ledgerId === ledger.id && report.period === ledger.period);
  const base = scoped.find(report => report.id === ledger.currentBaseReportId && report.kind === 'pre_deduction');
  if (!base) return { state: 'unavailable', label: '基础报告缺失，请检查备份', profit: null, report: null };
  const currentDeduction = deduction?.workspaceId === ledger.workspaceId && deduction.ledgerId === ledger.id && deduction.status === 'adopted' ? deduction : null;
  const financial = currentDeduction && latest(scoped.filter(report => report.kind === 'financial' && report.baseReportId === base.id && report.adoptedBatchIds?.includes(currentDeduction.id)));
  if (financial) return { state: 'financial', label: '正式利润表', profit: Number(financial.displayTotals?.profit ?? financial.totalsExact?.profitExact), report: financial };
  return {
    state: currentDeduction ? 'deduction_pending' : 'base',
    label: currentDeduction ? '扣款已更新，待生成' : '未扣款',
    profit: Number(base.displayTotals?.profit ?? base.totalsExact?.preDeductionExact),
    report: base,
  };
}

export function ledgerNextStep(ledger, { missingCount = ledger?.costSummary?.missingCount, loading = false } = {}) {
  if (loading) return { key: 'loading', text: '正在读取整月核算状态…', action: null };
  if (!ledger) return { key: 'import', text: '导入同月店铺台账，建立月度账本。', action: '导入台账' };
  if (missingCount == null) return { key: 'cost', text: '打开成本核对，检查本月成本准备情况。', action: '核对成本' };
  if (missingCount > 0) return { key: 'cost', text: `整月还有 ${missingCount} 条 SKU 待补成本；可先查看已取得成本的利润。`, action: '补齐成本' };
  return { key: 'report', text: '整月成本已齐，可查看本月利润和明细。', action: '查看本月利润' };
}

// Only stores in the sales ledger (including procurement) owe deductions.
// A confirmed zero covers its store. A dispatch-only store is never added here.
export function deductionCoverage(stores = [], deduction) {
  const covered = new Set(deduction?.coveredStores ?? []);
  const missingStores = [...new Set(stores)].filter(store => !covered.has(store));
  const status = !deduction ? 'missing' : missingStores.length ? 'partial' : 'complete';
  return { missingStores, status };
}

export function reportReadiness({ stores = [], deduction, missingCount }) {
  const { missingStores, status } = deductionCoverage(stores, deduction);
  // Readiness is based on current sources. A saved historical report does not
  // close the ledger, and an old status cannot make missing current costs ready.
  return { baseSaved: false, missingStores, deductionSaved: false, baseReady: missingCount === 0,
    financialReady: missingCount === 0 && status === 'complete' };
}
