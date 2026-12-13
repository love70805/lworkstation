import { useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ArrowUpRight, BookOpen } from 'lucide-react';
import { Button, Modal } from '../../components/UI';
import { readProductHistory } from '../../data/repositories/profitMovementRepository';
import { canShowRate, productMargins } from '../../domain/productMovement';
import { salesMarginFraction } from '../../domain/shopProfitBreakdown';
import { byMagnitude, factors, zero } from '../../domain/profitDrivers';
import { Change, money, Pager, Rate, rowName, shopName, sign, units, marginText, periodLabel } from './presentation';

function History({workspaceId,ledgers,skc,end,keys,metric='qty',patch}) {
  const scope = JSON.stringify([workspaceId,ledgers.map(l=>[l.period,l.id]),skc,end,keys]);
  const loaded = useLiveQuery(async () => {
    try { return {scope,rows:await readProductHistory({workspaceId,ledgers,skc,end,keys})}; }
    catch (error) { return {scope,error:error.message}; }
  },[scope]);
  const values = {qty:'净销量', revenue:'销售额',profit:'商品利润',margin:'商品利润率'};
  const rows = loaded?.scope === scope && loaded.rows?.map(row=>metric !== 'margin' || row.gap ? row :
    {...row, margin:salesMarginFraction({profitExact:row.profit,revenueExact:row.revenue}), gap:!row.revenue.n ? '原额为零' : null});
  const format = metric === 'qty' ? units : metric === 'margin' ? marginText : money;
  const valuesInView = rows ? rows.map(row=>Number(row[metric]?.decimal() ?? 0)) : [];
  const positive = Math.max(0, ...valuesInView);
  const negative = Math.abs(Math.min(0, ...valuesInView));
  // Keep a visible zero line even if one of the signs is a very small amount.
  const scale = (positive && negative ? 50 : 54) / (positive + negative || 1);
  const baseline = negative ? Math.max(3,negative * scale) : 0;
  return <section className="mv-history" aria-label="商品月度走势">
    <div className="mv-card-title"><h3>截至 {end} 的月度走势</h3>
      <div className="mv-choice" role="group" aria-label="商品走势指标">
        {Object.entries(values).map(([key,title])=><button key={key} type="button" aria-pressed={metric===key} onClick={()=>patch({historyMetric:key})}>{title}</button>)}
      </div>
    </div>
    {!rows ? <p>{loaded?.scope === scope && loaded.error ? loaded.error : '正在读取最近六个月…'}</p> :
      <ul style={{'--mv-base':baseline + 'px'}}>{rows.map(row => {
        const amount = row[metric];
        const height = amount?.n ? Math.max(3,Math.abs(Number(amount.decimal())) * scale) : 0;
        return <li key={row.period} data-sign={sign(amount)}><b title={amount?.decimal()}>{row.gap || (amount == null ? '待核' : format(amount))}</b>
          <div>{height>0 && <i style={{height}}/>}</div><span>{row.period}</span></li>;
      })}</ul>}
  </section>;
}

function FactPair({line, field, format = money}) {
  const prior = line.prior?.[field], current = line.current?.[field];
  return <span className="mv-pair">
    <small title={prior?.decimal()}>{prior == null ? '—' : format(prior)}</small>
    <span title={current?.decimal()}>{current == null ? '—' : format(current)}</span>
  </span>;
}

