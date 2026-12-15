import { Fragment, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ChevronDown, ChevronRight, PackageSearch, Search } from 'lucide-react';
import { readObservationEvidence, readWorkspaceCostObservation } from '../data/repositories/workspaceCostObservation';
import { describeLedgerCostIdentityIssue } from '../domain/ledgerCostIdentity';
import { salesSourceNames, salesSourceOf } from '../domain/procurementIdentity';
import { groupedAmount, groupedCurrency as money } from '../domain/profitAmounts';
import { productProfitHref } from '../lib/trendNavigation';
import { Button } from './UI';
import PreciseAmount from './PreciseAmount';
import '../styles/ledgerChecks.css';

const pageSize = 6;
const source = row => row.unitCostExact == null ? '待核' : row.costSource === 'erp' ? 'ERP 采购' : '人工更正';
const amount = (value, fraction, label) => value == null ? <span className="check-pending">待核</span>
  : <PreciseAmount value={value} fraction={fraction} label={label} />;
const rowId = r => JSON.stringify([r.store, salesSourceOf(r), r.platformSku, r.platformSkc, r.supplierNumber, r.attribute]);

function unitNote(snapshot, row) {
  if (row.unitCostExact !== '0') return Number(row.unitCostExact) < 0.01 ? '不足 1 分 · ' + source(row) : source(row);
  const cost = snapshot.costs?.get(String(row.costSourceRecordId));
  const raw = row.costSource === 'manual_override'
    ? snapshot.approvals?.get(String(row.costApprovalId))?.approvedAmount
    : cost?.unitCostFraction?.[0] ?? cost?.unitCostExact ?? cost?.unitCost;
  return raw == null ? source(row) : Number(raw) > 0 ? '原价不足 1 分' : '已确认零成本';
}

function SourceDetails({snapshot, row, navigate}) {
  const missing = row.unitCostExact == null;
  const result = useLiveQuery(async () => {
    if (missing) return null;
    try { return {row, evidence: await readObservationEvidence(snapshot, row)}; }
    catch (error) { return {row, error:error.message}; }
  }, [snapshot,row,missing]);
  const evidence = result?.row === row && result.evidence;
  const link = productProfitHref({ledgerId:snapshot.ledger.id,mode:snapshot.ledger.accountingMode,
    skc:row.platformSkc,sku:row.platformSku, stores:[row.store], saleSource:salesSourceOf(row)});
  return <div className="cost-source-detail">
    <div><strong>{missing ? '成本待核' : source(row)}</strong>
      {row.platformSkc && <span>SKC {row.platformSkc}</span>}
      <button type="button" onClick={() => navigate(link)}>查看利润明细<ChevronRight size={14} /></button>
    </div>
    {missing ? <p>{row.costIdentityIssue ? describeLedgerCostIdentityIssue(row.costIdentityIssue) : '尚未取得可用单价。核齐前不计商品利润。'}</p> : <>
      {result?.row !== row ? <p role="status">正在读取来源…</p> : result.error ? <p role="alert">{result.error}</p> : <>
        {evidence.basis && <p>采购凭证金额 {money(evidence.basis.amount)} · 采购件数 {groupedAmount(evidence.basis.quantity)}</p>}
        <p>采用单价 {money(row.unitCostExact)} · 按原值核算，表内显示两位小数</p>
        {evidence.reason && <p>{evidence.date} · {evidence.reason}</p>}
        {evidence.warehouseSku && <p>仓库 SKU {evidence.warehouseSku}</p>}
        {evidence.orders && <p>采购单号 {evidence.orders}</p>}
      </>}
      <p>计入利润的采购成本 {money(row.unitCostExact)} × {groupedAmount(row.quantityExact)} 件 = <b>{money(row.purchaseCostExact)}</b></p>
      <p>销售额 {money(row.revenueExact)} − 采购成本 {money(row.purchaseCostExact)} − 仓储费 {money(row.warehouseCostExact)} = <b>商品利润 {money(row.profitExact)}</b></p>
    </>}
  </div>;
}

