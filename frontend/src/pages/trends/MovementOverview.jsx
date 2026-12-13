import { ChartNoAxesColumnDecreasing, ChevronRight, Store, TrendingDown, TrendingUp } from 'lucide-react';
import { salesStoreKey } from '../../domain/salesChartModel';
import { matchMovement, movementFilters } from '../../domain/productMovement';
import { byMagnitude, factors, sum, zero } from '../../domain/profitDrivers';
import { sign, shopName, money, mainDetail, percent, Change, MovingBar, Rate, rowName, units } from './presentation';

const maxAbs = values => Math.max(0, ...values.map(value => Math.abs(Number(value.decimal()))));
const leader = (items, direction) => items.find(item => sign(item.delta) === direction);

function Highlight({ item, up, catalog, inspect }) {
  const Icon = up ? TrendingUp : TrendingDown;
  return <div className="mv-highlight">
    <span><Icon size={16} data-sign={up ? 'up' : 'down'}/>{up ? '拉动最大' : '拖累最大'}</span>
    {item ? <button type="button" onClick={()=>inspect({key:item.groupKey},item.key)}>
      <b><span>{shopName(item.store)} · {rowName(item,catalog)}</span><Change value={item.delta}/></b>
      <small>{mainDetail(item)}<ChevronRight size={14}/></small>
    </button> : <p>{up ? '本期没有正向影响' : '本期没有负向影响'}</p>}
  </div>;
}

function DriverExample({ result, catalog, inspect, factor }) {
  if (!factor) return null;
  const direction = result.total.effects[factor];
  if (!direction?.n) return null;
  let winner, product;
  for (const group of result.products) {
    for (const row of group.lines) {
      const effect = row.effects[factor];
      if (effect && effect.n * direction.n > 0n && byMagnitude(effect, winner?.effects[factor]) < 0) {
        product = group;
        winner = row;
      }
    }
  }
  if (!winner) return null;
  const { store, prior, current } = winner;
  const unit = { cost:'unit', price:'price', warehouse:'rate' }[factor];
  const spec = catalog?.get(winner.productKey)?.variants.get(winner.sku);
  const explanation = unit ? money(prior[unit], false,4) + ' → ' + money(current[unit],false,4) + '，按 ' + units(current.qty) + ' 件计'
    : factor === 'volume' ? units(prior.qty) + ' → ' + units(current.qty) + ' 件，每件利润 ' + money(prior.profit.dividedBy(prior.qty),false,4)
    : factor === 'added' || factor === 'absent' ? '净销量 ' + units((current || prior).qty) + ' 件'
    : (prior ? money(prior.profit) : '—') + ' → ' + (current ? money(current.profit) : '—');
  return <button type="button" className="mv-example" onClick={()=>inspect(product,salesStoreKey(store),winner.key)}>
    <span>{factors[factor]} · {direction.n < 0n ? '最大拖累' : '最大拉动'}<ChevronRight size={14}/></span>
    <b><span>{shopName(store)} · {rowName(winner,catalog)}{spec && ' · ' + spec}</span><Change value={winner.effects[factor]}/></b>
    <small>{explanation}</small>
  </button>;
}

function FactorPanel({ result, options, patch, catalog, inspect }) {
  const effects = Object.entries(result.total.effects).filter(([,value])=>value.n)
    .sort((a,b)=>byMagnitude(a[1], b[1]));
  const maximum = maxAbs(effects.map(([,v])=>v));
  function choose(key) {
    patch({factor:options.factor===key ? null : key, page:0, query:'', direction:'all', sort:'impact'});
    const table = document.getElementById('mv-products');
    table?.focus({preventScroll:true});
    table?.scrollIntoView?.({block:'nearest'});
  }
  return <section className="mv-card mv-factors">
    <div className="mv-card-title"><h2><ChartNoAxesColumnDecreasing size={17}/>变动因素</h2>
      <small>选择因素查看相关商品</small></div>
    <div className="mv-effect-list" data-dense={effects.length>5}>
      {effects.map(([key, value]) =>
        <button type="button" key={key} aria-pressed={options.factor===key}
          aria-label={'查看' + factors[key] + '影响的明细'} onClick={()=>choose(key)}>
          <span>{factors[key]}</span>
          <MovingBar value={value} maximum={maximum}/><Change value={value}/><ChevronRight size={14}/>
        </button>)}
      {!effects.length && <p className="mv-empty">{result.total.lines.length ? '各项净影响均为零，可下查商品间的增减。' : '两期均无销售。'}</p>}
    </div>
    <DriverExample {...{result, catalog, inspect}} factor={options.factor || result.total.main || effects[0]?.[0]}/>
  </section>;
}

