import { useId, useLayoutEffect, useMemo, useRef } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import { groupedCurrency } from '../domain/profitAmounts';
import { salesSourceNames } from '../domain/procurementIdentity';
import { marginPeriods, shopMarginOverview } from '../domain/salesMarginOverview';
import { salesMarginText, salesProductProfit } from '../domain/shopProfitBreakdown';
import { salesStoreColor } from '../domain/salesChartModel';

const pageSize = 7;
const money = value => value == null ? '待核' : groupedCurrency(value);

function MarginValue({ record, label, open, scopeKey }) {
  if (!record) return <span className="sales-margin-muted">无记录</span>;
  if (record.revenueExact == null) return <span className="sales-margin-muted">待查</span>;
  const rate = salesMarginText(record);
  const title = rate === '—' ? '销售原额为零，利润率无法计算' :
    '商品利润 ' + money(salesProductProfit(record)) + '，销售原额 ' + money(record.revenueExact);
  return <button type="button" className="sales-margin-value" data-negative={rate.startsWith('-') || undefined}
    aria-label={label + '，' + rate} data-margin-scope={scopeKey} onClick={open} title={title}>{rate}</button>;
}

function ShopRows({ row, expanded, onToggle, onOpen }) {
  const id = useId();
  const name = row.name ?? '所选合计';
  const label = row.shop == null ? name : '店铺 ' + name;
  const shop = <>{row.name && <i style={{backgroundColor:salesStoreColor(row.name)}} aria-hidden="true"/>}{name}</>;
  function rate(source) {
    return <MarginValue record={row[source]} label={label+' '+salesSourceNames[source]}
      scopeKey={JSON.stringify([row.shop,source])} open={() => onOpen(row.shop,source)} />;
  }
  return <><tbody><tr className={row.shop == null ? 'sales-margin-total' : undefined}>
    <th scope="row">{row.hasProcurement ? <button type="button" className="sales-margin-toggle" aria-expanded={expanded}
      aria-controls={id} aria-label={label+'的主店与代采'} onClick={() => onToggle(row.shop)}>
      <ChevronRight size={14} aria-hidden="true"/>{shop}</button> : <span className="sales-margin-shop">{shop}</span>}</th>
    <td>{rate('all')}</td>
  </tr></tbody>
  {row.hasProcurement && <tbody id={id} hidden={!expanded} className="sales-margin-sources">
    {expanded && ['main','procurement'].map(source => <tr key={source}><th scope="row">{salesSourceNames[source]}</th><td>{rate(source)}</td></tr>)}
  </tbody>}</>;
}

export default function SalesMarginTable({ months, stores, daily, focus, onFocus, page, onPage, onSelect, expandedShops, onToggleShop }) {
  const overview = useMemo(() => shopMarginOverview(months, stores), [months, stores]);
  const rows = useMemo(() => focus ? marginPeriods(months, focus, daily) : [], [months, focus, daily]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize)), current = Math.min(page, pages - 1);
  const heading = useRef(null), lastButton = useRef(null), navigation = useRef(false);
  useLayoutEffect(() => {
    if (!navigation.current) return;
    navigation.current = false;
    const target = focus ? heading.current : [...(heading.current?.closest('section')?.querySelectorAll('[data-margin-scope]') ?? [])]
      .find(button => button.dataset.marginScope === lastButton.current);
    (target ?? heading.current)?.focus({preventScroll:true});
  }, [focus]);
  function openScope(shop, source) {
    navigation.current = true; onPage(0); onFocus({shop, source});
  }
  function returnToShops() {
    lastButton.current = JSON.stringify([focus.shop,focus.source]);
    navigation.current = true; onPage(0); onFocus(null);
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
      {focus && <button type="button" className="sales-margin-back" onClick={returnToShops}><ArrowLeft size={14}/>店铺汇总</button>}
    </div>
    <p>{focus ? (daily ? '按日' : '按月')+'核对销售原额和商品利润，选择利润率查看商品。' : '综合利润率按商品利润除以销售原额计算。有代采的店铺可展开查看。'}</p>
    <div className="sales-margin-scroll" role="region" aria-label={focus ? '按期间核对利润率' : '按店铺比较利润率'} tabIndex={0}>
      <table className="sales-margin-table">
        {focus ? <><thead><tr><th scope="col">{daily ? '日期' : '月份'}</th><th scope="col">销售原额</th><th scope="col">商品利润</th><th scope="col">利润率</th></tr></thead>
          <tbody>{monthly?.record && periodRow(monthly,'全月合计',true)}
            {rows.slice(current*pageSize,(current+1)*pageSize).map(row => periodRow(row,row.date ?? row.period))}</tbody></> :
          <><thead><tr><th scope="col">店铺</th><th scope="col">商品利润率</th></tr></thead>
            {overview.map(row => <ShopRows key={row.shop ?? ''} row={row} expanded={expandedShops.includes(row.shop)}
              onToggle={onToggleShop} onOpen={openScope} />)}</>}
      </table>
    </div>
    {focus && pages > 1 && <nav className="sales-margin-pages" aria-label="利润率表翻页">
      <button type="button" disabled={!current} aria-label="较新日期" onClick={() => onPage(current-1)}><ChevronLeft size={16}/></button>
      <span>{current+1} / {pages}</span>
      <button type="button" disabled={current>=pages-1} aria-label="较早日期" onClick={() => onPage(current+1)}><ChevronRight size={16}/></button>
    </nav>}
  </section>;
}
