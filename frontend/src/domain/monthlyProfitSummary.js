import { CostFraction } from './profitAmounts';
import { Exact } from './profitReports';
import { currentLedgerResult, deductionCoverage, hasSavedFinancialReport } from './ledgerWorkflow';
import { accountingMode } from './inventoryAccounting';

// A read-only, whole-ledger projection. Filtered product subtotals never enter it.
export function monthlyProfitSummary({ ledger, reportState, productProfitExact, productProfitFraction, missingCostCount }) {
  if (!reportState || reportState.ledgerId !== ledger.id || reportState.workspaceId !== ledger.workspaceId) return { status: 'loading' };
  if (reportState.error) return { status: 'error', error: reportState.error };
  const data = reportState.data;
  if (!data || data.ledger.id !== ledger.id || data.ledger.workspaceId !== ledger.workspaceId || data.ledger.period !== ledger.period) return { status: 'loading' };
  // Product calculations and supplemental sources refresh independently.
  // Wait until both refer to the same accounting context after a switch.
  if (accountingMode(data.ledger.accountingMode) !== accountingMode(ledger.accountingMode)) return { status: 'loading' };
  const frozen = ['finalized', 'locked'].includes(ledger.status);
  const belongs = row => row?.workspaceId === ledger.workspaceId && row.ledgerId === ledger.id && row.period === ledger.period;
  const base = frozen ? data.reports.find(report => belongs(report) && report.id === ledger.currentBaseReportId && report.kind === 'pre_deduction') : null;
  if (frozen && !base) return { status: 'error', error: '基础报告缺失，请检查备份。' };
  const dispatch = belongs(data.dispatch) && data.dispatch.status === 'adopted' ? data.dispatch : null;
  const deduction = belongs(data.deduction) && data.deduction.status === 'adopted' ? data.deduction : null;
  const dispatchRecorded = frozen ? base.dispatchState !== 'not_recorded' : Boolean(dispatch);
  const dispatchQuantityExact = !dispatchRecorded ? null : frozen ? base.totalsExact.dispatchQuantityExact : dispatch.adoptedQuantityExact;
  const rateExact = frozen ? base.warehouseRateExact : String(ledger.warehouseRate ?? '0.7');
  const dispatchAmountExact = !dispatchRecorded ? null : frozen ? base.totalsExact.dispatchAmountExact : new Exact(dispatchQuantityExact).times(rateExact).toFixed();
  const deductionExact = deduction?.signedAmountExact ?? null;
  const { missingStores } = deductionCoverage(data.stores, deduction);
  const products = frozen ? base.totalsExact.productProfitExact : productProfitExact;
  const costsPending = !frozen && (missingCostCount !== 0 || products == null);
  const beforeDeductions = costsPending ? null : CostFraction.from((!frozen && productProfitFraction) || products).plus(dispatchAmountExact ?? '0');
  const profit = beforeDeductions?.minus(deductionExact ?? '0');
  return {
    status: 'ready', dispatchRecorded, dispatchQuantityExact, dispatchAmountExact, rateExact, deductionExact, missingStores, costsPending, profitExact:profit?.decimal() ?? null, profitFraction:profit?.pair(),
    preDeductionExact: beforeDeductions?.decimal() ?? null,
    label: deductionExact === null ? '未扣款利润' : missingStores.length ? '暂计利润' : '本月利润',
    frozen, formalSaved: currentLedgerResult(ledger, data.reports, deduction).state === 'financial', deductionSaved: hasSavedFinancialReport(ledger, data.reports),
  };
}

// The report covers the whole month even when a single shop is visible.
// Bind its amount to the live, unfiltered calculation and the adopted batches.
export function monthlyExportPreview(data, calculation, kind) {
  if (!calculation || calculation.missingCount !== 0 || !calculation.profitFraction) return null;
  const { ledger, stores, dispatch, deduction } = data;
  if (!stores?.length || ledger.id !== calculation.ledgerId || ledger.workspaceId !== calculation.workspaceId ||
    ledger.period !== calculation.period || accountingMode(ledger.accountingMode) !== accountingMode(calculation.mode) ||
    !new Exact(ledger.warehouseRate ?? '0.7').eq(calculation.warehouseRate ?? '0.7')) return null;
  const summary = monthlyProfitSummary({
    ledger, reportState: { workspaceId: ledger.workspaceId, ledgerId: ledger.id, data },
    productProfitExact: calculation.productProfitExact, productProfitFraction: calculation.profitFraction, missingCostCount: 0,
  });
  const amount = kind === 'financial' ? summary.profitExact : summary.preDeductionExact;
  if (amount == null || (kind === 'financial' && (summary.deductionExact == null || summary.missingStores.length))) return null;
  return { amount, kind, workspaceId: ledger.workspaceId, period: ledger.period, mode: accountingMode(ledger.accountingMode),
    stores: [...stores].sort(), dispatchId: dispatch?.id ?? null, deductionId: deduction?.id ?? null,
    excludedDeduction: kind === 'pre_deduction' ? summary.deductionExact : null };
}
