import Dexie from 'dexie';
import { beginLedgerChanges, captureLedgerChanges, finishLedgerChanges, trendLedgerRevision } from './ledgerTrendRevisions';

// Disposable sidecar only: the business database schema and backups stay intact.
export const derivedCacheDb = new Dexie('shopeers-derived-cache-v1');
derivedCacheDb.version(1).stores({ entries: 'key,createdAt', revisions: 'key' });
// Eviction reads only tiny metadata; scanning stored fact values after every
// product save would otherwise reintroduce a large structured-clone pause.
derivedCacheDb.version(2).stores({ metadata: 'key,createdAt' }).upgrade(tx => tx.table('entries').clear());
const REVISION_KEY = 'shopeers-derived-source-revision-v1';
const SELECTION_FACTS_REVISION_KEY = 'shopeers-selection-facts-revision-v1';
let volatileRevision = crypto.randomUUID();
let volatileFactsRevision = crypto.randomUUID();
let durable = true;
let sourceClockAvailable = true, factsClockAvailable = true;
const failedTableClocks = new Set();
const memory = new Map();
const pending = new Map();
const memoryReaders = new Map();
const memoryBytes = new Map();
const MAX_MEMORY_ROWS = 600000;
const MAX_CACHE_ENTRIES = 24;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
// A multi-month overview creates several results per ledger. Within the
// existing heap limits, retain a bounded share of inputs used on other pages.
// No extra copy, disk write or change to revision/invalidation semantics.
const sharedInputs = new Set();
const MAX_SHARED_INPUTS = MAX_CACHE_ENTRIES / 2;
const MAX_SHARED_BYTES = 12 * 1024 * 1024;
const recentSummaries = new Set();
const MAX_SUMMARY_INPUTS = 8;
// Keep two comparisons (current and prior) through a long chart read.
// Both the entry count and byte ceiling still come out of the shared pool.
const recentComparisons = new Set();
const MAX_COMPARISON_INPUTS = 4;
const MAX_SUMMARY_BYTES = MAX_SHARED_BYTES / 3;
const MAX_NAVIGATION_ENTRIES = 4;
const MAX_NAVIGATION_BYTES = 512 * 1024;
const tableReaders = new Map();
const tablesChangedInTransaction = new WeakMap();
const inboxTokens = new Map();
let inboxGeneration = 0, inboxSequence = 0, observedInboxClock;
function syncInboxClock() {
  const clock = tableRevisionReader('erpCostInbox')();
  if (!clock || observedInboxClock !== clock) {
    inboxTokens.clear(); inboxGeneration++; observedInboxClock = clock;
  }
  return clock;
}
// Volatile read-only hints. A different window, reset, range delete or missing
// clock discards all row hints. Normal local edits invalidate only their keys.
export function inboxRowVersion(id) {
  return syncInboxClock() ? inboxGeneration + '/' + (inboxTokens.get(id) ?? 0) : null;
}
let observedCostClock, existingCostGeneration = 0;
// Native add cannot replace an existing primary key. A put, delete, abort of
// such an edit, external change or unavailable clock invalidates all hints.
export function existingCostRowVersion() {
  const value = tableRevisionReader('erpCostRows')();
  if (!value || value !== observedCostClock) {
    existingCostGeneration++;
    observedCostClock = value;
  }
  return value ? existingCostGeneration : null;
}
function markInboxKeys(keys) {
  if (!keys || keys.some(key => typeof key !== 'string') || keys.length + inboxTokens.size > 1024) {
    inboxTokens.clear(); inboxGeneration++;
  } else for (const id of keys) inboxTokens.set(id, ++inboxSequence);
}
export function transactionChangedTable(transaction, names) {
  const changed = tablesChangedInTransaction.get(transaction?.idbtrans);
  return names.some(name => changed?.has(name));
}
const memoryNamespaces = new Map();

