import SummaryMetric from '../components/SummaryMetric';
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import {
  ArrowUpRight,
  BarChart3,
  CalendarDays,
  Check,
  ChevronRight,
  CircleDollarSign,
  FileUp,
  History,
  Hourglass,
  Inbox,
  PackageCheck,
  RefreshCw,
  ShoppingCart,
  TriangleAlert,
  Warehouse,
} from "lucide-react";
import { productProfitHref } from "../lib/trendNavigation";
import AppShell from "../components/AppShell";
import { Button, Panel, PageHeader } from "../components/UI";
import { db, getActiveMemberContext, getWorkspaceOperationalSummary } from "../data/database";
import { describeAuditEvent } from "../domain/auditEvents";
import { buildWorkspaceTaskItems } from "../lib/workspaceTasks";
import MonthlyCostDetails from '../components/MonthlyCostDetails';
import WorkspaceCostObservation from '../components/WorkspaceCostObservation';
import { useWorkspaceLedgerScope } from '../lib/useWorkspaceLedgerScope';
import SalesAnalytics from './SalesAnalytics';
import { withCurrentLedgerResults } from "../data/repositories/ledgerOverviewRepository";
import { currentLedgerResult, ledgerNextStep } from "../domain/ledgerWorkflow";
import { profitWorkspaceHref } from "../lib/workspaceNavigation";

import { groupedAmount, groupedCurrency as money, displayMoneyToCents } from '../domain/profitAmounts';

const ledgerStatusLabels = {
  draft: "草稿",
  cost_pending: "待核对成本",
  approval_pending: "待确认成本",
  ready: "待确认利润",
  finalized: "可继续调整",
  locked: "可继续调整",
};

const activityToneLabels = {
  success: "已完成",
  warning: "需要检查",
  danger: "已删除",
  info: "信息",
};

const taskIcons = { "blocked-capture": TriangleAlert, capture: Hourglass, cost: Warehouse, profit: CircleDollarSign, ledger: CalendarDays };

function WorkspaceTask({ item, navigate }) {
  const TaskIcon = taskIcons[item.kind];
  return <div className="task-item"><span className={`task-icon ${item.tone}`}><TaskIcon size={17} /></span><span><strong>{item.title}</strong><small>{item.detail}</small></span><button aria-label={`${item.title}：${item.action}`} onClick={() => navigate(item.path)}>{item.action}<ChevronRight size={15} /></button></div>;
}

function formatRelativeTime(value) {
  if (!value) return "--";
  const deltaMinutes = Math.round((new Date(value).getTime() - Date.now()) / 60000);
  const formatter = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
  if (Math.abs(deltaMinutes) < 60) return formatter.format(deltaMinutes, "minute");
  const deltaHours = Math.round(deltaMinutes / 60);
  if (Math.abs(deltaHours) < 24) return formatter.format(deltaHours, "hour");
  return formatter.format(Math.round(deltaHours / 24), "day");
}

function CompletedMonthFlow({ period, action, children, steps, onOpen }) {
  const [expanded, setExpanded] = useState(false);
  return <section className="workspace-flow is-complete" aria-label={period + ' 核算流程'}>
    <div className="workspace-flow-heading">
      <button type="button" className="workspace-flow-toggle" aria-expanded={expanded} aria-controls="completed-flow-steps" onClick={() => setExpanded(!expanded)}>
        <ChevronRight size={16} aria-hidden="true" />核算流程
      </button>
      {!expanded && <div className="flow-shortcuts">
        {steps.slice(0, -1).map(step => <button type="button" key={step.title} onClick={() => onOpen(step.path)}>
          <Check size={14} aria-hidden="true" />{step.title}
        </button>)}
      </div>}
      {action}
    </div>
    <div id="completed-flow-steps" hidden={!expanded}>{children}</div>
  </section>;
}