// The factor bridge compares SKUs within a shop. This second view deliberately
// tests the whole parent across the selected shops, even if a variant moved.
function Cohorts({ result, patch }) {
  const links = ['stopped','started','squeezed','alerts'].map(filter=>{
    const items = result.products.filter(group=>group.type==='sale' && matchMovement(group,result,filter));
    const delta = items.reduce((value,item)=>sum(value,item.delta),zero);
    return {filter,count:items.length,delta};
  }).filter(item=>item.count);
  if (!links.length) return null;
  function choose(filter) {
    patch({view:'products',filter,sort:'impact',query:'',factor:null,page:0,direction:'all',fromProduct:null});
    document.querySelector('.mv-heading')?.scrollIntoView?.({block:'nearest'});
  }
  return <div className="mv-cohorts" role="group" aria-label="整款商品利润影响">
    {links.map(({filter,count,delta})=>
      <button key={filter} type="button" onClick={()=>choose(filter)}>
        <span>{filter === 'alerts' ? '异常商品' : movementFilters[filter]}<ChevronRight size={14}/></span>
        <b>{count} 款 <Change value={delta}/></b>
      </button>)}
  </div>;
}

function ShopTotals({ result }) {
  const { prior, current, lines } = result.total;
  const amount = (type,side) => lines.reduce((total,line) =>
    line.type !== type ? total : total.plus(line[side]?.profit ?? zero),zero);
  const pairs = [
    ['净销量',prior.qty,current.qty,units],['销售额',prior.revenue,current.revenue,money],
    ['商品利润',amount('sale','prior'),amount('sale','current'),money],
  ];
  if (result.useDispatch) pairs.push(['代发节省',amount('dispatch','prior'),amount('dispatch','current'),money]);
  if (result.net) pairs.push(['扣款影响',amount('deduction','prior'),amount('deduction','current'),money]);
  return <div className="mv-shop-breakdown">
    {pairs.map(([label,left,right,format])=>
      <div key={label} className="mv-shop-line">
        <span>{label}</span><span>{format(left)}</span><span>{format(right)}</span>
        <span><Change value={right.minus(left)} quantity={format===units}/></span>
        <span>{percent(right.minus(left),left)}</span>
      </div>)}
  </div>;
}

function ShopPanel({ result, options, selectStores, patch }) {
  const maximum = maxAbs(result.shops.map(item=>item.delta));
  const single = options.keys?.length === 1;
  return <section className="mv-card mv-shops">
    <div className="mv-card-title"><h2><Store size={17}/>店铺影响</h2>
      {options.keys ? <button type="button" className="mv-action" onClick={()=>selectStores(null)}>查看全部店铺</button>
        : <small>{result.shops.length} 家店铺 · 按影响金额排列</small>}</div>
    <div className="mv-shop-scroll">
      <div className="mv-shop-line mv-grid-head">
        <span>店铺</span><span>对比期</span><span>本期</span><span>变动</span><span>主要因素</span>
      </div>
      {result.shops.map(shop=>
        <button key={shop.key} type="button" className="mv-shop-line"
          aria-label={single ? '恢复全部店铺' : '只看' + shopName(shop.store)}
          onClick={()=>selectStores(single ? null : [shop.key])}>
          <span>{shop.store}<ChevronRight size={14}/></span>
          <span>{shop.prior.recorded ? money(shop.prior.profit) : '—'}</span>
          <span>{shop.current.recorded ? money(shop.current.profit) : '—'}</span>
          <span><MovingBar value={shop.delta} maximum={maximum}/><Change value={shop.delta}/></span>
          <span>{factors[shop.main] ?? '持平'}</span>
        </button>)}
      {!result.shops.length && <p className="mv-empty">所选期间没有店铺明细</p>}
      {result.shops.length>0 && result.shops.length<=2 && <>
        <div className="mv-shop-line mv-grid-head">
          <span>所选合计</span><span>对比期</span><span>本期</span><span>变动</span><span>变化率</span>
        </div>
        <ShopTotals result={result}/>
      </>}
    </div>
    <Cohorts {...{result,patch}}/>
  </section>;
}

export default function MovementOverview({ result, catalog, patch, options, selectStores, inspect }) {
  const {total,movements} = result;
  return <>
    <section className="mv-card mv-summary" aria-label="利润变动摘要">
      <div className="mv-headline">
        <span>{result.label}变动</span>
        <div><Change value={total.delta}/><Rate value={total.delta} base={total.prior.profit}/></div>
        <small>对比期 {money(total.prior.profit)}<span>→</span>本期 {money(total.current.profit)}</small>
      </div>
      <Highlight item={leader(movements,'down')} {...{catalog,inspect}}/>
      <Highlight item={leader(movements,'up')} up {...{catalog,inspect}}/>
    </section>
    <div className="mv-columns">
      <FactorPanel {...{result,options,patch,catalog,inspect}}/>
      <ShopPanel {...{result,options,selectStores,patch}}/>
    </div>
  </>;
}