// These clocks serve disposable read caches only. A table edit, including an
// equal-count update or an aborted transaction, must invalidate its old values.
export function tableRevisionReader(table) {
  if (!tableReaders.has(table)) tableReaders.set(table, () => {
    if (failedTableClocks.has(table)) return null;
    try {
      const key = `shopeers-table-source-revision-v1:${table}`;
      let value = localStorage.getItem(key);
      if (!value) { value = crypto.randomUUID(); localStorage.setItem(key, value); }
      return value;
    } catch { return null; } // Without a shared clock, read the source directly.
  });
  return tableReaders.get(table);
}
function invalidateTableRevision(table, notify = false) {
  const value = crypto.randomUUID();
  try { localStorage.setItem(`shopeers-table-source-revision-v1:${table}`, value); failedTableClocks.delete(table); }
  catch { failedTableClocks.add(table); }
  const reader = tableReaders.get(table);
  if (reader) clearMemoryFor(reader);
  if (notify) Dexie.ignoreTransaction(() => derivedCacheDb.revisions.put({ key: `table:${table}`, revision: value })).catch(async () => {
    try { await derivedCacheDb.entries.clear(); await derivedCacheDb.revisions.put({ key: `table:${table}`, revision: value }); }
    catch { /* Business primary-key counts retain value-change observation. */ }
  });
  return value;
}

export function ledgerTableRevision(table, ledgerId) {
  return trendLedgerRevision(table, ledgerId, tableRevisionReader(table)()) ?? sourceRevision();
}

