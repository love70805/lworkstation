import { useMemo, useState } from 'react';
import { BarChart3, FileSpreadsheet, LayoutGrid, Table2, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Panel, ProgressBar, SearchInput } from '../components/UI';
import TableScrollArea from '../components/TableScrollArea';
import { formatLedgerPeriod } from '../data/database';
import { currentLedgerResult } from '../domain/ledgerWorkflow';
import { groupedAmount, groupedCurrency as money, displayMoneyToCents } from '../domain/profitAmounts';
import { filterMonthlyLedgers } from '../lib/ledgerFilter';

const ledgerStateTones = {
  draft: "neutral",
  cost_pending: "warning",
  approval_pending: "warning",
  ready: "success",
  finalized: "success",
  locked: "neutral",
};

const layoutKey = 'lworkstation:ledger-layout';
function initialLayout() {
  try { return localStorage.getItem(layoutKey) === 'table' ? 'table' : 'cards'; }
  catch { return 'cards'; }
}

function CostProgress({ ledger, compact }) {
  if (['empty','summary_only'].includes(ledger.currentResult?.state)) {
    return compact ? <span className="ledger-coverage">—</span> : null;
  }
  const costs = ledger.costSummary;
  const expected = costs?.expectedCount ?? ledger.summary?.skuLineCount ?? 0;
  const matched = costs?.formalMatchedCount ?? costs?.matchedCount ?? 0;
  // A nearly complete ledger still needs attention, e.g. 499 of 500.
  const complete = expected > 0 && matched >= expected && !(costs?.missingCount > 0);
  const progress = complete ? 100 : expected > 0 ? Math.min(99, Math.round(100 * matched / expected)) : 0;
  const count = expected > 0 ? groupedAmount(matched) + ' / ' + groupedAmount(expected) : '';
  if (compact) return <span className="ledger-coverage">{count || '—'}</span>;
  return <ProgressBar value={progress} tone={complete ? 'success' : 'warning'}
    label={['成本确认进度', count, progress + '%'].filter(Boolean).join(' · ')} />;
}

function LedgerEntry({ ledger, labels, table, selectedId, loading, onOpen, onSources, onDelete, onImport }) {
  const current = ledger.currentResult ?? currentLedgerResult(ledger);
  const period = formatLedgerPeriod(ledger.period);
  const selected = ledger.id === selectedId ? 'true' : undefined;
  const status = <Badge tone={ledgerStateTones[ledger.status] ?? 'neutral'}>{labels[ledger.status] ?? ledger.status}</Badge>;
  const revenue = money(ledger.summary?.revenueExact ?? ledger.summary?.revenue ?? 0);
  const quantity = groupedAmount(ledger.summary?.quantityExact ?? ledger.summary?.quantity ?? 0);
  const profit = <strong data-result={loading || current.profit == null ? undefined : current.profit < 0 ? 'loss' : 'profit'}>
    {loading ? '核算中…' : current.profit != null ? money(displayMoneyToCents(current.profitExact ?? current.profit)) : '待核算'}
  </strong>;
  const basis = loading ? '正在读取利润摘要' : current.label + (current.state === 'deduction_pending' ? ' · 当前金额为未扣款基础' : '');
  const actions = !loading && current.state === 'summary_only'
    ? <Button icon={table ? undefined : FileSpreadsheet} variant={table ? 'ghost' : 'secondary'} onClick={() => onSources(ledger)}>台账来源</Button>
    : <>
    {!loading && current.state === 'empty'
      ? <Button icon={table ? undefined : FileSpreadsheet} variant={table ? 'ghost' : 'secondary'} onClick={() => onImport(ledger.id)}>导入台账</Button>
      : <Button icon={table ? undefined : BarChart3} variant={table ? 'ghost' : 'secondary'} onClick={() => onOpen(ledger.id)}>继续核算</Button>}
    <Button variant="ghost" onClick={() => onSources(ledger)}>台账来源</Button>
  </>;
  const remove = <span className="ledger-card-head-actions"><button type="button" aria-label={'删除 ' + period + ' 账本'}
    title="删除账本" onClick={() => onDelete(ledger)}><Trash2 size={16} /></button></span>;
  if (table) return <tr aria-current={selected}>
    <th scope="row">{period}</th>
    <td>{status}</td>
    <td className="numeric"><CostProgress ledger={ledger} compact /></td>
    <td className="numeric">{quantity}</td>
    <td className="numeric">{revenue}</td>
    <td className="numeric ledger-month-profit">{profit}</td>
    <td>{basis}</td>
    <td><div className="ledger-row-actions">{actions}{remove}</div></td>
  </tr>;
  return <Panel className="ledger-card" aria-current={selected}>
    <div className="ledger-card-head"><div><h2>{period}</h2>{status}</div>{remove}</div>
    <div className="ledger-metrics">
      <span>销售金额 <strong>{revenue}</strong></span>
      <span>总销量 <strong>{quantity}</strong></span>
      <span className="ledger-month-profit">月度利润 {profit}</span>
      <small>{basis}</small>
      <CostProgress ledger={ledger} />
    </div>
    <div className="ledger-card-footer">{actions}</div>
  </Panel>;
}

