import { useCallback, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useSelectionRead } from '../components/SelectionReadState';
import { readSalesProfitAnalysis } from '../data/repositories/salesProfitAnalysisRepository';
import { canonicalPlatformSku } from '../domain/identifiers';
import { storeIdentity } from '../domain/manualCostOverride';
import PreciseAmount from '../components/PreciseAmount';
import { CostFraction, Exact } from '../domain/profitAmounts';

const empty = [];
const displayAmount = amount => '¥' + amount.toFixed(Math.max(2, amount.decimalPlaces()));
const money = value => {
  const exact = new Exact(value), rounded = exact.toDecimalPlaces(4);
  return displayAmount(rounded.isZero() && !exact.isZero() ? exact.toSignificantDigits(3) : rounded);
};

// All variants on this screen share each ledger read. Preserve the store on both sides
// of a reference profit calculation when the same SKU sells at different prices.
export function useProductSkuAccounting(workspaceId, historicalRows, params) {
  const scopeLedger = params.get('ledger'), requestedMode = params.get('mode');
  const storeList = JSON.stringify(params.getAll('store').map(storeIdentity));
  const ledgerIds = JSON.stringify(scopeLedger ? [scopeLedger] : [...new Set(historicalRows.flatMap(row => (row.currentPrices ?? []).map(price => price.ledgerId)).filter(Boolean))].sort());
  const scope = JSON.stringify([workspaceId,ledgerIds,requestedMode]);
  const read = useCallback(async () => {
    const ledgers = [];
    if (workspaceId) for (const ledgerId of JSON.parse(ledgerIds)) {
      const result = await readSalesProfitAnalysis({ workspaceId, ledgerId, daily:false, includeDispatch:false, requestedMode });
      ledgers.push([ledgerId, result]);
    }
    return { scope, ledgers };
  }, [scope, workspaceId, ledgerIds, requestedMode]);
  const state = useSelectionRead(read);
  const data = state.data?.scope === scope ? state.data : null;
  const bySku = useMemo(() => {
    const index = new Map(historicalRows.map(row => [row.canonicalPlatformSku, { prices:row.currentPrices ?? empty, costs:[] }]));
    const stores = JSON.parse(storeList);
    for (const [id,ledger] of data?.ledgers ?? []) {
      for (const [key,unit] of Object.entries(ledger.unitCosts)) {
        const [store,sku] = JSON.parse(key), item = index.get(sku);
        if (!item || (scopeLedger ? stores.length && !stores.includes(store) : !item.prices.some(price => price.ledgerId === id && storeIdentity(price.store) === store))) continue;
        item.costs.push({ ledgerId:id, store, unit:unit == null ? null : CostFraction.from(unit).decimal(), fraction:Array.isArray(unit) ? unit : undefined, rate:ledger.warehouseRate,
          period:ledger.period, mode:ledger.accountingMode, source:ledger.costSources?.[key] });
      }
    }
    return index;
  }, [historicalRows,data,scopeLedger,storeList]);
  return { bySku, loading:!data && state.status !== 'error', error:state.error, retry:state.retry };
}

export function CurrentSkuPrice({ prices = empty, loading, onConfirm, ownerStore }) {
  if (!prices.length) return <small>{loading ? '正在读取售价…' : '暂无台账售价'}</small>;
  return prices.map(price => <div className="catalog-accounting-value" key={price.ledgerId + ':' + price.store}>
    <strong title={price.value ?? undefined}>{price.status === 'ready' && price.value != null
      ? (price.confirmed ? '档案价 ' : '') + (price.settlementQuotes ? money(price.value) : displayAmount(new Exact(price.value)))
      : price.status === 'choose' ? '多价待核' : '暂无有效售价'}</strong>
    {price.settlementQuotes && price.status === 'ready' && !price.confirmed && <small>代采结算价</small>}
    {price.settlementQuotes?.length > 1 && (price.status === 'choose' || onConfirm) && price.settlementQuotes.map(quote => <div key={quote.priceExact} className="catalog-settlement">
      <span title={quote.priceExact}><b>{money(quote.priceExact)}</b><small>¥{quote.amountExact} ÷ {quote.quantityExact} 件</small></span>
      {!loading && onConfirm && storeIdentity(price.store) === storeIdentity(ownerStore)
        && <button type="button" className="inline-link" aria-label={'采用结算单价 ' + money(quote.priceExact) + ' 为档案售价'}
          title={quote.priceExact} disabled={price.confirmed && new Exact(price.value).eq(quote.priceExact)}
          onClick={() => onConfirm(quote.priceExact)}>{price.confirmed && new Exact(price.value).eq(quote.priceExact) ? '已采用' : '采用此价'}</button>}
    </div>)}
    <details className="sale-price-source"><summary>{price.store} 店 · {price.date || price.period}</summary>
      {price.settlementQuotes?.map(item => <small key={item.priceExact}>代采货款 ¥{item.amountExact} ÷ {item.quantityExact} 件{item.sourceRow != null && ' · 第 ' + item.sourceRow + ' 行'}</small>)}
      {price.candidates.map(candidate => <small key={candidate.priceExact}>¥{candidate.priceExact} · 月净销 {candidate.quantityExact ?? '待核'} 件</small>)}
      {price.sources.map((source,index) => <small key={index}>{source.sourceSheet || '台账'}{source.sourceRow != null && ' 第 ' + source.sourceRow + ' 行'}{source.sourceCount > 1 && ' 等 ' + source.sourceCount + ' 行'} · 批次 {source.batchId}</small>)}
    </details>
    {price.status === 'choose' && !price.settlementQuotes && <small>{price.candidates.map(candidate => '¥' + candidate.priceExact).join(' / ')}</small>}
  </div>);
}
function AppliedPrice({ cost, profitLink, linkState, skuLabel }) {
  const price = cost.unit == null ? '核算成本待补'
    : <PreciseAmount value={cost.unit} fraction={cost.fraction} />;
  if (!profitLink || !cost.ledgerId) return price;
  const hasDetails = cost.unit != null && new Exact(cost.unit).decimalPlaces() > 2;
  return <>
    {hasDetails && price}
    <Link className="catalog-profit-link" to={profitLink(cost)} state={linkState}
      aria-label={`查看 ${cost.store} 店 ${skuLabel} 的利润明细和采购记录`} title="查看月度利润明细和采购记录">
      {hasDetails ? ' 明细' : price}<span aria-hidden="true"> ›</span>
    </Link>
  </>;
}