const price = value => money(value,false,4);
function Evidence({ line, result, catalog, openProfit }) {
  const sale = line.type === 'sale';
  const first = line.prior, last = line.current;
  const attribute = catalog?.get(line.productKey)?.variants.get(line.sku);
  const fields = [
    ['净销量','qty','volume',units],['平均售价','price','price',price],
    ['采购单价','unit','cost',price],['仓储费率','rate','warehouse',price],
  ];
  const detailed = !result.reason && line.effects.volume != null;
  const info = line.effects.added != null ? '只有本期出现记录，按本期商品利润计入变化。'
    : line.effects.absent != null ? '只有对比期出现记录，按对比期商品利润的相反数计入变化。'
    : line.effects.adjustments != null ? '净销量或金额不适合按单件拆分，直接比较两期商品利润。'
    : line.type === 'deduction' ? '正数扣款减少利润，负数返还增加利润。'
    : line.type === 'dispatch' ? '代发仓储节省按对应月的件数与仓储费率计算。' : '';
  return <section className="mv-evidence" aria-label="变动依据">
    <div className="mv-card-title">
      <h3>{shopName(line.store)} · {sale ? [attribute,line.sku].filter(Boolean).join(' · ') : factors[line.type]}</h3>
      {sale && [result.prior,result.current].map((side,index) =>
        (index ? last : first) && side.ledgerId && (index || result.prior.ledgerId!==result.current.ledgerId || !last) ?
          <button type="button" key={side.ledgerId} className="mv-action"
            onClick={()=>openProfit({ledgerId:side.ledgerId, stores:[line.store], sku:line.sku, skc:line.skc, mode:side.month.accountingMode})}>
            {side.period} 核算 <ArrowUpRight size={14}/>
          </button> : null)}
    </div>
    {sale && <div className="mv-reasons">
      {fields.map(([label, key, impact, format]) => <div key={key}>
        <span>{label}</span>
        <b>{first?.[key] != null ? format(first[key]) : '—'} → {last?.[key] != null ? format(last[key]) : '—'}</b>
        {detailed && <Change value={line.effects[impact]}/>}
      </div>)}
    </div>}
    {detailed && <p>销量差 × 对比期单件利润 {price(first.profit.dividedBy(first.qty))}。均价、采购和仓储分别按本期 {units(last.qty)} 件计算影响。</p>}
    {!result.reason && info && <p>{info}</p>}
  </section>;
}

