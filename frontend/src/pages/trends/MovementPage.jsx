import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { AlertCircle, ArrowRight, ChevronLeft, ChevronRight, Store, RefreshCw } from 'lucide-react';
import { Button, Modal, Panel } from '../../components/UI';
import { readProfitMovement } from '../../data/repositories/profitMovementRepository';
import { readSalesCatalogLinks } from '../../data/repositories/selectionRepository';
import { compareProfits, previousPeriod } from '../../domain/profitComparison';
import { trackedProducts } from '../../domain/productMovement';
import { salesStoreKey } from '../../domain/salesChartModel';
import MovementOverview from './MovementOverview';
import MovementProducts from './MovementProducts';
import ProductBreakdown from './ProductBreakdown';
import { shopName } from './presentation';

const reset = { page:0, factor:null, direction:'all', filter:'all', focus:null, focusShop:null, focusLine:null };
const monthOf = stamp => stamp.slice(0,7);
function nextDay(value, step) {
  const day = new Date(value + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + step);
  return day.toISOString().slice(0,10);
}

function PeriodChoice({ monthly, value, periods, label, onChange }) {
  if (monthly) return <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
    {periods.map(period => <option key={period}>{period}</option>)}
    {!periods.includes(value) && <option value={value}>{value}</option>}
  </select>;
  return <input type="date" min="1000-01-01" max="9999-12-31" value={value} aria-label={label}
    onChange={event => { if (event.target.value && event.target.validity.valid) onChange(event.target.value); }}/>;
}

function PeriodControls({ periods, options, patch, result }) {
  const value = result?.current.value || (options.autoDay ? monthOf(options.target) + '-01' : options.target);
  const monthly = value.length === 7;
  const index = periods.indexOf(value);
  const other = previousPeriod(value,options.mode,options.custom) ?? '';
  function selectTarget(target) {
    patch({ ...reset, target, autoDay:false });
  }
  function changeType(day) {
    if (day !== monthly) return;
    const target = monthOf(value);
    patch({ ...reset, target, autoDay:day, mode:'previous', custom:null, basis:'auto' });
  }
  function chooseMode(mode) {
    patch({ ...reset, mode, custom:mode === 'custom' ? other || previousPeriod(value) : null });
  }
  return <div className="mv-toolbar">
    <div className="mv-choice" role="group" aria-label="比较周期">
      <button type="button" aria-pressed={!monthly} onClick={()=>changeType(true)}>按日</button>
      <button type="button" aria-pressed={monthly} onClick={()=>changeType(false)}>按月</button>
    </div>
    <div className="mv-date">
      <button type="button" aria-label="上一期" disabled={monthly && index >= periods.length-1}
        onClick={()=>selectTarget(monthly ? periods[index+1] : nextDay(value,-1))}><ChevronLeft size={16}/></button>
      <PeriodChoice monthly={monthly} periods={periods} value={value} label="分析期间" onChange={selectTarget}/>
      <button type="button" aria-label="下一期" disabled={monthly && index <= 0}
        onClick={()=>selectTarget(monthly ? periods[index-1] : nextDay(value,1))}><ChevronRight size={16}/></button>
    </div>
    <div className="mv-reference">
      <span>对比</span>
      <select value={options.mode} aria-label="对比方式" onChange={e=>chooseMode(e.target.value)}>
        <option value="previous">{monthly ? '上月' : '前一日'}</option>
        {!monthly && <option value="lastMonth">上月同日</option>}
        <option value="custom">{monthly ? '指定月份' : '指定日期'}</option>
      </select>
      {options.mode === 'custom' ?
        <PeriodChoice monthly={monthly} periods={periods} value={other} label="对比期间"
          onChange={custom=>patch({ ...reset, custom })}/> :
        <time>{other || '上月无同日'}</time>}
    </div>
    {options.view === 'change' && result && (result.canDispatch || result.canNet || options.basis !== 'auto') &&
      <label className="mv-basis">利润口径<select aria-label="利润口径" value={options.basis}
        onChange={event=>patch({ ...reset,basis:event.target.value })}>
        <option value="auto">自动选择</option>
        <option value="sales">仅商品利润</option>
        {(result.canNet || options.basis === 'before') && <option value="before">扣款前利润</option>}
      </select></label>}
  </div>;
}