export function AccountingCosts({ costs, reference, loading, profitLink, linkState, skuLabel }) {
  const adopted = reference.referenceKind === 'adopted_erp' ? reference.historical : null;
  const shared = adopted && costs.find(cost => cost.source === 'erp' && cost.mode === 'weighted'
    && cost.ledgerId === adopted.referenceLedgerId && cost.store === storeIdentity(adopted.referenceStore)
    && cost.unit != null && new Exact(cost.unit).eq(reference.historical?.referenceUnitCostExact ?? reference.unitCost));
  return <div className="catalog-cost-cell">
    {costs.map(cost => <div key={cost.ledgerId + ':' + cost.store} className="catalog-accounting-value">
      <strong title={cost.unit ?? undefined}>
        <AppliedPrice cost={cost} profitLink={profitLink} linkState={linkState} skuLabel={skuLabel} />
      </strong>
      <small>{cost.store} 店 · {cost.period}{cost.unit != null && ' · ' + (cost === shared ? reference.sourceLabel : cost.source === 'manual_override' ? '人工更正' : 'ERP')}</small>
    </div>)}
    {reference.unitCost != null && !shared && <div className={`catalog-accounting-value${costs.length ? ' catalog-extra-reference' : ''}`}><strong><PreciseAmount value={reference.historical?.referenceUnitCostExact ?? reference.unitCost} fraction={reference.historical?.referenceUnitCostFraction} label="参考单件成本" /></strong>
      <small>{adopted ? `${adopted.referenceStore} 店 · ${adopted.referencePeriod} · ${reference.sourceLabel}` : reference.sourceLabel + ' · 选品参考'}</small></div>}
    {reference.historical && reference.supplier && <small>当前 1688 报价 {money(reference.supplier.unitCost)}</small>}
    {!costs.length && reference.unitCost == null && <><strong>{loading ? '读取中' : '待补'}</strong>{!loading && <small>{({ not_checked:'尚未查询采购', incomplete:'采购证据尚未读齐', no_valid_purchase:'已读齐，无有效采购', mapping_conflict:'商品映射待核对' })[reference.erpPurchaseState] ?? '采购资料待补'}</small>}</>}
  </div>;
}
export function SkuUnitProfit({ prices = empty, costs = empty, reference }) {
  if (!prices.length || prices.every(price => price.status !== 'ready')) return <small>{prices.some(price => price.settlementQuotes?.length) ? '待确认结算价' : '待台账售价'}</small>;
  const rows = prices.filter(price => price.status === 'ready').flatMap(price => {
    const source = costs.find(cost => price.ledgerId === cost.ledgerId && storeIdentity(price.store) === cost.store);
    const adopted = reference?.referenceKind === 'adopted_erp' ? reference.historical : null;
    const inScope = !adopted || (price.ledgerId === adopted.referenceLedgerId && storeIdentity(price.store) === storeIdentity(adopted.referenceStore));
    const unit = source?.unit ?? (inScope ? adopted?.referenceUnitCostExact ?? reference?.unitCost : null);
    if (unit == null || source?.rate == null) return [];
    const basis = source.unit == null ? adopted?.referenceUnitCostFraction : source.fraction;
    const value = CostFraction.from(price.value).minus(basis ?? unit).minus(source.rate);
    return <div className="catalog-accounting-value" key={price.store}><strong className={value.n < 0n ? 'danger-text' : ''}><PreciseAmount value={value.decimal()} fraction={value.pair()} label="参考单件利润" /></strong><small>{price.store} 店 · 仓储 {money(source.rate)}{source.unit == null && ' · 选品参考'}</small></div>;
  });
  return rows.length ? rows : <small>待同店成本与费率</small>;
}
export function accountingForVariant(accounting, variant, ownerStore, manual) {
  const item = accounting.bySku.get(variant.platformSku?.trim() ? canonicalPlatformSku(variant.platformSku) : '');
  if (!item) return { prices:empty, costs:empty };
  if (!manual || variant.salePrice == null || String(variant.salePrice).trim() === '') return item;
  const prices = item.prices.map(price => {
    if (!price.settlementQuotes?.length || storeIdentity(price.store) !== storeIdentity(ownerStore)) return price;
    return { ...price, confirmed:true, status:'ready', value:variant.salePrice };
  });
  return { ...item, prices };
}