const size = 4;
function Lines({group, result, catalog, openProfit, focusLine, patch, factor, query}) {
  const sorted = useMemo(()=>{
    const amount = item => factor ? item.effects[factor] : item.delta;
    return group.lines.slice().sort((a,b)=>byMagnitude(amount(a),amount(b)));
  },[group.lines,factor]);
  const setActive = key => patch({focusLine:key});
  // Use an exact SKU or specification search to open the right page even
  // when the matching variant is not the largest contributor.
  const term = query?.normalize('NFKC').trim().toUpperCase();
  const match = term && (sorted.find(line=>line.sku===term) ||
    sorted.find(line=>catalog?.get(line.productKey)?.variants.get(line.sku)?.normalize('NFKC').toUpperCase()===term));
  const active = focusLine || match?.key;
  const page = Math.max(0,Math.floor(sorted.findIndex(item=>item.key===active)/size));
  const setPage = index => setActive(sorted[index * size]?.key);
  const shown = sorted.slice(page*size,(page+1)*size);
  const current = shown.find(item=>item.key===active) || shown[0];
  if (!current) return <p className="mv-empty">所选两期没有这款商品的销售记录，可核对下方历史月份。</p>;
  const sale = group.type === 'sale';
  return <>
    <div className="mv-card-title"><h3>{sale ? '店铺与 SKU' : '店铺明细'}</h3><small>上行为对比期，下行为本期</small></div>
    <div className="mv-table-wrap">
      <table className="mv-lines">
        <thead><tr><th scope="col">{sale ? '店铺 / 规格' : '店铺'}</th>
          {sale && <><th scope="col">净销量</th><th scope="col">销售额</th></>}
          {group.type === 'dispatch' && <th scope="col">代发件数</th>}
          <th scope="col">{sale ? '商品利润' : group.type === 'deduction' ? '扣款对利润的影响' : '代发节省'}</th>
          <th scope="col">利润变动</th><th scope="col">{factor ? factors[factor] + '影响' : '主要因素'}</th></tr></thead>
        <tbody>{shown.map(line => <tr key={line.key} data-selected={current===line} onClick={()=>setActive(line.key)}>
          <th scope="row"><button type="button" aria-pressed={current===line} onClick={event=>{event.stopPropagation();setActive(line.key);}}>
            {shopName(line.store)} {catalog?.get(line.productKey)?.variants.get(line.sku)}
            {line.sku && <small>{line.sku}</small>}</button></th>
          {group.type !== 'deduction' && <td><FactPair line={line} field="qty" format={units}/></td>}
          {sale && <td><FactPair line={line} field="revenue"/></td>}
          <td><FactPair line={line} field="profit"/></td>
          <td>{result.reason ? '—' : <Change value={line.delta}/>}</td>
          <td>{result.reason ? '—' : factor ? (line.effects[factor] ? <Change value={line.effects[factor]}/> : '—')
            : factors[line.main] ?? (line.delta ? '持平' : '待核')}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <Pager count={group.lines.length} {...{page,size,setPage}} label="商品规格"/>
    <Evidence line={current} {...{catalog,result,openProfit}}/>
  </>;
}

function ProductReason({ data, factor }) {
  if (!data.delta || data.type !== 'sale' || data.lines.length < 2) return null;
  const changes = Object.entries(data.effects).filter(([,amount])=>amount.n)
    .sort((a,b)=>byMagnitude(a[1],b[1]));
  if (!changes.length) return null;
  const primary = factor && data.effects[factor]?.n ? factor : data.main || changes[0][0];
  const amount = data.effects[primary];
  const offset = changes.find(([,value])=>value.n * amount.n < 0n);
  const label = {added:'仅本期有记录的 SKU',absent:'仅对比期有记录的 SKU'};
  const explain = key => (label[key] ?? factors[key]) + (data.effects[key].n < 0n ? '使利润减少 ' : '使利润增加 ');
  return <div className="mv-product-reason">
    {explain(primary)}<b>{money(amount.n < 0n ? zero.minus(amount) : amount)}</b>
    {offset && <>，{explain(offset[0])}<b>{money(offset[1].n < 0n ? zero.minus(offset[1]) : offset[1])}</b></>}。
  </div>;
}

export default function ProductBreakdown({ group, catalog, result, options, patch, workspaceId, ledgers, openProfit, openProduct, onClose }) {
  const selected = group.shops.find(item=>item.key===options.focusShop);
  const data = selected ? {...selected, shops:[selected]} : group;
  const identified = catalog?.get(group.productKey);
  const name = rowName(group,catalog);
  const selectedSide = data.current.recorded || !data.prior.recorded ? result.current : result.prior;
  const description = [name!==group.skc && group.skc, periodLabel(result.prior) + ' → ' + periodLabel(result.current)].filter(Boolean).join('  ·  ');
  const margin = group.type === 'sale' && !group.archiveOnly ? productMargins(data) : null;
  const keys = selected ? [selected.key] : options.keys;
  return <Modal open size="large" title={name} description={description} onClose={onClose} className="mv-dialog"
    footer={<>
      {identified && <Button icon={BookOpen} onClick={()=>openProduct(identified.id,{
        ledgerId:selectedSide.ledgerId || ledgers[0].id, mode:selectedSide.month?.accountingMode, stores:data.shops.map(s=>s.store),
      })}>商品资料</Button>}
      <Button variant="primary" onClick={onClose}>返回分析</Button>
    </>}>
    {group.shops.length>1 && <div className="mv-card-title"><h3>按店铺查看</h3>
      <select value={selected?.key || ''} aria-label="商品明细店铺" onChange={event=>patch({focusShop:event.target.value || null,focusLine:null})}>
        <option value="">所选店铺合计</option>
        {group.shops.map(row=><option key={row.key} value={row.key}>{shopName(row.store)}</option>)}
      </select>
    </div>}
    {!group.archiveOnly && <div className="mv-detail-totals">
      {group.type==='sale' && [['净销量','qty','unitsChange'],['销售额','revenue','revenueChange']].map(([label,key,change])=>
        <div key={key}><span>{label}变化</span>{result.access ? '—' : <><Change value={data[change]} quantity={key==='qty'}/>
          {canShowRate(data,result) && <Rate value={data[change]} base={data.prior[key]}/>}</>}</div>)}
      <div><span>利润变动</span>{result.reason ? '—' : <><Change value={data.delta}/>
        {canShowRate(data,result) && <Rate value={data.delta} base={data.prior.profit}/>}</>}</div>
      {margin && <div><span>商品利润率变化</span>
        <strong className="mv-change" data-sign={sign(result.reason ? null : margin.change)}>{result.reason?'—':marginText(margin.change,true)}</strong>
        <small>{marginText(margin.prior)} → {marginText(margin.current)}</small>
      </div>}
    </div>}
    {!result.reason && <ProductReason data={data} factor={options.factor}/>}
    {result.reason && <p className="mv-note">{result.reason}，仅展示已有记录。</p>}
    {!result.reason && result.partial && <p className="mv-note">仅按已录记录计算。缺少记录的期间不能据此判定实际停售。</p>}
    <Lines group={data} query={options.query} focusLine={options.focusLine}
      factor={options.filter === 'costRise' ? 'cost' : options.factor} {...{result,catalog,openProfit,patch}}/>
    {group.type==='sale' && group.skc && <History {...{workspaceId,ledgers,keys,patch}} metric={options.historyMetric} skc={group.skc} end={result.current.period ?? result.current.value.slice(0,7)}/>}
  </Modal>;
}
