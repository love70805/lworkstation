import { useLayoutEffect, useMemo, useRef } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import { groupedCurrency } from '../domain/profitAmounts';
import { salesSourceNames } from '../domain/procurementIdentity';
import { marginPeriods, shopMarginOverview } from '../domain/salesMarginOverview';
import { salesMarginText, salesProductProfit } from '../domain/shopProfitBreakdown';
import { salesStoreColor } from '../domain/salesChartModel';

const sources = ['all', 'main', 'procurement'];
const pageSize = 7;
const money = value => value == null ? '待核' : groupedCurrency(value);

function MarginValue({ record, label, open }) {
  if (!record) return <span className="sales-margin-muted">无记录</span>;
  if (record.revenueExact == null) return <span className="sales-margin-muted">待查</span>;
  const rate = salesMarginText(record);
  const title = rate === '—' ? '销售原额为零，利润率无法计算' :
    '商品利润 ' + money(salesProductProfit(record)) + '，销售原额 ' + money(record.revenueExact);
  return <button type="button" className="sales-margin-value" data-negative={rate.startsWith('-') || undefined}
    aria-label={label + '，' + rate} onClick={open} title={title}>{rate}</button>;
}

export default function SalesMarginTable({ months, stores, daily, focus, onFocus, page, onPage, onSelect }) {
  const overview = useMemo(() => shopMarginOverview(months, stores), [months, stores]);
  const rows = useMemo(() => focus ? marginPeriods(months, focus, daily) : [], [months, focus, daily]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize)), current = Math.min(page, pages - 1);
  const heading = useRef(null), lastButton = useRef(null), navigation = useRef(false);
  useLayoutEffect(() => {
    if (!navigation.current) return;
    navigation.current = false;
    const target = focus ? heading.current : [...(heading.current?.closest('section')?.querySelectorAll('button') ?? [])]
      .find(button => button.getAttribute('aria-label') === lastButton.current);
    (target ?? heading.current)?.focus({preventScroll:true});
  }, [focus]);
  function openScope(shop, source, label) {
    navigation.current = true; lastButton.current = label; onPage(0); onFocus({shop, source});
  }
  const shopLabel = focus?.shop == null ? '所选店铺' : '店铺 ' + focus.shop;
  function selectPeriod(row) {
    onSelect({ ledgerId:row.ledgerId, period:row.period, ...(row.date && {date:row.date}),
      ...(focus.shop != null && {directStore:focus.shop}), ...(focus.source !== 'all' && {saleSource:focus.source}) });
  }
  function periodRow(row, name, total = false) {
    return <tr key={row.date ?? row.period} className={total ? 'sales-margin-total' : undefined}>
      <th scope="row">{name}</th>
      {row.status ? <td colSpan={3} className="sales-margin-muted">{row.status}</td> : <>
        <td>{money(row.record.revenueExact)}</td><td>{money(salesProductProfit(row.record))}</td>
        <td><MarginValue record={row.record} label={(row.date ?? row.period)+' '+shopLabel+' '+salesSourceNames[focus.source]+'商品明细'}
          open={() => selectPeriod(row)}/></td></>}
    </tr>;
  }
  const monthly = focus && daily && months.length === 1 ? marginPeriods(months, focus, false)[0] : null;
  return <section className="sales-margin-section" aria-label="店铺商品利润率">
    <div className="sales-margin-heading"><h3 ref={heading} tabIndex={-1}>{focus ? shopLabel+' · '+salesSourceNames[focus.source]+'利润率' : '店铺商品利润率'}</h3>
      {focus && <button type="button" className="sales-margin-back" onClick={() => {navigation.current=true;onPage(0);onFocus(null);}}><ArrowLeft size={14}/>店铺汇总</button>}
    </div>
    <p>{focus ? (daily ? '按日' : '按月')+'核对销售原额和商品利润，选择利润率查看商品。' : '商品利润 ÷ 销售原额。综合包含主店与代采，选择利润率查看明细。'}</p>
    <div className="sales-margin-scroll" role="region" aria-label={focus ? '按期间核对利润率' : '按店铺比较利润率'} tabIndex={0}>
      <table className="sales-margin-table">
        {focus ? <><thead><tr><th scope="col">{daily ? '日期' : '月份'}</th><th scope="col">销售原额</th><th scope="col">商品利润</th><th scope="col">利润率</th></tr></thead>
          <tbody>{monthly?.record && periodRow(monthly,'全月合计',true)}
            {rows.slice(current*pageSize,(current+1)*pageSize).map(row => periodRow(row,row.date ?? row.period))}</tbody></> :
          <><thead><tr><th scope="col">店铺</th>{sources.map(source => <th key={source} scope="col">{salesSourceNames[source]}</th>)}</tr></thead>
            <tbody>{overview.map(row => <tr key={row.shop ?? ''} className={row.shop == null ? 'sales-margin-total' : undefined}>
              <th scope="row">{row.name && <i style={{backgroundColor:salesStoreColor(row.name)}} aria-hidden="true"/>}{row.name ?? '所选合计'}</th>
              {sources.map(source => {
                const label = (row.shop == null ? '所选合计' : '店铺 '+row.name)+' '+salesSourceNames[source];
                return <td key={source}><MarginValue record={row[source]} label={label}
                  open={() => openScope(row.shop,source,label+'，'+salesMarginText(row[source]))}/></td>;
              })}</tr>)}</tbody></>}
      </table>
    </div>
    {focus && pages > 1 && <nav className="sales-margin-pages" aria-label="利润率表翻页">
      <button type="button" disabled={!current} aria-label="较新日期" onClick={() => onPage(current-1)}><ChevronLeft size={16}/></button>
      <span>{current+1} / {pages}</span>
      <button type="button" disabled={current>=pages-1} aria-label="较早日期" onClick={() => onPage(current+1)}><ChevronRight size={16}/></button>
    </nav>}
  </section>;
}