export default function LedgerCollection({ items, labels, loading, initialPending=false, ...actions }) {
  const [query, setQuery] = useState('');
  const [layout, setLayout] = useState(initialLayout);
  const [onlyPending, setOnlyPending] = useState(initialPending);
  function choose(next) {
    setLayout(next);
    try { localStorage.setItem(layoutKey, next); } catch { /* Use the current view for this visit. */ }
  }
  const table = layout === 'table';
  // The shared list stays newest first for scope selection and pending tasks.
  const matched = useMemo(() => filterMonthlyLedgers(items, query, labels)
    .toSorted((a, b) => a.period.localeCompare(b.period)), [items, query, labels]);
  const pending = matched.filter(ledger => ledger.currentResult?.needsAttention);
  const shown = onlyPending ? pending : matched;
  const entries = shown.map(ledger => <LedgerEntry key={ledger.id} {...actions} ledger={ledger} labels={labels} table={table} loading={loading} />);
  return <>
    <div className="ledger-filter-bar">
      <SearchInput value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索月份或账本状态..." />
      <label className="ledger-pending-filter">
        <input type="checkbox" checked={onlyPending} disabled={loading && !onlyPending} onChange={event => setOnlyPending(event.target.checked)} />
        只看待处理{loading ? '' : ' (' + pending.length + ')'}
      </label>
      {query && <Button variant="ghost" onClick={() => setQuery('')}>清空搜索</Button>}
      <span className="ledger-filter-count" role="status">{loading && onlyPending ? '正在核对…' : '显示 ' + shown.length + ' / ' + items.length + ' 个账本'}</span>
      <div className="segmented-control ledger-view" role="group" aria-label="账本视图">
        <button type="button" aria-pressed={!table} onClick={() => choose('cards')}><LayoutGrid size={15} />卡片</button>
        <button type="button" aria-pressed={table} onClick={() => choose('table')}><Table2 size={15} />对比表</button>
      </div>
    </div>
    {loading && onlyPending ? <Panel><p role="status">正在检查各月成本与扣款…</p></Panel>
      : !shown.length ? <Panel><EmptyState icon={FileSpreadsheet} title={onlyPending && matched.length ? '当前范围没有待处理账本' : '没有匹配的月度账本'}
        description="可按月份或账本状态搜索。" action={<Button onClick={() => { setQuery(''); setOnlyPending(false); }}>显示全部账本</Button>} /></Panel>
      : !table ? <div className="ledger-card-grid">{entries}</div>
      : <Panel className="ledger-comparison">
        <TableScrollArea label="月度账本对比" stickyHeader>
          <table className="data-table ledger-comparison-table" aria-label="月度账本对比">
            <thead><tr><th scope="col">月份</th><th scope="col">状态</th><th scope="col" className="numeric">已确认 / 应确认</th>
              <th scope="col" className="numeric">总销量</th><th scope="col" className="numeric">销售金额</th>
              <th scope="col" className="numeric">月度利润</th><th scope="col">利润口径</th><th scope="col">操作</th></tr></thead>
            <tbody>{entries}</tbody>
          </table>
        </TableScrollArea>
      </Panel>}
  </>;
}
