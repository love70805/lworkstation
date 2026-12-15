import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { tableFeatures, useTable } from '@tanstack/react-table';
import { ChevronRight } from 'lucide-react';
import { DataTableRows } from '../components/DataTable';
import TableScrollArea from '../components/TableScrollArea';
import { Button } from '../components/UI';
import { groupedAmount } from '../domain/profitAmounts';
import PreciseAmount from '../components/PreciseAmount';
import { isProcurement } from '../domain/procurementIdentity';
import { summarizeProfitGroups } from '../lib/profit';
import { readProfitViewState, saveProfitViewState } from '../lib/profitViewState';
import { revealListStart } from '../lib/pageListScroll';

const PAGE_SIZE = 12;
const VARIANT_PAGE_SIZE = 20;
const features = tableFeatures({});
const getRowId = row => row.id;
const getRowProps = row => ({ className: row.finalizable ? 'profit-variant-row' : 'profit-variant-row missing-profit-row' });

function ProfitVariants({ group, columns, groupRef }) {
  const [page, setPage] = useState(0);
  const rows = group.variants;
  const pageCount = Math.max(1, Math.ceil(rows.length / VARIANT_PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const data = useMemo(() => rows.slice(current * VARIANT_PAGE_SIZE, (current + 1) * VARIANT_PAGE_SIZE), [rows, current]);
  const table = useTable({ features, columns, data, getRowId });
  const changePage = next => {
    setPage(next);
    revealListStart(groupRef.current);
  };
  return <>
    <DataTableRows table={table} rows={table.getRowModel().rows} getRowProps={getRowProps} />
    {pageCount > 1 && <tr><td className="profit-group-page-cell" colSpan={columns.length}>
      <nav className="profit-group-pages" aria-label={`${group.store} ${group.groupSkc} 的明细分页`}>
        <span>共 {rows.length} 条明细</span>
        <Button disabled={current === 0} onClick={() => changePage(current - 1)}>上一页</Button>
        <select aria-label="明细页码" value={current} onChange={event => changePage(Number(event.target.value))}>
          {Array.from({ length: pageCount }, (_, index) => <option key={index} value={index}>{index + 1} / {pageCount} 页</option>)}
        </select>
        <Button disabled={current + 1 === pageCount} onClick={() => changePage(current + 1)}>下一页</Button>
      </nav>
    </td></tr>}
  </>;
}

function groupValue(group, field) {
  const money = value => '¥' + groupedAmount(value, 2);
  const pending = <span className="pending-text">待核对</span>;
  switch (field) {
    case 'qty': return groupedAmount(group.quantityExact);
    case 'revenue': return money(group.revenueExact);
    case 'unitCost': {
      const item = group.variants[0];
      if (group.variants.length > 1) return <span className="profit-cost-range">按 SKU 查看</span>;
      return item.unitCost != null ? <PreciseAmount value={item.unitCostExact ?? item.unitCost} fraction={item.unitCostFraction} /> : '—';
    }
    case 'purchaseCost': return group.finalizable ? <PreciseAmount label="总采购成本" value={group.purchaseCostExact} fraction={group.purchaseCostFraction} /> : pending;
    case 'warehouseCost': return money(group.warehouseCostExact);
    case 'profit': return group.finalizable
      ? <b className={Number(group.profitExact) < 0 ? 'profit-negative' : 'profit-positive'}><PreciseAmount label="商品利润" value={group.profitExact} fraction={group.profitFraction} /></b> : pending;
    case 'costStatus': return group.finalizable
      ? <span className="profit-positive group-cost-state">成本已齐</span>
      : <span className="pending-text">{group.missingCount} 条待核对</span>;
    default: return null;
  }
}

function ProfitGroup({ group, columns, open, onToggle }) {
  const headingId = useId();
  const groupRef = useRef(null);
  const label = group.platformSkc ? `SKC ${group.platformSkc}` : group.supplierNumber ? `供方货号 ${group.supplierNumber}` : group.groupSkc || '未填平台 SKC';
  return <tbody className="profit-skc-group" aria-labelledby={headingId} ref={groupRef}>
    <tr className="profit-group-summary" onClick={event => {
      if (!event.target.closest('button') && !window.getSelection()?.toString()) onToggle(group.id);
    }}>
      <th scope="rowgroup" className="profit-group-label">
        <button type="button" className="profit-group-toggle" aria-expanded={open} onClick={() => onToggle(group.id)}>
          <ChevronRight size={15} aria-hidden="true" />
          <strong id={headingId}><span className="profit-store-label">{group.store}{isProcurement(group.variants[0]) ? '代采' : ''}</span> · {label}
            <small>{group.skuCount} 个 SKU{group.platformSkc && group.supplierNumber && ' · 供方货号 ' + group.supplierNumber}</small>
          </strong>
        </button>
      </th>
      {columns.slice(1).map(column => {
        const field = column.id ?? column.accessorKey;
        return <td key={field} style={column.meta?.cellStyle}>{groupValue(group, field)}</td>;
      })}
    </tr>
    {open && <ProfitVariants group={group} columns={columns} groupRef={groupRef} />}
  </tbody>;
}

export default function ProfitGroups({ groups, groupCache, columns, stateKey, initiallyExpanded = false, expandRequest = 0 }) {
  const [page, setPage] = useState(() => readProfitViewState(stateKey).page);
  const [expandAll, setExpandAll] = useState(() => readProfitViewState(stateKey).expandAll ?? initiallyExpanded);
  const [exceptions, setExceptions] = useState(() => readProfitViewState(stateKey).exceptions ?? []);
  const scroll = useRef(null);
  const tableId = useId();
  const previousPage = useRef(page);
  const handledExpansion = useRef(0);
  const count = Math.max(1, Math.ceil(groups.length / PAGE_SIZE));
  const current = Math.min(page, count - 1);
  const pageGroups = useMemo(() => summarizeProfitGroups(groups.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE), groupCache),
    [groups, current, groupCache]);
  useLayoutEffect(() => {
    if (!expandRequest || handledExpansion.current === expandRequest) return;
    handledExpansion.current = expandRequest;
    setPage(0);
    setExpandAll(true);
    setExceptions([]);
  }, [expandRequest]);
  useLayoutEffect(() => {
    saveProfitViewState(stateKey, { page, expandAll, exceptions });
  }, [stateKey, page, expandAll, exceptions]);
  useLayoutEffect(() => {
    if (previousPage.current !== current) revealListStart(scroll.current);
    previousPage.current = current;
  }, [current]);
  const toggleGroup = id => setExceptions(previous => previous.includes(id) ? previous.filter(key => key !== id) : [...previous, id]);
  // Keep the bulk action meaningful after users individually toggle every group,
  // including when a refreshed snapshot removes a former exception.
  const exceptionIds = useMemo(() => new Set(exceptions), [exceptions]);
  const inverted = exceptionIds.size >= groups.length && groups.length > 0 && groups.every(group => exceptionIds.has(group.id));
  const collapseAll = inverted ? !expandAll : expandAll;
  return <>
    {groups.length > 1 && <div className="profit-table-heading">
      <div className="profit-table-tools">
        {count > 1 && <select aria-label="利润分组页码" value={current} onChange={event => setPage(Number(event.target.value))}>
          {Array.from({ length: count }, (_, index) => <option key={index} value={index}>第 {index + 1} / {count} 页</option>)}
        </select>}
        <Button variant="ghost" aria-expanded={collapseAll} aria-controls={tableId} onClick={() => { setExpandAll(!collapseAll); setExceptions([]); }}>
          {collapseAll ? '收起全部明细' : '展开全部明细'}
        </Button>
      </div>
    </div>}
    <div className="profit-groups-list" ref={scroll}>
      {groups.length ? <TableScrollArea label="商品成本明细" stickyHeader>
        <table id={tableId} className="data-table profit-table" aria-label="商品成本明细">
          <thead><tr>{columns.map(column => <th key={column.id ?? column.accessorKey} scope="col" style={column.meta?.headerStyle}>{column.header}</th>)}</tr></thead>
          {pageGroups.map(group => <ProfitGroup key={group.id} group={group} columns={columns} open={expandAll !== exceptionIds.has(group.id)} onToggle={toggleGroup} />)}
        </table>
      </TableScrollArea> : <p className="no-results">没有符合筛选条件的商品。</p>}
    </div>
    {count > 1 && <nav className="profit-groups-pagination" aria-label="利润商品分页"><span>共 {groups.length} 个分组 · {current + 1} / {count} 页</span><Button disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</Button><Button disabled={current + 1 === count} onClick={() => setPage(current + 1)}>下一页</Button></nav>}
  </>;
}
