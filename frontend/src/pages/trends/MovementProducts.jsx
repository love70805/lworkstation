import { useMemo } from 'react';
import { ArrowUpRight, ChevronRight, Search, X, Package } from 'lucide-react';
import { factors } from '../../domain/profitDrivers';
import { activityText, canShowRate, findProducts, matchMovement, movementFilters, productActivity, sortMovements, sortOptions } from '../../domain/productMovement';
import { Change, money, Pager, percent, rowName, shopName, sign, units } from './presentation';

const pageSize = 10;
function TrackerFilters({ rows, result, patch, filter }) {
  return <div className="mv-activity" role="group" aria-label="商品变化筛选">
    {Object.entries(movementFilters).map(([id, title]) => {
      const count = rows.filter(row => matchMovement(row, result, id)).length;
      return <button key={id} type="button" aria-pressed={filter===id}
        disabled={id !== 'all' && !!result.access} onClick={()=>patch({ filter:id, page:0 })}>
        {title}<b>{result.access && id !== 'all' ? '—' : count}</b>
      </button>;
    })}
  </div>;
}

function Identity({ row, catalog, inspect }) {
  const name = rowName(row,catalog);
  const identifier = row.skc || row.sku;
  const info = row.skc ? '' : row.type === 'sale' ? '缺少唯一 SKC' : '按店铺汇总';
  return <th scope="row"><button type="button" className="mv-product-name" onClick={()=>inspect(row)}>
    <strong title={name}>{name}</strong>
    {identifier && name !== identifier ? <small>{identifier}</small> : info && <small>{info}</small>}
  </button></th>;
}

export function MetricPair({ row, result, metric }) {
  const field = { qty:'unitsChange', revenue:'revenueChange', profit:'delta' }[metric];
  const format = metric === 'qty' ? units : money;
  const reported = (side,key) => row.archiveOnly || side.unavailable || (!row[key].recorded && (side.partial || result.differing))
    ? '—' : format(row[key][metric]);
  const change = result.access || (metric === 'profit' && result.reason) || row.archiveOnly ? null : row[field];
  const rate = canShowRate(row,result) ?
    percent(change,row.prior[metric]) : '—';
  return <td className="mv-metric">
    <div>{change ? <Change value={change} quantity={metric === 'qty'}/> : <b>{!result.reason && !row.archiveOnly && metric === 'profit' ? '待核' : '—'}</b>}
      {rate !== '—' && <span data-sign={sign(change)}>{rate}</span>}
    </div>
    <small>{reported(result.prior,'prior')} → {reported(result.current,'current')}</small>
  </td>;
}

function TrackingRow({ row, result, catalog, inspect }) {
  const activity = productActivity(row,result);
  return <>
    <Identity {...{row,catalog,inspect}}/>
    <td><span className="mv-tag" data-activity={activity}>{activityText(activity,result)}</span>
      {!!row.shops.length && <small>{row.shops.length === 1 ? shopName(row.shops[0].store) : row.shops.length + ' 家店铺'}</small>}</td>
    {['qty','revenue','profit'].map(metric=><MetricPair key={metric} {...{row,result,metric}}/>)}
  </>;
}
function ImpactRow({ row, result, catalog, inspect, factor }) {
  const shops = row.shops.map(item=>item.store);
  const key = factor || row.main;
  return <>
    <Identity {...{row,catalog,inspect}}/>
    <td title={shops.join('、')}>{shops.length===1 ? shopName(shops[0]) : shops.length + ' 家店铺'}</td>
    <td>{result.prior.unavailable || !row.prior.recorded ? '—' : money(row.prior.profit)}</td>
    <td>{result.current.unavailable || !row.current.recorded ? '—' : money(row.current.profit)}</td>
    <td>{result.reason ? '—' : <Change value={row.delta}/>}</td>
    <td>{result.reason ? '—' : !row.delta ? '成本待核' : key ? <><span>{factors[key]}</span><small><Change value={row.effects[key]}/></small></> : '持平'}</td>
  </>;
}

