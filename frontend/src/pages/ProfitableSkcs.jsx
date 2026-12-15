import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Copy } from 'lucide-react';
import PreciseAmount from '../components/PreciseAmount';
import { trendMoney } from '../domain/profitAmounts';
import { linkTrendRow, trendSearchTerm } from '../domain/trendCatalog';
import { profitableSkcs } from '../domain/salesProfitAnalysis';

const PAGE_SIZE = 3;
function SkcEntry({ item, productId, onOpenProduct, onOpenProfit, hasDispatch, expanded, onToggle }) {
  const [feedback, setFeedback] = useState(null);
  const timeout = useRef(null);
  useEffect(() => () => clearTimeout(timeout.current), []);
  async function copy() {
    clearTimeout(timeout.current);
    try {
      await navigator.clipboard.writeText(item.skc);
      setFeedback('copied');
      timeout.current = setTimeout(() => setFeedback(null),1800);
    } catch { setFeedback('manual'); }
  }
  return <li data-skc={item.skc}>
    {item.productName && <strong className="trend-skc-title">{item.productName}</strong>}
    <div className="sales-skc-identity">
      {productId && onOpenProduct ? <button type="button" className="sales-skc-link" aria-label={'打开 ' + item.skc + ' 的商品资料'} data-trend-action="product" onClick={() => onOpenProduct(productId,item.stores,item.skc)}>{item.skc}</button> : <strong>{item.skc}</strong>}
      <button type="button" className={'sales-copy-skc' + (feedback === 'copied' ? ' copied' : '')} title="复制 SKC" aria-label={'复制 SKC ' + item.skc} onClick={copy}>{feedback === 'copied' ? <Check size={16} /> : <Copy size={14} />}</button>
      <span className="sales-skc-feedback" role="status">{feedback === 'copied' ? '已复制' : ''}</span>
    </div>
    {feedback === 'manual' && <input className="sales-manual-copy" aria-label="手动复制 SKC" readOnly value={item.skc} ref={el => { if (el) { el.focus(); el.select(); } }} />}
    {item.specifications && <small className="trend-specs" title={item.specifications}>{item.specifications}</small>}
    <small className="sales-skc-stores">店铺 {item.stores.join('、')}</small>
    <button type="button" className="sales-skc-breakdown" aria-expanded={expanded} aria-label={item.skc + ' 利润构成'} onClick={onToggle}>
      <span>{hasDispatch ? '利润贡献' : '商品利润'}</span><strong title={item.profit}>{trendMoney(item.profit)}</strong><ChevronDown size={13} />
    </button>
    {expanded && <div className="sales-skc-expanded"><dl>
      {hasDispatch && <><div><dt>销售商品利润</dt><dd>{trendMoney(item.salesProfit)}</dd></div><div><dt>代发节省</dt><dd>{item.dispatchQuantity} 件 · {trendMoney(item.dispatch)}</dd></div></>}
      {item.minUnit != null && <div><dt>单件成本</dt><dd><PreciseAmount value={item.minUnit} />{item.minUnit !== item.maxUnit && <>–<PreciseAmount value={item.maxUnit} /></>}</dd></div>}
      <div><dt>采购成本</dt><dd title={item.purchase}>{trendMoney(item.purchase)}</dd></div>
    </dl>
      {onOpenProfit && <button className="inline-link" type="button" data-trend-action="profit" aria-label={'查看 ' + item.skc + ' 的月度利润明细'} onClick={() => onOpenProfit(item.skc,item.stores)}>查看月度利润明细 ›</button>}
    </div>}
  </li>;
}

export default function ProfitableSkcs({ rows, unitCosts, catalog, onOpenProduct, onOpenProfit, hasDispatch, state, onStateChange }) {
  const all = useMemo(() => profitableSkcs(rows,unitCosts)
    .map(item=>linkTrendRow({...item, platformSkc:item.skc},catalog)),[rows,unitCosts,catalog]);
  const search = state?.skcSearch ?? '';
  const term = trendSearchTerm(search);
  const ranking = useMemo(() => !term ? all : all.filter(item =>
    item.archiveSearch?.includes(term) || [item.skc,...item.stores,...item.platformSkus].some(value => trendSearchTerm(value).includes(term))),[all,term]);
  const page = state?.skcPage ?? 0;
  const setPage = skcPage => onStateChange({skcPage, expandedSkc:null});
  const pages = Math.max(1,Math.ceil(ranking.length/PAGE_SIZE)), current = Math.min(page,pages-1);
  return <section className="sales-profitable-skcs" aria-label="盈利 SKC">
    <header><h4>盈利 SKC</h4>{all.length > 0 && <small>{term && '匹配 '}{ranking.length}{term && '/' + all.length} 款</small>}
      {(all.length > PAGE_SIZE || search) && <input type="search" aria-label="查找盈利 SKC" placeholder="搜索商品、规格、编号或店铺" value={search}
        onChange={event=>onStateChange({skcSearch:event.target.value,skcPage:0,expandedSkc:null})}/>}
    </header>
    {ranking.length ? <ul>{ranking.slice(current*PAGE_SIZE,(current+1)*PAGE_SIZE).map(item => <SkcEntry key={item.key} item={item} productId={item.productId ?? (typeof catalog?.get(item.key) === 'string' ? catalog.get(item.key) : null)} expanded={state?.expandedSkc === item.key} onToggle={() => onStateChange({expandedSkc:state?.expandedSkc === item.key ? null : item.key})} {...{onOpenProduct,onOpenProfit,hasDispatch}} />)}</ul> : <p>{term ? '没有匹配的盈利 SKC。' : '当前范围暂无已核盈利 SKC。'}</p>}
    {pages > 1 && <nav aria-label="盈利 SKC 翻页"><button type="button" disabled={!current} aria-label="上一页盈利 SKC" onClick={() => setPage(current-1)}><ChevronLeft size={15} /></button><span>{current+1} / {pages}</span><button type="button" disabled={current+1>=pages} aria-label="下一页盈利 SKC" onClick={() => setPage(current+1)}><ChevronRight size={15} /></button></nav>}
  </section>;
}