export function sourceRevision() {
  if (!sourceClockAvailable) return volatileRevision;
  try {
    let revision = localStorage.getItem(REVISION_KEY);
    if (!revision) { revision = crypto.randomUUID(); localStorage.setItem(REVISION_KEY, revision); }
    return revision;
  } catch { sourceClockAvailable = false; durable = false; return volatileRevision; }
}
// Only these catalog-only tables are independent of immutable ledger facts.
// Everything else (including settings/context, all finance and future tables)
// conservatively changes the facts version. Counts/timestamps are never keys.
const CATALOG_ONLY_TABLES = new Set(['products', 'platformSkus', 'supplierOffers', 'captures', 'auditEvents']);
export function selectionFactsRevision() {
  if (!factsClockAvailable) return volatileFactsRevision;
  try {
    let revision = localStorage.getItem(SELECTION_FACTS_REVISION_KEY);
    if (!revision) { revision = crypto.randomUUID(); localStorage.setItem(SELECTION_FACTS_REVISION_KEY, revision); }
    return revision;
  } catch { factsClockAvailable = false; durable = false; return volatileFactsRevision; }
}
// Reusable summaries share the same budget as the sales columns. A six-month
// history can read more shards than there are protected slots and evict both
// comparison months. The preferred sets and sales columns all count toward
// the same shared entry and byte limits.
function trimInputs(inputs, count, limit, preferred) {
  let bytes = 0;
  for (const input of inputs) bytes += memoryBytes.get(input);
  for (const input of inputs) {
    if (inputs.size <= count && bytes <= limit) break;
    if (preferred?.has(input)) continue;
    inputs.delete(input);
    bytes -= memoryBytes.get(input);
  }
}
function preferSharedInput(key, kind) {
  if (memoryBytes.get(key) > MAX_SHARED_BYTES) return;
  if (kind === 'summary' && memoryBytes.get(key) <= MAX_SUMMARY_BYTES) {
    recentSummaries.delete(key);
    recentSummaries.add(key);
    trimInputs(recentSummaries, MAX_SUMMARY_INPUTS, MAX_SUMMARY_BYTES);
  }
  if (kind === 'comparison' && memoryBytes.get(key) <= MAX_SUMMARY_BYTES) {
    recentComparisons.delete(key);
    recentComparisons.add(key);
    trimInputs(recentComparisons, MAX_COMPARISON_INPUTS, MAX_SUMMARY_BYTES);
  }
  sharedInputs.delete(key);
  sharedInputs.add(key);
  trimInputs(sharedInputs, MAX_SHARED_INPUTS, MAX_SHARED_BYTES, new Set([...recentSummaries, ...recentComparisons]));
}
function oldestDisposableKey() {
  for (const key of memory.keys()) if (!sharedInputs.has(key)) return key;
  return memory.keys().next().value;
}
function removeMemory(key) { recentComparisons.delete(key); recentSummaries.delete(key); sharedInputs.delete(key); memory.delete(key); memoryReaders.delete(key); memoryBytes.delete(key); memoryNamespaces.delete(key); }
function clearMemoryFor(reader) {
  for (const [key, entryReader] of memoryReaders) if (entryReader === reader) removeMemory(key);
}
function invalidateSelectionFacts() {
  volatileFactsRevision = crypto.randomUUID();
  try { localStorage.setItem(SELECTION_FACTS_REVISION_KEY, volatileFactsRevision); factsClockAvailable = true; }
  catch { factsClockAvailable = false; }
  durable = sourceClockAvailable && factsClockAvailable;
  clearMemoryFor(selectionFactsRevision);
}
export function invalidateDerivedCache(notify = true, tables = null) {
  // Explicit recovery/reset invalidates every registered table cache. Ordinary
  // mutations pass [] and invalidate their own table separately below.
  if (tables === null) for (const table of tableReaders.keys()) invalidateTableRevision(table, notify);
  volatileRevision = crypto.randomUUID();
  try { localStorage.setItem(REVISION_KEY, volatileRevision); sourceClockAvailable = true; }
  catch { sourceClockAvailable = false; }
  durable = sourceClockAvailable && factsClockAvailable;
  clearMemoryFor(sourceRevision);
  // A cheap observable value makes every live-query consumer rerun for value
  // edits, which an IndexedDB count() dependency alone does not observe.
  if (notify) Dexie.ignoreTransaction(() => derivedCacheDb.revisions.put({ key: 'source', revision: volatileRevision })).catch(async () => {
    // Recover quota pressure by sacrificing only disposable results.
    try { await derivedCacheDb.entries.clear(); await derivedCacheDb.revisions.put({ key: 'source', revision: sourceRevision() }); } catch { /* unavailable cache */ }
  });
  return volatileRevision;
}
export async function observeSourceRevision() {
  try { await Dexie.ignoreTransaction(() => derivedCacheDb.revisions.get('source')); return true; }
  catch { return false; }
}
export async function observeTableRevision(table) {
  try { await Dexie.ignoreTransaction(() => derivedCacheDb.revisions.get(`table:${table}`)); }
  catch { /* Business primary-key counts are the independent fallback. */ }
}
export class StaleDerivedResultError extends Error {
  constructor() { super('来源数据已变化，正在重新读取。'); this.name = 'StaleDerivedResultError'; }
}
export function assertSourceRevision(revision, revisionReader = sourceRevision) {
  if (revision !== revisionReader()) throw new StaleDerivedResultError();
}