function ObservationRows({scope, refresh, navigate}) {
  const {workspaceId, selected, store} = scope;
  const [attempt, retry] = useState(0);
  const [query, setQuery] = useState(''), [kind, setKind] = useState('');
  const [page, setPage] = useState(0), [expanded, setExpanded] = useState(null);
  const snapshot = useLiveQuery(async () => {
    try { return await readWorkspaceCostObservation({workspaceId, ledgerId:selected.id, store}); }
    catch (error) { return {error:error.message}; }
  }, [workspaceId,selected.id,store,refresh,attempt]);
  const rows = useMemo(() => {
    const needle = query.trim().normalize('NFKC').toUpperCase();
    return (snapshot?.rows ?? []).filter(row => (!kind || kind === source(row)) &&
      (!needle || [row.platformSku,row.platformSkc,row.attribute].some(value => value?.normalize('NFKC').toUpperCase().includes(needle))));
  },[snapshot,kind,query]);
  function move(index = 0) { setPage(index); setExpanded(null); }
  if (!snapshot) return <p role="status">正在核对本月商品…</p>;
  if (snapshot.error) return <div role="alert">{snapshot.error}<Button onClick={() => retry(n => n+1)}>重试读取</Button></div>;
  if (!snapshot.rows.length) return <p>所选店铺本月没有销售明细，请在月度账本切换月份或店铺。</p>;
  const last = Math.max(0,Math.ceil(rows.length/pageSize)-1), current = Math.min(page,last);
  return <>
    <div className="cost-check-tools">
      <label><Search size={16} /><input aria-label="查找商品成本" type="search" placeholder="查找 SKU、SKC 或属性" value={query}
        onChange={e => {setQuery(e.target.value); move();}} /></label>
      <select aria-label="筛选成本来源" value={kind} onChange={e => {setKind(e.target.value); move();}}>
        <option value="">全部来源</option><option>ERP 采购</option><option>人工更正</option><option>待核</option>
      </select>
      <span>点击商品查看来源</span>
    </div>
    {!rows.length ? <p>没有匹配的商品。<Button onClick={() => {setKind('');setQuery('');move();}}>清除筛选</Button></p> :
    <div className="ledger-check-scroll" tabIndex={0} role="region" aria-label="商品成本明细">
      <table className="ledger-check-table observation-table">
        <thead><tr>{['平台 SKU','店铺','采用单价','销售件数','总采购成本','商品利润'].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.slice(current*pageSize,(current+1)*pageSize).map(row => {
          const id = rowId(row), show = expanded === id;
          const saleSourceName = salesSourceNames[salesSourceOf(row)];
          const toggle = () => setExpanded(show ? null : id);
          return <Fragment key={id}><tr className={show ? 'cost-check-row selected' : 'cost-check-row'} onClick={toggle}>
            <th scope="row"><button type="button" aria-expanded={show} aria-label={row.store+' · '+saleSourceName+' · '+row.platformSku+' 成本来源'}>
              {show ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <span>{row.platformSku}<small>{row.attribute || row.platformSkc}</small></span>
            </button></th>
            <td>{row.store}<small>{saleSourceName}</small></td>
            <td>{amount(row.unitCostExact, row.unitCostFraction)}{row.unitCostExact != null && <small>{unitNote(snapshot,row)}</small>}</td>
            <td>{groupedAmount(row.quantityExact)}</td>
            <td>{amount(row.purchaseCostExact, row.purchaseCostFraction, '总采购成本')}</td>
            <td className={Number(row.profitExact) < 0 ? 'danger-text' : ''}>{amount(row.profitExact, row.profitFraction, '商品利润')}</td>
          </tr>
          {show && <tr><td colSpan={6}><SourceDetails snapshot={snapshot} row={row} navigate={navigate} /></td></tr>}
          </Fragment>;
        })}</tbody>
      </table>
    </div>}
    <div className="cost-check-pages"><span>共 {rows.length} 条明细</span>{last > 0 && <>
      <Button disabled={!current} onClick={() => move(current-1)}>上一页</Button><span>{current+1} / {last+1}</span>
      <Button disabled={current===last} onClick={() => move(current+1)}>下一页</Button>
    </>}</div>
  </>;
}

export default function MonthlyCostDetails({refresh, scope, navigate}) {
  const [open, setOpen] = useState(false);
  return <details className="dashboard-widget workspace-disclosure cost-observation" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><span><PackageSearch size={18} />本月成本明细</span>
      {scope?.selected && <span>{scope.selected.period} · {scope.store === 'all' ? '全部店铺' : scope.store}</span>}
    </summary>
    {open && (scope?.selected
      ? <ObservationRows key={JSON.stringify([scope.workspaceId,scope.selected.id,scope.store])} scope={scope} refresh={refresh} navigate={navigate} />
      : <p>请先在月度账本选择核算月份。</p>)}
  </details>;
}
