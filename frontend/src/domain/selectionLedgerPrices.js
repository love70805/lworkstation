import Decimal from "decimal.js";
import { isProcurement } from "./procurementIdentity";
import { canonicalPlatformSku } from "./identifiers";
import { decimalSource, parseSalesAddedDate } from "./salesAnalytics";

const text = value => String(value ?? "").normalize("NFKC").trim();
const key = value => text(value).toUpperCase();
const Exact = Decimal.clone({ precision: 80 });
const isSale = row => !row.isDeduction && !/盘亏|扣款|罚款|违约/.test(row.movementType ?? "");

// Derive a price only for an intact, positive procurement bill with no
// recorded unit price. Preserve the ratio and the exact source coordinate.
function procurementQuote(row, batch, quantity) {
  if (!isProcurement(row) || !isProcurement(batch) || !text(row.platformSkc) || !text(row.store) || text(row.unitPriceRaw) || text(row.unitPrice)) return null;
  const amount = decimalSource(row.amountExact ?? row.amount, null);
  if (quantity == null || amount == null || !new Exact(quantity).isInteger() || !new Exact(quantity).gt(0) || !new Exact(amount).gt(0)) return null;
  const unit = new Exact(amount).div(quantity);
  if (!Number.isFinite(unit.toNumber()) || unit.toNumber() <= 0) return null;
  return { priceExact:unit.toFixed(), amountExact:amount, quantityExact:quantity, platformSkc:key(row.platformSkc),
    batchId:row.batchId, sourceSheet:row.sourceSheet ?? null, sourceRow:row.sourceRow ?? null };
}

function addQuote(scope, field, quote) {
  if (!quote) { scope[field] = null; return; }
  if (scope[field] === null) return;
  const offers = scope[field] ??= [];
  if (offers.length && offers[0].platformSkc !== quote.platformSkc) { scope[field] = null; return; }
  if (!offers.some(item => item.priceExact === quote.priceExact)) offers.push(quote);
}