// A write promise can settle just before the native transaction's complete
// event rotates the revision. Retry a coherent read after that event, while
// retaining a hard bound if another writer keeps changing the source.
export async function retrySourceRead(read) {
  for (let attempt = 0; ; attempt++) {
    try { return await read(); }
    catch (error) {
      if (!(error instanceof StaleDerivedResultError) || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
}

export function installDerivedInvalidation(database) {
  const observed = new WeakSet();
  const factsObserved = new WeakSet();
  const tablesObserved = tablesChangedInTransaction;
  const inboxChanges = new WeakMap();
  const costReplacements = new WeakSet();
  database.use({ stack: 'dbcore', name: 'derived-cache-revision', create(down) {
    return { ...down, table(name) {
      const table = down.table(name);
      return { ...table, mutate(request) {
        if (name === 'erpCostRows') {
          existingCostRowVersion();
          if (request.type !== 'add') {
            existingCostGeneration++;
            costReplacements.add(request.trans);
          }
        }
        if (name === 'erpCostInbox') {
          syncInboxClock();
          const keys = request.type === 'deleteRange' ? null : request.keys ?? request.values?.map(row => row.id);
          markInboxKeys(keys);
          let changes = inboxChanges.get(request.trans);
          if (!changes) { changes = { keys: new Set() }; inboxChanges.set(request.trans, changes); }
          if (!keys || keys.length > 1024) changes.keys = null;
          else if (changes.keys) for (const key of keys) changes.keys.add(key);
        }
        let changedTables = tablesObserved.get(request.trans);
        if (!changedTables) { changedTables = new Map(); tablesObserved.set(request.trans, changedTables); }
        if (!changedTables.has(name)) {
          const changes = beginLedgerChanges(name, tableRevisionReader(name)());
          changedTables.set(name, changes);
          const pending = invalidateTableRevision(name);
          if (changes) changes.pending = pending;
          if (name === 'erpCostInbox') observedInboxClock = tableRevisionReader(name)();
          if (name === 'erpCostRows') observedCostClock = tableRevisionReader(name)();
          const finish = () => {
            if (name === 'erpCostInbox') syncInboxClock();
            if (name === 'erpCostRows') existingCostRowVersion();
            const prior = changes && tableRevisionReader(name)();
            const next = invalidateTableRevision(name, true);
            finishLedgerChanges(name, changes, prior, next);
            if (name === 'erpCostRows') {
              observedCostClock = tableRevisionReader(name)();
              if (costReplacements.has(request.trans)) existingCostGeneration++;
            }
            if (name === 'erpCostInbox') {
              observedInboxClock = tableRevisionReader(name)();
              const keys = inboxChanges.get(request.trans)?.keys;
              markInboxKeys(keys ? [...keys] : null);
            }
          };
          request.trans.addEventListener('complete', finish);
          request.trans.addEventListener('abort', finish);
        }
        // Separate transaction tracking matters when a transaction writes a
        // catalog row first and a financial/context table later.
        if (!CATALOG_ONLY_TABLES.has(name) && !factsObserved.has(request.trans)) {
          factsObserved.add(request.trans);
          invalidateSelectionFacts();
          request.trans.addEventListener('complete', invalidateSelectionFacts);
          request.trans.addEventListener('abort', invalidateSelectionFacts);
        }
        if (!observed.has(request.trans)) {
          observed.add(request.trans);
          // Before writing prevents crash reuse; after commit prevents a reader
          // during the transaction from publishing pre-commit rows as current.
          invalidateDerivedCache(false, []);
          request.trans.addEventListener('complete', () => invalidateDerivedCache(true, []));
          request.trans.addEventListener('abort', () => invalidateDerivedCache(true, []));
        }
        const owners = captureLedgerChanges(table, request, changedTables.get(name));
        const mutation = table.mutate(request);
        return owners ? Promise.all([mutation, owners]).then(([result]) => result) : mutation;
      } };
    } };
  } });
}

export function clearDerivedMemory() { recentComparisons.clear(); recentSummaries.clear(); sharedInputs.clear(); memory.clear(); memoryReaders.clear(); memoryBytes.clear(); memoryNamespaces.clear(); pending.clear(); }

function readPersistedEntry(key) {
  // Cache insertions/evictions are not business changes. Observing these reads
  // makes a large live summary invalidate itself before it can ever publish.
  // Source revision and source-table reads remain in the caller's live query.
  return new Promise((resolve, reject) => {
    setTimeout(() => { derivedCacheDb.entries.get(key).then(resolve, reject); }, 0);
  });
}

function persistEntry(entry, revision, revisionReader) {
  // A native timer starts a separate task outside Dexie's liveQuery scope.
  // ignoreTransaction only detaches transactions, not the read-only querier.
  // Keep this boundary specific to the disposable sidecar; source reads and
  // computation remain in the original observable, read-only context.
  return new Promise((resolve, reject) => {
    setTimeout(async () => {
      try {
        await derivedCacheDb.transaction('rw', derivedCacheDb.entries, derivedCacheDb.metadata, async () => {
          assertSourceRevision(revision, revisionReader);
          await derivedCacheDb.entries.put(entry);
          await derivedCacheDb.metadata.put({ key: entry.key, bytes: entry.bytes, createdAt: entry.createdAt,
            namespace: entry.namespace, navigation: entry.navigation });
          const entries = await derivedCacheDb.metadata.orderBy('createdAt').reverse().toArray();
          // A single inbox recovery can insert a dozen short-lived results.
          // Keep a bounded set of recent chart results ahead of those entries.
          // Both groups still share the original count and byte limits.
          const charts = new Set();
          const chartCounts = { sales: 0, profit: 0 };
          let chartBytes = 0;
          for (const item of entries) {
            // Sales and priced summaries are separate entries for each month.
            if (charts.size >= MAX_SHARED_INPUTS) break;
            const [formula] = JSON.parse(item.key);
            if (typeof formula !== 'string') continue;
            const kind = formula.startsWith('daily-sales@') ? 'sales' : formula.endsWith(':monthly-trend') ? 'profit' : null;
            if (!kind || chartCounts[kind] >= MAX_SHARED_INPUTS / 2 || chartBytes + item.bytes > MAX_SHARED_BYTES) continue;
            chartCounts[kind]++;
            charts.add(item.key);
            chartBytes += item.bytes;
          }
          // Reserve at most four compact final views within the same count and
          // byte limits. A single multi-month read creates dozens of temporary
          // entries and would otherwise evict the page the user just left.
          const preferred = new Set(charts);
          for (const item of entries.filter(item => item.navigation && item.bytes <= MAX_NAVIGATION_BYTES)
            .slice(0, MAX_NAVIGATION_ENTRIES)) preferred.add(item.key);
          entries.sort((a, b) => Number(preferred.has(b.key)) - Number(preferred.has(a.key)));
          let size = 0, count = 0;
          const expired = entries.filter(item => {
            // Superseded final projections must not crowd out unchanged ledger
            // facts after several catalog saves. Metadata is at most 24 rows.
            const namespace = item.namespace ?? JSON.stringify(JSON.parse(item.key).slice(0, 2));
            if (namespace === entry.namespace && item.key !== entry.key) return true;
            size += item.bytes;
            return count++ >= MAX_CACHE_ENTRIES || size > MAX_CACHE_BYTES;
          });
          await derivedCacheDb.entries.bulkDelete(expired.map(item => item.key));
          await derivedCacheDb.metadata.bulkDelete(expired.map(item => item.key));
          assertSourceRevision(revision, revisionReader);
        });
        resolve();
      } catch (error) { reject(error); }
    }, 0);
  });
}

// Touch hot inputs on reads as well as writes. Otherwise a background scan
// can evict the very sales columns needed by the next stage of a comparison.
function touchMemory(key, sharedInput) {
  const value = memory.get(key);
  memory.delete(key);
  memory.set(key, value);
  if (sharedInput) preferSharedInput(key, sharedInput);
  return value;
}

// A narrower view can project a fully versioned superset already in memory.
// Never load another entry from disk or share uncommitted transaction data.
export function peekDerived({ scope, formula, revisionReader, revision, sharedInput }) {
  if (Dexie.currentTransaction) return;
  assertSourceRevision(revision, revisionReader);
  const key = JSON.stringify([formula, scope, revision]);
  if (memory.has(key)) return touchMemory(key, sharedInput);
}

export async function cachedDerived({ scope, formula, revisionReader = sourceRevision, revision = revisionReader(), compute, persist = true, navigation = false, sharedInput = false, boundedMemory = false, measure = derivedValueBytes, onStatus = () => {} }) {
  assertSourceRevision(revision, revisionReader);
  const key = JSON.stringify([formula, scope, revision]);
  if (memory.has(key)) {
    const value = touchMemory(key, sharedInput);
    onStatus('ready');
    return value;
  }
  onStatus('reading');
  if (pending.has(key)) { const value = await pending.get(key); assertSourceRevision(revision, revisionReader); onStatus('ready'); return value; }
  const task = (async () => {
    let value, memorySize;
    if (persist && durable) {
      try { value = (await readPersistedEntry(key))?.value; } catch { /* cache is optional */ }
    }
    assertSourceRevision(revision, revisionReader);
    if (value === undefined) {
      onStatus('recalculating');
      value = await compute();
      assertSourceRevision(revision, revisionReader);
      memorySize = await measure(value);
      if (persist && durable) {
        try {
          if (memorySize <= MAX_ENTRY_BYTES) await persistEntry({ key, namespace: JSON.stringify([formula, scope]), value, bytes: memorySize, createdAt: Date.now(), navigation }, revision, revisionReader);
        } catch { /* quota/private mode must not block a correct calculation */ }
      }
    }
    assertSourceRevision(revision, revisionReader);
    // Every revision reader shares the same heap budget. A small number of
    // rows can still contain hundreds of megabytes of purchase evidence.
    memorySize ??= await measure(value);
    assertSourceRevision(revision, revisionReader);
    if (memorySize <= MAX_ENTRY_BYTES) {
      const namespace = JSON.stringify([formula, scope]);
      for (const [prior, existing] of memoryNamespaces) if (existing === namespace && prior !== key) removeMemory(prior);
      memory.set(key, value);
      memoryNamespaces.set(key, namespace);
      memoryReaders.set(key, revisionReader);
      memoryBytes.set(key, memorySize);
      if (sharedInput) preferSharedInput(key, sharedInput);
    }
    const rowCount = () => [...memory.values()].reduce((count, item) => count + (Array.isArray(item) ? item.length : item?.rows?.length ?? item?.computedReferenceRows?.length ?? 0), 0);
    while (memory.size > MAX_CACHE_ENTRIES || rowCount() > MAX_MEMORY_ROWS
      || [...memoryBytes.values()].reduce((sum, bytes) => sum + bytes, 0) > MAX_CACHE_BYTES) removeMemory(oldestDisposableKey());
    return value;
  })();
  pending.set(key, task);
  try { const value = await task; onStatus('ready'); return value; }
  catch (error) { onStatus('failed'); throw error; }
  finally { pending.delete(key); }
}

export function derivedValueBytes(value, limit = MAX_ENTRY_BYTES) {
  // Conservative retained-size estimate, not another serialized copy of the
  // evidence. Stop as soon as the entry cannot fit. Iterators bound traversal
  // memory even for large arrays, Maps and Sets; shared objects count once.
  let bytes = 0;
  const seen = new WeakSet(), iterators = [[value][Symbol.iterator]()];
  while (iterators.length && bytes <= limit) {
    const next = iterators.at(-1).next();
    if (next.done) { iterators.pop(); continue; }
    const item = next.value;
    if (typeof item === 'string') { bytes += 24 + item.length * 2; continue; }
    if (item == null || typeof item !== 'object') { bytes += 8; continue; }
    if (seen.has(item)) { bytes += 8; continue; }
    seen.add(item); bytes += 64;
    if (ArrayBuffer.isView(item)) bytes += item.byteLength;
    else if (item instanceof ArrayBuffer) bytes += item.byteLength;
    else if (item instanceof Map) iterators.push((function* () { for (const [key, entry] of item) { bytes += 32; yield key; yield entry; } })());
    else if (item instanceof Set || Array.isArray(item)) iterators.push(item.values());
    else iterators.push((function* () { for (const key of Object.keys(item)) { bytes += 24 + key.length * 2; yield item[key]; } })());
  }
  return bytes;
}

export async function cooperativeDerivedValueBytes(value) {
  if (!Array.isArray(value) || value.length <= 1000) return derivedValueBytes(value);
  let bytes = 0;
  for (let offset = 0; offset < value.length && bytes <= MAX_ENTRY_BYTES; offset += 500) {
    // Per-chunk overhead is a conservative bound, never an understated budget.
    bytes += derivedValueBytes(value.slice(offset, offset + 500), MAX_ENTRY_BYTES - bytes);
    const pause = new Promise(resolve => setTimeout(resolve, 0));
    await (Dexie.currentTransaction ? Dexie.waitFor(pause) : pause);
  }
  return bytes;
}
