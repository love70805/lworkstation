import { useMemo } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { groupedCurrency } from '../domain/profitAmounts';
import { storeTotals } from '../domain/salesProfitAnalysis';
import { salesMarginText, salesProductProfit } from '../domain/shopProfitBreakdown';
import { salesDayStatus, salesScopeCoverage, salesStoreColor, salesStoreKey } from '../domain/salesChartModel';

const pageSize = 7;

const statusLabels = { future:'未发生', uncovered:'未覆盖', unobserved:'尚未统计', unknown:'待查', absent_store:'无记录' };
function MarginCell({ record, availability, label, open }) {
  let display = salesMarginText(record);
  if (!record) display = availability === 'known_zero' ? '—' : statusLabels[availability] ?? '无记录';
  const rate = display.endsWith('%');
  const negative = rate && display.startsWith('-');
  const hint = rate ? '商品利润 ' + groupedCurrency(salesProductProfit(record)) + '，销售原额 ' + groupedCurrency(record.revenueExact)
    : display === '—' ? '销售原额为零' : display === '待核' ? '商品利润待核' : display;
  const props = { className:'sales-margin-value', 'data-tone':rate ? (negative ? 'negative' : 'value') : 'empty', title:hint };
  return <td>{open ? <button type="button" {...props} aria-label={label + '，' + display + '，查看明细'} onClick={open}>{display}</button>
    : <span {...props}>{display}</span>}</td>;
}

export default function SalesMarginTable({ months, stores, daily, page, onPage, onSelect }) {
  const valid = useMemo(() => months.filter(month => !month.missingLedger && !month.missingStore && month.coverage !== 'unknown'),[months]);
  const shops = useMemo(() => {
    const actual = new Set(valid.flatMap(month => month.monthlySegments.filter(row => row.key !== 'legacy-total').map(row => salesStoreKey(row.store))));
    return stores.filter(store => actual.has(salesStoreKey(store)));
  },[valid,stores]);
  const summary = useMemo(() => {
    const byShop = new Map();
    for (const month of valid) for (const row of month.monthlySegments) {
      const key = salesStoreKey(row.store);
      if (row.key === 'legacy-total') continue;
      if (!byShop.has(key)) byShop.set(key,[]);
      byShop.get(key).push(row);
    }
    return { total:storeTotals(valid.map(month=>month.monthTotalsExact)), shops:new Map([...byShop].map(([key,rows])=>[key,storeTotals(rows)])) };
  },[valid]);
  const rows = useMemo(() => months.flatMap(month => daily
    ? month.daily.filter(day => day.status !== 'future').map(day => ({ month, date:day.date, total:day, segments:day.segments, status:day.status }))
    : [{ month, total:month.monthTotalsExact, segments:month.monthlySegments, status:month.missingLedger ? '未导入' : month.coverage }]).reverse(),[months,daily]);
  const pages = Math.max(1, Math.ceil(rows.length/pageSize));
  const current = Math.min(page,pages-1);
  return <section className="sales-margin-section" aria-label="店铺商品利润率">
    <h3>店铺商品利润率</h3>
    <p>销售商品利润 ÷ 销售原额。选择店铺下的百分比可查看当期商品。</p>
    <div className="sales-margin-scroll" role="region" aria-label="按期间比较店铺利润率" tabIndex={0}>
      <table className="sales-margin-table">
        <thead><tr><th scope="col">{daily ? '日期' : '月份'}</th><th scope="col">所选合计</th>
          {shops.map(store => <th scope="col" key={store}><i style={{backgroundColor:salesStoreColor(store)}} aria-hidden="true"/>{store}</th>)}</tr></thead>
        <tbody>{rows.length > 1 && <tr className="sales-margin-total"><th scope="row">期间合计</th><MarginCell record={summary.total} availability="unknown"/>
          {shops.map(store => <MarginCell key={store} record={summary.shops.get(salesStoreKey(store))}/>)}</tr>}
          {rows.slice(current*pageSize,(current+1)*pageSize).map(({month,date,total,segments,status}) => {
            const stamp = date ?? month.period;
            const unavailable = month.missingLedger ? '未导入' : month.missingStore ? '所选店铺无记录' : month.coverage === 'unknown' ? '销售来源待查' : '';
            if (unavailable) return <tr key={stamp}><th scope="row">{stamp}</th><td colSpan={shops.length+1}>{unavailable}</td></tr>;
            const open = key => onSelect({ ledgerId:month.ledgerId, period:month.period, ...(date ? {date} : {}),
              ...(key ? {directStore:key} : {}) });
            const byShop = new Map(segments.filter(row=>row.key !== 'legacy-total').map(row=>[salesStoreKey(row.store),row]));
            return <tr key={stamp}><th scope="row">{stamp}</th>
              <MarginCell record={total?.revenueExact == null ? null : total} availability={status} label={stamp+' 所选店铺'} open={total?.revenueExact == null ? null : () => open(null)}/>
              {shops.map(store => {
                const key = salesStoreKey(store), record = byShop.get(key);
                const facts = month.coverageByStore?.[key];
                const available = date && !record && facts ? salesDayStatus(date,false,salesScopeCoverage([facts]),month.today) : status;
                return <MarginCell key={key} record={record} availability={available} label={stamp+' 店铺 '+store} open={record ? () => open(key) : null}/>;
              })}</tr>;
          })}
        </tbody>
      </table>
    </div>
    {pages > 1 && <nav className="sales-margin-pages" aria-label="利润率表翻页">
      <button type="button" disabled={!current} aria-label="较新日期" onClick={() => onPage(current-1)}><ChevronLeft size={16}/></button>
      <span>{current+1} / {pages}</span>
      <button type="button" disabled={current>=pages-1} aria-label="较早日期" onClick={() => onPage(current+1)}><ChevronRight size={16}/></button>
    </nav>}
  </section>;
}