export default function WorkspacePortal({ onInitialTrend }) {
  const navigate = useNavigate();
  const location = useLocation();
  const historyEntry = location.state?.trendEntry ?? location.key;
  const ledgerScope = useWorkspaceLedgerScope(undefined, { home: true });
  const trendCheckpoint = useRef(null);
  const workflowLedger = ledgerScope.ready && !ledgerScope.context?.error ? ledgerScope.context?.selected : null;
  const [refresh, setRefresh] = useState(0);
  const deferSecondary = Boolean(onInitialTrend && !refresh);
  useEffect(() => {
    if (ledgerScope.ready && !workflowLedger) onInitialTrend?.();
  }, [ledgerScope.ready, workflowLedger, onInitialTrend]);
  const [healthChecked, setHealthChecked] = useState(false);
  const portalData = useLiveQuery(async () => {
    try {
    const { workspaceId } = await getActiveMemberContext();
    const [summary, auditEvents] = await Promise.all([
      getWorkspaceOperationalSummary({includeRecordCount:false}),
      db.auditEvents.orderBy("createdAt").reverse().filter(event => event.workspaceId === workspaceId).limit(8).toArray(),
    ]);
    if ((await getActiveMemberContext()).workspaceId !== workspaceId) throw new Error('工作区已切换，请重新读取。');
    return {
      refresh,
      workspaceId, summary,
      auditEvents,
    };
    } catch (error) { return { refresh, error: error.message }; }
  }, [refresh], null);
  const overviewLedger = deferSecondary ? null : workflowLedger;
  const monthData = useLiveQuery(async () => {
    if (!overviewLedger) return null;
    try {
      const [ledger] = await withCurrentLedgerResults([overviewLedger]);
      if (ledger?.id !== overviewLedger.id || ledger.workspaceId !== overviewLedger.workspaceId ||
          (await getActiveMemberContext()).workspaceId !== overviewLedger.workspaceId) {
        throw new Error('账本已变更，请重新选择月份。');
      }
      return { source: overviewLedger, refresh, ledger };
    } catch (error) { return { source: overviewLedger, refresh, error: error.message }; }
  }, [overviewLedger, refresh], null);
  const checkingHealth = Boolean(refresh && portalData?.refresh !== refresh);
  useEffect(() => {
    if (refresh && portalData?.refresh === refresh) setHealthChecked(!portalData.error);
  }, [portalData, refresh]);

  const summary = portalData?.summary;
  // A live query can still hold the previous result during a month switch.
  const currentMonth = workflowLedger && monthData?.source === workflowLedger && monthData.refresh === refresh ? monthData : null;
  const sales = currentMonth?.ledger?.summary ?? workflowLedger?.summary;
  const profit = currentMonth?.ledger && (currentMonth.ledger.currentResult ?? currentLedgerResult(currentMonth.ledger));
  const monthLabel = workflowLedger?.period ?? '月度';
  const noMonthLabel = !ledgerScope.ready ? '正在读取账本…' : ledgerScope.context?.error ? '请选择有效账本' : '尚无账本';
  const recentActivities = (portalData?.auditEvents ?? []).map((event) => ({
    ...describeAuditEvent(event),
    id: event.id,
    time: formatRelativeTime(event.createdAt),
  }));

  // The stored summary of an older ledger can be incomplete or stale. Once
  // the overview responds, use only the same month's verified cost coverage.
  const coverage = (monthData ? currentMonth?.ledger : workflowLedger)?.costSummary;
  const costsReady = coverage?.missingCount === 0 && coverage.expectedCount !== 0 && (!monthData || profit?.state === 'current');
  const emptyMonth = profit?.state === 'empty';
  const summaryOnly = profit?.state === 'summary_only';
  const nextStep = summaryOnly ? { key:'source', text:'本月仅有摘要，请在月度账本核对台账来源。' }
    : emptyMonth ? { key:'import', text:'本月暂无销售明细，请先导入台账。' } : ledgerNextStep(workflowLedger, {
    loading: !ledgerScope.ready,
    missingCount: costsReady || coverage?.missingCount > 0 ? coverage.missingCount : null,
  });
  const resultsReady = nextStep.key === 'report';
  const homeQuery = workflowLedger ? new URLSearchParams({ ledger: workflowLedger.id }).toString() : '';
  const workflowQuery = workflowLedger ? new URLSearchParams({ ledger: workflowLedger.id, store: 'all', missing: '0' }).toString() : '';
  const trendOrigin = { entry:historyEntry, href:'/workspace?' + homeQuery, workspaceId:workflowLedger?.workspaceId };
  const workflowStep = !workflowLedger || emptyMonth || summaryOnly ? 0 : resultsReady ? 3 : 1;
  const workflowSteps = [
    summaryOnly ? { title:"核对台账来源", detail:"缺少销售明细", path:`/ledger?${workflowQuery}` }
      : { title: "导入销售台账", detail: workflowLedger ? "沿用当前账本月份" : "先建立月度账本", path: `/import-preview?${workflowQuery}` },
    { title: "核对成本", detail: "ERP 默认，人工更正优先", path: workflowLedger ? profitWorkspaceHref(workflowQuery, 'cost') : "/import-preview" },
    { title: "查看本月利润", detail: "核对明细，按需导出", path: workflowLedger ? profitWorkspaceHref(workflowQuery, 'detail') : "/import-preview" },
  ];
  const taskItems = useMemo(() => buildWorkspaceTaskItems(summary), [summary]);
  const workflowAction = workflowSteps[Math.min(workflowStep, workflowSteps.length - 1)];
  const workflowDisabled = !ledgerScope.ready || Boolean(ledgerScope.context?.error);
  const openStep = path => navigate(path, { state: { importReturnTo: '/workspace?' + homeQuery } });
  const action = <Button variant={resultsReady ? 'secondary' : 'primary'} disabled={workflowDisabled} onClick={() => openStep(workflowAction.path)}>
    {resultsReady ? workflowAction.title : '下一步：' + workflowAction.title}
  </Button>;
  const steps = <div className="workspace-flow-steps">{workflowSteps.map((step, index) => (
    <button disabled={workflowDisabled} className={'workspace-flow-step ' + (index === workflowStep ? 'active' : index < workflowStep ? 'done' : '')}
      key={step.title} onClick={() => openStep(step.path)} aria-current={index === workflowStep ? 'step' : undefined}>
      <span className="workspace-flow-index">{index < workflowStep ? <Check size={14} /> : index + 1}</span>
      <span><strong>{step.title}</strong><small>{step.detail}</small></span>
      {index < workflowSteps.length - 1 && <ChevronRight className="workspace-flow-arrow" size={16} />}
    </button>
  ))}</div>;

  const runHealthCheck = () => {
    setHealthChecked(false);
    setRefresh(value => value + 1);
    ledgerScope.retry();
  };

  return (
    <AppShell pageClass="workspace-page" overviewPeriod={workflowLedger?.period}>
      <PageHeader
        title="经营概览"
        context={workflowLedger ? '全部店铺' : noMonthLabel}
        actions={<>
          {workflowLedger && ledgerScope.context.ledgers?.length > 0 && <label className="workspace-month-picker">
            <span>总览月份</span>
            <select className="select-input" aria-label="总览月份" value={workflowLedger.id}
              onChange={event => navigate('/workspace?' + new URLSearchParams({ledger:event.target.value}))}>
              {ledgerScope.context.ledgers.map(ledger => <option key={ledger.id} value={ledger.id}>{ledger.period}</option>)}
            </select>
          </label>}
          <Button icon={healthChecked ? Check : RefreshCw} loading={checkingHealth} disabled={checkingHealth} onClick={runHealthCheck}>{healthChecked ? "总览已刷新" : "刷新总览"}</Button>
          {workflowLedger && <Button icon={FileUp} variant="primary" title="按文件日期识别月份" onClick={() => openStep('/import-preview')}>导入台账</Button>}
        </>}
      />

      {!portalData || checkingHealth ? <div className="workspace-load-state" role="status" aria-live="polite"><RefreshCw className="spin" size={16} />正在读取工作区总览...</div> : null}
      {portalData?.error ? <div className="workspace-load-state" role="alert">总览读取失败：{portalData.error}<Button onClick={runHealthCheck}>重试</Button></div> : null}
      {currentMonth?.error ? <div className="workspace-load-state" role="alert">利润摘要读取失败：{currentMonth.error}<Button onClick={runHealthCheck}>重试利润摘要</Button></div> : null}

      {summary ? <div className="summary-metrics dashboard-metric-grid">
        <SummaryMetric className="dashboard-metric-card" icon={PackageCheck} tone="primary" label="已登记商品" value={summary.productCount ?? 0}
          actionLabel="打开商品资料" onOpen={() => navigate('/products')}
          detail={`${summary.platformSkuCount ?? 0} 个平台 SKU（含草稿）`} />
        <SummaryMetric className="dashboard-metric-card" icon={Hourglass} label="待核算账本" value={summary.pendingLedgerTasks?.length ?? 0}
          actionLabel="查看月度账本" onOpen={() => navigate(workflowLedger ? '/ledger?' + workflowQuery : '/ledger')}
          tone="warning" detail={summary.pendingLedgerTasks?.length ? '查看各月成本进度' : '暂无待核算账本'} />
        <SummaryMetric className="dashboard-metric-card" icon={ShoppingCart} tone="info" label={monthLabel + ' 销售额'}
          actionLabel="查看该月账本" onOpen={workflowLedger ? () => navigate('/ledger?' + workflowQuery) : undefined}
          value={sales?.revenue != null ? money(sales.revenueExact ?? sales.revenue) : '--'}
          detail={workflowLedger ? sales?.quantity != null ? `全部店铺 · ${groupedAmount(sales.quantityExact ?? sales.quantity)} 件` : '暂无销量' : noMonthLabel} />
        <SummaryMetric className="dashboard-metric-card" icon={CircleDollarSign} tone="success" label={monthLabel + ' 利润'}
          actionLabel={summaryOnly ? '核对本月台账来源' : emptyMonth ? '导入本月台账' : '核对本月全部店铺的利润'}
          onOpen={workflowLedger ? () => openStep(workflowSteps[emptyMonth || summaryOnly ? 0 : 2].path) : undefined}
          value={profit?.profit != null ? money(displayMoneyToCents(profit.profitExact ?? profit.profit)) : '--'}
          detail={workflowLedger ? `全部店铺 · ${profit?.label ?? (currentMonth?.error ? '读取失败' : '正在核算…')}` : noMonthLabel} />
      </div> : null}

      {ledgerScope.context?.error ? <div className="workspace-load-state" role="alert">{ledgerScope.context.error}<Button onClick={() => navigate('/ledger')}>前往月度账本</Button><Button onClick={ledgerScope.retry}>重试</Button></div> : null}
      <div className="workspace-process">
      {resultsReady && !workflowDisabled ? <CompletedMonthFlow key={workflowLedger.id} period={workflowLedger.period} steps={workflowSteps} onOpen={openStep} action={action}>{steps}</CompletedMonthFlow>
        : <section className="workspace-flow" aria-labelledby="workspace-flow-title">
        <div className="workspace-flow-heading">
          <div><h2 id="workspace-flow-title">{workflowLedger ? `${workflowLedger.period} 核算流程` : "开始月度核算"}</h2><p>{ledgerScope.context?.error ? '请先重新选择有效账本。' : nextStep.text}</p></div>
          {action}
        </div>
        {steps}
      </section>}
      </div>
      <div className="workspace-layout dashboard-layout">
        <div className="workspace-primary">
          <section className="workspace-daily-trend" aria-label="销售与利润趋势">
            {ledgerScope.ready && ledgerScope.context?.selected ? <SalesAnalytics key={`${ledgerScope.context.workspaceId}:${ledgerScope.context.selected.id}:${ledgerScope.context.store}`} workspaceId={ledgerScope.context.workspaceId} ledgerId={ledgerScope.context.selected.id} store={ledgerScope.context.store} stores={ledgerScope.context.stores}
              ledgers={ledgerScope.context.ledgers} onInitialTrend={onInitialTrend} historyEntry={historyEntry} checkpointRef={trendCheckpoint} onOpenProfit={scope => navigate(productProfitHref(scope),{state:{trendOrigin}})}
              onOpenProduct={(id, scope) => {
                const params = new URLSearchParams({ product:id, ledger:scope.ledgerId, mode:scope.mode });
                for (const name of scope.stores) params.append('store',name);
                navigate('/products/edit?' + params,{state:{trendOrigin}});
              }} /> : <Panel>
              <div className="panel-header"><div className="panel-title"><BarChart3 size={19} /><h2>销售与利润趋势</h2></div></div>
              <div className="dashboard-chart-empty">
                <div>
                  <strong>{ledgerScope.ready ? "还没有可展示的销售趋势" : "正在读取账本范围…"}</strong>
                  <small>{ledgerScope.ready ? "导入台账即可查看销售额和销量，核齐成本后可查看商品利润。" : "正在读取当前工作区账本。"}</small>
                </div>
                {ledgerScope.ready ? <Button variant="primary" onClick={() => navigate("/import-preview", { state: { importReturnTo: "/workspace" } })}>导入月度台账</Button> : null}
              </div>
            </Panel>}
          </section>

          <MonthlyCostDetails refresh={refresh} navigate={navigate} scope={ledgerScope.ready ? ledgerScope.context : null} />

          <details className="activity-panel dashboard-widget workspace-disclosure">
            <summary><span><History size={17} />最近活动</span><span className="widget-count">{recentActivities.length} 条</span></summary>
            <div className="activity-head"><span>状态</span><span>任务详情</span><span>时间</span></div>
            <div className="activity-list">
              {recentActivities.map((item) => (
                <div className="activity-row" key={item.id}>
                  <span className={`activity-dot dot-${item.tone}`} title={activityToneLabels[item.tone]} />
                  <span className={item.tone === "danger" ? "danger-text" : ""}>{item.title} <em>— {item.detail}</em></span>
                  <time className="mono">{item.time}</time>
                </div>
              ))}
              {portalData && recentActivities.length === 0 ? <div className="activity-empty">还没有审计活动，导入销售台账或创建商品后会显示在这里。</div> : null}
            </div>
          </details>
        </div>

        <aside className="workspace-secondary">
          {summary && !taskItems.length ? <Panel className="dashboard-widget tasks-panel tasks-clear">
            <div className="panel-title"><Inbox size={19} /><h2>当前待办</h2></div>
            <span><Check size={15} />暂无待办</span>
          </Panel> : <Panel className="dashboard-widget tasks-panel">
            <div className="panel-header"><div className="panel-title"><Inbox size={19} /><h2>当前待办</h2></div><span className="widget-count">{taskItems.length} 项</span></div>
            {!summary ? <div className="task-empty" role="status">{portalData?.error ? '待办读取失败，请重试总览。' : '正在读取工作区待办…'}</div> : <>
              <div className="task-list">{taskItems.slice(0, 3).map(item => <WorkspaceTask key={item.path} item={item} navigate={navigate} />)}</div>
              {taskItems.length > 3 ? <details className="task-more"><summary>查看其余 {taskItems.length - 3} 项待办</summary><div className="task-list">{taskItems.slice(3).map(item => <WorkspaceTask key={item.path} item={item} navigate={navigate} />)}</div></details> : null}
            </>}
          </Panel>}

          <WorkspaceCostObservation workspaceId={deferSecondary ? undefined : ledgerScope.context?.workspaceId} refresh={refresh} navigate={href => {
            trendCheckpoint.current?.();
            navigate(href,{state:{trendOrigin:{...trendOrigin,area:'observation'}}});
          }} />

          <Panel className="quick-panel dashboard-widget">
            <div className="panel-header">
              <div className="panel-title"><BarChart3 size={19} /><h2>快捷操作</h2></div>
            </div>
            <div className="quick-actions">
              <button onClick={() => navigate("/products?view=reference")}><BarChart3 size={21} /><span><strong>查看选品参考</strong><small>{summary?.platformSkuCount ?? 0} 个平台 SKU 可分析</small></span><ArrowUpRight size={17} /></button>
              <button onClick={() => navigate(workflowLedger ? `/ledger?${workflowQuery}` : '/ledger')}><CalendarDays size={21} /><span><strong>管理月度账本</strong><small>{summary?.openLedgerCount ?? 0} 个月份 · {summary?.readyLedgerCount ?? 0} 个成本已齐</small></span><ArrowUpRight size={17} /></button>
            </div>
          </Panel>
        </aside>
      </div>
    </AppShell>
  );
}
