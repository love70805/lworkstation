import Dexie from 'dexie';
import { db } from '../db/clientDatabase';
import { cachedDerived, observeTableRevision, ledgerTableRevision } from '../db/derivedCache';
import { packPageSales } from '../../domain/ledgerPageSales';
import { capturePageSaleIdentities } from './saleIdentityProjection';

export async function readPageSaleChunks(workspaceId, ledgerId, { parent, cache = true, visitShard } = {}) {
  const ledger = parent ?? await db.ledgers.get(ledgerId);
  if (!ledger || ledger.id !== ledgerId || ledger.workspaceId !== workspaceId) throw new Error('账本不属于当前工作区。');
  await Promise.all([db.salesRows.count(), observeTableRevision('salesRows')]);
  const readRevision = () => ledgerTableRevision('salesRows', ledgerId);
  const revision = readRevision();
  const identities = capturePageSaleIdentities(ledger);
  const read = (formula, scope, compute, { persist = false, sharedInput = false } = {}) => !cache || Dexie.currentTransaction ? compute() :
    cachedDerived({ formula, scope: [workspaceId, ledgerId, ...scope], revisionReader: readRevision, revision, compute, persist, sharedInput });
  const keys = await read('page-sales-keys@1', [], () => db.salesRows.where('ledgerId').equals(ledgerId).primaryKeys());
  const chunks = [];
  for (let offset = 0; offset < keys.length; offset += 12000) {
    const shard = await read('page-sales-columns@2', [offset], async () => {
      const parts = [];
      const end = Math.min(offset + 12000, keys.length);
      const readChunk = start => {
        const ids = keys.slice(start, start + 1000), first = ids[0], last = ids.at(-1);
        return ids.length >= 64 && typeof first === 'number' && typeof last === 'number' && last - first === ids.length - 1
          ? db.salesRows.where(':id').between(first, last, true, true).toArray()
          : db.salesRows.bulkGet(ids);
      };
      // Overlap two bounded reads, then project in ledger order even if the
      // second request resolves first. Never keep a whole large ledger in RAM.
      for (let i = offset; i < end; i += 2000) {
        const pending = [readChunk(i)];
        if (i + 1000 < end) pending.push(readChunk(i + 1000));
        const chunks = await Promise.all(pending);
        for (const [index, rows] of chunks.entries()) {
          const owned = rows.filter(row => row?.ledgerId === ledgerId);
          identities?.chunk(i + index * 1000, owned);
          parts.push(packPageSales(owned, workspaceId));
        }
      }
      return parts;
    }, { persist: keys.length > 2048, sharedInput: true });
    if (visitShard) visitShard(shard);
    else chunks.push(...shard);
  }
  identities?.finish(keys.length);
  return chunks;
}