// Read-only contract: latest normal business timestamp within one SKU/store/month.
// Only prices at that instant compete; ties use that price's month net units.
// Neither this projection nor its provenance changes ledger revenue/formal costs.
export function buildSelectionLedgerPriceIndex({ salesRows = [], importBatches = [], ledgers = [], workspaceId = null, compactEvidence = false } = {}) {
  const ledgerById = new Map(ledgers.filter(row => !workspaceId || row.workspaceId === workspaceId).map(row => [row.id, row]));
  const batches = new Map(importBatches.filter(row => row.status === "completed" && (!workspaceId || row.workspaceId === workspaceId)).map(row => [row.id, row]));
  const index = new Map(), seen = new Map();
  const addSource = (sources, source) => {
    if (!compactEvidence || !sources.length) sources.push(source);
    else sources[0].sourceCount = (sources[0].sourceCount ?? 1) + 1;
  };
  for (const row of salesRows) {
    const ledger = ledgerById.get(row.ledgerId), batch = batches.get(row.batchId);
    if (!ledger || !batch || batch.ledgerId !== row.ledgerId || key(batch.store) !== key(row.store) || !text(row.platformSku ?? row.sku) || !isSale(row) || workspaceId && row.workspaceId !== workspaceId) continue;
    const sku = canonicalPlatformSku(row.platformSku ?? row.sku);
    if (!index.has(sku)) index.set(sku, new Map());
    const scopeKey = JSON.stringify([row.ledgerId, key(row.store)]), scopes = index.get(sku);
    if (!scopes.has(scopeKey)) scopes.set(scopeKey, { ledgerId: row.ledgerId, period: ledger.period, store: row.store, latest: -Infinity, candidates: new Map(), totals: new Map(), uncertain: false, latestDate: "", dayCandidates: new Map(), uncertainTime: false, latestMissingPrice: false, missingSources: [], dayMissingPrice: false, dayMissingSources: [], uncertainQuantity: false });
    const scope = scopes.get(scopeKey);
    const price = decimalSource(row.unitPriceRaw ?? row.unitPrice, null), quantity = decimalSource(row.quantityExact ?? row.quantity ?? row.qty, null);
    const parsed = parseSalesAddedDate(row.sourceAddedAt || row.rawAddedAt || row.sourceAddedDate, { period: ledger.period });
    const timestamp = parsed.sourceAddedTimestamp;
    const coordinate = row.sourceRow != null ? JSON.stringify([row.ledgerId, batch.fileHash ?? batch.id, key(row.store), row.sourceSheet ?? "", row.sourceRow]) : row.id ? `id:${row.id}` : null;
    const quote = price === null ? procurementQuote(row, batch, quantity) : null;
    const content = JSON.stringify([sku, price, quantity, timestamp, row.movementType, quote?.amountExact, quote?.platformSkc]);
    if (coordinate && seen.has(coordinate)) {
      const previous = seen.get(coordinate);
      if (previous.content !== content) {
        previous.scope.uncertain = true;
        scope.uncertain = true;
      }
      continue;
    }
    if (coordinate) seen.set(coordinate, { content, scope });
    if (quantity === null) { scope.uncertain = true; continue; }
    if (/退货|退款|冲销/.test(row.movementType ?? "" ) && new Exact(quantity).gt(0)) { scope.uncertain = true; continue; }
    const validPrice = price !== null && new Exact(price).gte(0);
    const priceKey = validPrice ? new Exact(price).toFixed() : null;
    if (validPrice) scope.totals.set(priceKey, (scope.totals.get(priceKey) ?? new Exact(0)).plus(quantity));
    else scope.uncertainQuantity = true;
    // Returns can offset net units, but only normal positive sales establish the
    // latest instant. Missing prices at that instant must not revive old prices.
    if (new Exact(quantity).lte(0) || /退货|退款|冲销/.test(row.movementType ?? "")) continue;
    if (parsed.dateStatus !== "valid" || !Number.isFinite(timestamp)) { scope.uncertain = true; continue; }
    const precision = row.sourceTimePrecision || parsed.sourceTimePrecision;
    const source = { kind: "ledger", ledgerId: row.ledgerId, period: ledger.period, store: row.store, batchId: row.batchId, sourceSheet: row.sourceSheet ?? null, sourceRow: row.sourceRow ?? null, sourceAddedAt: parsed.sourceAddedAt, sourceTimePrecision: precision };
    if (parsed.sourceAddedDate > scope.latestDate) { scope.latestDate = parsed.sourceAddedDate; scope.dayCandidates.clear(); scope.uncertainTime = false; scope.dayMissingPrice = false; scope.dayMissingSources = []; delete scope.daySettlements; }
    if (parsed.sourceAddedDate === scope.latestDate) {
      if (validPrice) {
        if (!scope.dayCandidates.has(priceKey)) scope.dayCandidates.set(priceKey, []);
        addSource(scope.dayCandidates.get(priceKey), { ...source });
      } else { scope.dayMissingPrice = true; addQuote(scope,'daySettlements',quote); addSource(scope.dayMissingSources, { ...source }); }
      scope.uncertainTime ||= precision === "day";
    }
    if (timestamp < scope.latest) continue;
    if (timestamp > scope.latest) { scope.latest = timestamp; scope.candidates.clear(); scope.latestMissingPrice = false; scope.missingSources = []; delete scope.settlements; }
    if (!validPrice) { scope.latestMissingPrice = true; addQuote(scope,'settlements',quote); addSource(scope.missingSources, { ...source }); continue; }
    if (!scope.candidates.has(priceKey)) scope.candidates.set(priceKey, []);
    addSource(scope.candidates.get(priceKey), { ...source });
  }
  return index;
}