export default function MovementProducts({ result, options, patch, catalog, inspect, products, openChart, tracked }) {
  const { query='', sort='impact', direction='all', factor=null } = options;
  const filter = result.access ? 'all' : options.filter || 'all';
  const matched = useMemo(() => {
    const candidates = findProducts(products ? tracked : result.products,query,catalog);
    const visible = candidates.filter(row => {
      if (products) return matchMovement(row,result,filter);
      if (factor && !row.effects[factor]?.n) return false;
      return direction === 'all' || sign(factor ? row.effects[factor] : row.delta) === direction;
    });
    return sortMovements(visible,sort,factor,result);
  }, [result,tracked,catalog,products,query,sort,factor,filter,direction]);
  const page = Math.max(0,Math.min(options.page || 0,Math.ceil(matched.length/pageSize)-1));
  const setPage = page => patch({page});
  const reset = () => patch({factor:null,filter:'all',direction:'all',query:'',sort:'impact',page:0,fromProduct:null});
  const impactHead = ['商品 / 其他项目','店铺','对比期利润','本期利润','利润变动',factor ? '所选因素' : '主要因素'];
  const headers = products ? ['商品 / 平台 SKC','销售情况','净销量变化','销售额变化','商品利润变化'] : impactHead;
  return <section className="mv-card mv-products" id="mv-products" tabIndex={-1} aria-label={products ? '商品追踪列表' : '商品影响'}>
    {products && <TrackerFilters rows={tracked} {...{result,patch,filter}}/>}
    <div className="mv-products-title">
      <h2><Package size={17}/>{products ? '商品追踪' : '商品影响'}<small>{matched.length} 项</small></h2>
      {factor && <button type="button" className="mv-filter" onClick={()=>patch({factor:null,page:0,direction:'all'})}>{factors[factor]} <X size={14}/></button>}
      <div className="mv-tools">
        <label className="mv-search"><Search size={15}/><input type="search" value={query} placeholder="商品名、规格、SKC 或 SKU"
          aria-label="搜索商品名、规格、SKC 或 SKU" onChange={e=>patch({query:e.target.value,page:0,fromProduct:null})}/></label>
        {!products && !result.reason && <div role="group" className="mv-choice" aria-label="影响方向">
          {[['all','全部'],['down','拖累'],['up','拉动']].map(([id,label])=>
            <button key={id} type="button" aria-pressed={direction===id} onClick={()=>patch({page:0,direction:id})}>{label}</button>)}
        </div>}
        {!factor && !result.access && <select aria-label="商品变动排序" value={sort} onChange={event=>patch({sort:event.target.value,page:0})}>
          {Object.entries(sortOptions).filter(([key])=>products || ['impact','drag','lift'].includes(key))
            .map(([key,label])=><option value={key} key={key}>{label}</option>)}
        </select>}
      </div>
    </div>
    {products && <p className="mv-legend">对比期 {result.prior.value || '—'} → 本期 {result.current.value} · 按净销量判断有售，利润仅含商品。{result.partial && '未见销售不代表整期未售。'}</p>}
    {!products && factor && <p className="mv-legend">按「{factors[factor]}」影响的绝对值排序，利润变动列仍包含该项的全部因素。</p>}
    {matched.length ? <div className="mv-table-wrap" tabIndex={0} role="region" aria-label="商品对比数据">
      <table className={products?'mv-track-table':'mv-impact-table'}>
        <thead><tr>{headers.map(text=><th scope="col" key={text}>{text}</th>)}<th scope="col">明细</th></tr></thead>
        <tbody>{matched.slice(page*pageSize,(page+1)*pageSize).map(row=>
          <tr key={row.key}>
            {products ? <TrackingRow {...{row,result,catalog,inspect}}/> : <ImpactRow {...{row,result,catalog,inspect,factor}}/>}
            <td><button type="button" className="mv-action" aria-label={'查看' + rowName(row,catalog) + '的变动明细'} onClick={()=>inspect(row)}>
              {products ? '查看' : '拆解'}<ChevronRight size={14}/></button></td>
          </tr>)}</tbody>
      </table>
    </div> : <p className="mv-empty">{query || factor || direction !== 'all' || filter !== 'all'
      ? <>没有匹配的商品。<button type="button" className="mv-action" onClick={reset}>清除列表筛选</button></> : '该范围没有商品明细。'}</p>}
    <footer>{result.current.unavailable ? <span/> :
      <button type="button" className="mv-action" onClick={openChart}>查看本期趋势明细 <ArrowUpRight size={15}/></button>}
      <Pager count={matched.length} {...{page,setPage}} size={pageSize} label={products ? '商品追踪' : '商品影响'}/></footer>
  </section>;
}