function StoreChoices({ result, options, selectStores }) {
  const { keys } = options;
  const names = new Map(result.all.map(name => [salesStoreKey(name),name]));
  for (const key of keys ?? []) if (!names.has(key)) names.set(key, key);
  if (!names.size) return null;
  function choose(shop) {
    const selected = keys ?? [];
    const next = selected.includes(shop) ? selected.filter(item=>item!==shop) : [...selected,shop];
    selectStores(next.length === names.size || !next.length ? null : next);
  }
  return <div className="mv-store-select" role="group" aria-label="筛选店铺">
    <Store size={16}/><button type="button" aria-pressed={!keys} onClick={()=>selectStores(null)}>全部店铺</button>
    {[...names].map(([key,name]) => <button type="button" aria-pressed={!!keys?.includes(key)} key={key}
      onClick={()=>choose(key)}>{name}</button>)}
    {result.differing && result.common.length > 0 && <button type="button" className="mv-action"
      onClick={()=>selectStores(result.common)}>只看两期共有店铺</button>}
  </div>;
}

export function MovementGuide({ onClose }) {
  return <Modal open title="利润变化怎么算" onClose={onClose} className="mv-help-modal">
    <h3>按相同范围比较</h3>
    <p>本期减对比期。先在同店、同款、同一平台 SKU 下计算，再汇总到款和店铺。上涨用绿色和加号，下降用红色和减号。比例以对比期的正值为基数。金额按原值计算，分项显示到分时可能有尾差。</p>
    <h3>逐项解释利润差额</h3>
    <ul>
      <li>销量影响 = 净销量变化 × 对比期单件利润。</li>
      <li>售价影响 = 本期净销量 × 两期平均售价之差。平均售价取销售原额除以净销量。</li>
      <li>采购和仓储影响分别用本期净销量乘以单位费用的减少额。费用上升会减少利润。</li>
      <li>不同规格分别按各自的利润计算。即使总件数相同，卖得多的规格变化也会改变利润。</li>
      <li>只有一期有记录的 SKU 单列当期利润影响。无法计算有效均价时，直接计入其他净额变化。</li>
    </ul>
    <h3>商品追踪与账本</h3>
    <p>商品追踪按平台 SKC 汇总商品利润，用净销量大于零判断有销量。没有记录时请先检查店铺、导入范围和截止日期。按月看的是账本已录总量，未完结月份不做整月推算。</p>
    <p>两期均登记代发时，利润贡献包含对应代发节省。按日只计有日期的记录。月度两期扣款均齐且代发口径一致时，自动比较扣款后利润。扣款单列在店铺下，不分摊到商品。</p>
  </Modal>;
}

function MissingData({ result, openChart, openProfit, patch, periods }) {
  const {prior,current} = result;
  const alternative = result.monthly ? periods.find(p=>p!==current.value) : null;
  const pending = result.pending.slice(0,3);
  return <div className="mv-notice" role="status">
    <AlertCircle size={17}/>
    <div><strong>{result.reason || '还有 ' + result.pending.length + ' 项成本待核'}</strong>
      {result.reason ? <p>可以改选对比期或查看单期数据。缺失的期间不会按零计算。</p> :
        <p>暂不计算整体利润涨跌。可先查看商品销量、销售额，或到核算页补齐成本。</p>}
      {!result.reason && pending.map(item => {
        const after = item.current?.profit === null, side = after ? current : prior;
        return <button type="button" className="mv-action" key={item.key}
          onClick={()=>openProfit({ledgerId:side.ledgerId, stores:[item.store], sku:item.sku, skc:item.skc, mode:side.month.accountingMode})}>
          {side.period} · {shopName(item.store)} · {item.sku} <ArrowRight size={14}/>
        </button>;
      })}</div>
    {result.reason && alternative && alternative !== prior.value &&
      <button type="button" className="mv-action" onClick={()=>patch({ ...reset, mode:'custom', custom:alternative })}>对比 {alternative}</button>}
    {!current.unavailable && <button type="button" className="mv-action" onClick={openChart}>查看本期明细</button>}
  </div>;
}