export function selectionLedgerPrice(index, platformSku, { ledgerId = null, store = null, expectedSkc } = {}) {
  let scopes = [...(index.get(canonicalPlatformSku(platformSku))?.values() ?? [])];
  if (ledgerId) scopes = scopes.filter(scope => scope.ledgerId === ledgerId);
  if (store && store !== "all") scopes = scopes.filter(scope => key(scope.store) === key(store));
  if (!scopes.length) return { status: "missing", value: null, candidates: [], sources: [] };
  const latestPeriod = scopes.map(scope => scope.period).sort().at(-1);
  scopes = scopes.filter(scope => scope.period === latestPeriod);
  if (scopes.length !== 1) return { status: "choose", reason: "ambiguous_store", value: null, period: latestPeriod, candidates: [], sources: scopes.map(({ ledgerId, period, store }) => ({ ledgerId, period, store })) };
  const scope = scopes[0];
  const timeUncertain = scope.uncertainTime && (scope.dayCandidates.size > 1 || scope.dayMissingPrice);
  const candidates = [...(timeUncertain ? scope.dayCandidates : scope.candidates)].map(([price, sources]) => ({ value: Number(price), priceExact: price, quantityExact: scope.totals.get(price)?.toFixed?.() ?? scope.totals.get(price) ?? null, sources }));
  const sources = [...candidates.flatMap(candidate => candidate.sources), ...(timeUncertain ? scope.dayMissingSources : scope.missingSources)];
  const base = { kind: "ledger", period: scope.period, store: scope.store, ledgerId: scope.ledgerId, sourceAddedAt: sources[0]?.sourceAddedAt ?? null, candidates, sources };
  if (!candidates.length) {
    const offers = scope.uncertain ? null : timeUncertain ? scope.daySettlements : scope.settlements;
    if (!offers?.length || expectedSkc !== undefined && key(expectedSkc) !== offers[0].platformSkc) {
      return { ...base, status:"missing", value:null };
    }
    // Never break a settlement tie by volume, average, or import order.
    const basis = { ...base, basis:'procurement', settlementQuotes:offers };
    return offers.length === 1 ? { ...basis, status:'ready', value:Number(offers[0].priceExact) }
      : { ...basis, status:'choose', reason:'ambiguous_settlement', value:null };
  }
  const invalidNet = candidates.some(candidate => new Exact(candidate.quantityExact ?? 0).lt(0));
  if (candidates.length === 1 && !scope.uncertain && !invalidNet && !scope.latestMissingPrice && !timeUncertain) return { ...base, status: "ready", value: candidates[0].value };
  const ranked = [...candidates].sort((a, b) => new Exact(b.quantityExact ?? 0).cmp(a.quantityExact ?? 0));
  const uniqueWinner = !scope.uncertain && !scope.uncertainQuantity && !scope.latestMissingPrice && !invalidNet && !timeUncertain && ranked.length > 1 && new Exact(ranked[0].quantityExact).gt(ranked[1].quantityExact);
  return { ...base, status: uniqueWinner ? "ready" : "choose", reason: uniqueWinner ? "net_quantity" : timeUncertain ? "missing_time" : scope.latestMissingPrice ? "missing_latest_price" : "ambiguous_price", value: uniqueWinner ? ranked[0].value : null };
}

// Show stores in the SKU's latest month, plus the owning store's latest sale
// when it falls in an earlier month. Keep one price decision per store.
export function currentSkuPrices(index, sku, ownerStore, expectedSkc) {
  const scopes = [...(index.get(sku)?.values() ?? [])];
  const period = scopes.reduce((latest, item) => item.period > latest ? item.period : latest, '');
  const stores = new Map(scopes.filter(item => item.period === period || key(item.store) === key(ownerStore))
    .map(item => [key(item.store), item.store]));
  return [...stores.values()].map(store => {
    const result = selectionLedgerPrice(index, sku, { store, expectedSkc });
    const candidates = result.candidates.map(({ priceExact, quantityExact }) => ({ priceExact, quantityExact }));
    const winner = result.status === 'ready' ? candidates.reduce((best, item) => !best || new Exact(item.quantityExact ?? 0).gt(best.quantityExact ?? 0) ? item : best, null) : null;
    return { ledgerId:result.ledgerId ?? null, period:result.period, store:result.store ?? store, status:result.status, value:result.status === 'ready' && result.basis === 'procurement' ? result.settlementQuotes[0].priceExact : winner?.priceExact ?? null, date:result.sourceAddedAt?.slice(0,10),
      candidates, ...(result.settlementQuotes && {basis:result.basis,settlementQuotes:result.settlementQuotes}), sources:result.sources.map(({ sourceSheet, sourceRow, batchId, sourceCount }) => ({ sourceSheet,sourceRow,batchId,sourceCount })) };
  }).sort((a,b) => a.store.localeCompare(b.store,'zh-CN'));
}