export default function MovementPage({ workspaceId, ledgers, options, patch, openProfit, openProduct, openChart }) {
  const [retry, setRetry] = useState(0);
  const periods = ledgers.map(item => item.period).sort().reverse();
  const { target, mode, custom, autoDay, keys, basis } = options;
  const requested = autoDay ? monthOf(target) : target;
  const scope = JSON.stringify([workspaceId, ledgers.map(l=>[l.period,l.id]), requested, mode, custom, autoDay, retry]);
  const loaded = useLiveQuery(async () => {
    try {
      const pair = await readProfitMovement({ workspaceId, ledgers, target:requested, mode, custom, autoDay });
      return { scope, pair };
    } catch (error) { return { scope, error:error.message }; }
  },[scope]);
  const catalogResult = useLiveQuery(async () => {
    try { return await readSalesCatalogLinks(workspaceId,{withDetails:true}); }
    catch { return null; }
  },[workspaceId,retry]);
  const { result, error } = useMemo(() => {
    if (loaded?.scope !== scope || !loaded.pair) return { error:loaded?.scope === scope ? loaded.error : null };
    try { return { result:compareProfits(loaded.pair, keys, basis) }; }
    catch (err) { return { error:err.message }; }
  },[loaded,scope,keys,basis]);
  useLayoutEffect(() => {
    // Resolve the automatic day before the next interaction. A delayed effect
    // must not overwrite a subsequent switch back to the monthly view.
    if (autoDay && result && result.current.value !== target) {
      patch(old => old.autoDay && old.target === target ? {target:result.current.value} : null);
    }
  },[autoDay,result?.current.value,target]);
  const catalog = catalogResult || null;
  const products = options.view === 'products';
  const tracked = useMemo(() => result ? trackedProducts(result.products,catalog) : [],[result,catalog]);
  const focus = (products ? tracked : result?.products)?.find(group=>group.key===options.focus);
  const archive = options.fromProduct;
  useEffect(() => {
    if (!archive || !catalog || !result) return;
    const group = tracked.find(row => catalog.get(row.productKey)?.id === archive.id &&
      row.productKey === archive.skc.normalize('NFKC').trim().toUpperCase());
    patch({ fromProduct:null, focus:group?.key ?? null });
  }, [archive,catalog,tracked]);
  function selectStores(next) { patch({ ...reset, keys:next }); }
  function inspect(group, shop, line) { patch({ focus:group.key, focusShop:shop || null, focusLine:line || null }); }
  return <>
    <section className="mv-controls" aria-label="比较范围">
      <PeriodControls {...{periods, options, patch, result}}/>
      {result && <StoreChoices {...{result,options,selectStores}}/>}
    </section>
    {error ? <Panel><p role="alert">{error}</p><Button icon={RefreshCw} onClick={()=>setRetry(v=>v+1)}>重新读取</Button></Panel>
    : !result ? <Panel><span role="status">正在核对两期销售与利润…</span></Panel> : <>
      {catalogResult === null && <div className="mv-note">档案名称暂时无法读取，按编号展示。<button type="button" onClick={()=>setRetry(v=>v+1)}>重试</button></div>}
      {!result.comparable &&
        <MissingData {...{result, openChart, openProfit, patch, periods}}/>}
      {!!result.warnings.length && <div className="mv-note"><AlertCircle size={14}/>{result.warnings.join('。')}。</div>}
      {!products && result.comparable &&
        <MovementOverview {...{result,catalog,patch,options,selectStores,inspect}}/>}
      <MovementProducts {...{result,options,patch,catalog,inspect,products,openChart,tracked}}/>
      {focus && <ProductBreakdown key={focus.key} {...{workspaceId,ledgers,options,result,catalog,openProduct,openProfit,patch}}
        group={focus} onClose={()=>patch({focus:null,focusShop:null,focusLine:null})}/>}
    </>}
  </>;
}
