import { db } from '../db/clientDatabase';
import { getActiveMemberContext } from './selectionRepository';
import { createSalesSourceCoverage, salesSourceDateEvidence } from '../../domain/selectionSalesLabels';
import { isProcurement } from '../../domain/procurementIdentity';
import { hasSourceDigest } from './ledgerSourceFileRepository';
import { forEachLedgerChunk } from './ledgerReadCache';

const key = value => String(value ?? '').normalize('NFKC').trim().toUpperCase();
async function candidates(ledger, confirmingBatchId) {
  const batches = await db.importBatches.where('ledgerId').equals(ledger.id).toArray();
  const byBatch = new Map(), storeCounts = new Map();
  const confirmationRows = [];
  await forEachLedgerChunk(db.salesRows, ledger.id, 2000, row => {
    if (row.workspaceId && row.workspaceId !== ledger.workspaceId) return;
    let scope = byBatch.get(row.batchId);
    if (!scope) { scope = { count: 0, stores: new Set() }; byBatch.set(row.batchId, scope); }
    scope.count++;
    scope.stores.add(key(row.store));
    if (confirmingBatchId && row.batchId === confirmingBatchId) confirmationRows.push(row);
    if (!isProcurement(row)) storeCounts.set(key(row.store), (storeCounts.get(key(row.store)) ?? 0) + 1);
  });
  return batches.filter(batch => batch.status === 'completed' && (!batch.workspaceId || batch.workspaceId === ledger.workspaceId) &&
    (!batch.period || batch.period === ledger.period)).map(batch => {
    const scope = byBatch.get(batch.id);
    const activeCount = scope?.count ?? 0;
    const productFiltered = ['supplierNumbers', 'platformSkcs', 'platformSkus', 'skcs', 'skus'].some(field => Array.isArray(batch.filterOptions?.[field]) && batch.filterOptions[field].length > 0);
    return { batch, activeCount, confirmationRows, eligible: !isProcurement(batch) && Boolean(key(batch.store)) && batch.workspaceId === ledger.workspaceId && batch.period === ledger.period &&
      batch.sourceCoverage?.scope !== 'full_month' && !(batch.errorCount > 0) && !productFiltered && activeCount > 0 &&
      batch.validRowCount === activeCount && activeCount === storeCounts.get(key(batch.store)) && scope.stores.size === 1 && scope.stores.has(key(batch.store)) };
  });
}
export async function listLedgerSalesSources(ledgerId) {
  return db.transaction('r', db.settings, db.ledgers, db.importBatches, db.salesRows, db.ledgerSourceFiles, async () => {
    const member = await getActiveMemberContext();
    const ledger = await db.ledgers.get(ledgerId);
    if (!ledger || ledger.workspaceId !== member.workspaceId) return [];
    const fileKeys = await db.ledgerSourceFiles.where('ledgerId').equals(ledgerId).primaryKeys();
    const hashes = new Set(fileKeys.map(([, hash]) => hash));
    const canWrite = ['admin','finance'].includes(member.role);
    return (await candidates(ledger)).map(({ batch, activeCount, eligible }) => ({
      id: batch.id, fileName: batch.fileName, store: batch.store, period: ledger.period, rowCount: batch.validRowCount ?? null,
      activeCount, createdAt: batch.createdAt, coverage: batch.sourceCoverage,
      procurement: isProcurement(batch), eligible: canWrite && eligible, hasOriginal: hasSourceDigest(batch.fileHash) && hashes.has(batch.fileHash.toLowerCase()),
      canAttach: canWrite && hasSourceDigest(batch.fileHash), missingDigest: !hasSourceDigest(batch.fileHash),
    })).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(a.fileName).localeCompare(String(b.fileName)));
  });
}
// Explicit metadata confirmation; financial rows and reports are immutable here.
export async function confirmSalesSourceCoverage({ ledgerId, batchId, confirmed = false }) {
  if (!confirmed) throw new Error('请先确认此文件包含该店整月完整台账。');
  return db.transaction('rw', db.settings, db.ledgers, db.importBatches, db.salesRows, db.auditEvents, async () => {
    const member = await getActiveMemberContext();
    const ledger = await db.ledgers.get(ledgerId);
    if (!ledger || ledger.workspaceId !== member.workspaceId || !['admin', 'finance'].includes(member.role)) throw new Error('当前成员无此账本的确认权限。');
    const entry = (await candidates(ledger, batchId)).find(item => item.batch.id === batchId && item.eligible);
    if (!entry || entry.batch.workspaceId !== member.workspaceId || entry.batch.period !== ledger.period) throw new Error('来源已变化或存在分组重导残留，请重新导入本店完整月台账。');
    const sourceCoverage = createSalesSourceCoverage({ period: ledger.period, storeName: entry.batch.store, declarationSource: 'manual' });
    const now = new Date().toISOString();
    await db.importBatches.update(batchId, { sourceCoverage, dateEvidence: salesSourceDateEvidence(entry.confirmationRows, { period: ledger.period }) });
    await db.auditEvents.add({ workspaceId: member.workspaceId, objectType: 'sales_import_batch', objectId: batchId, action: 'confirm_sales_source_coverage', actorId: member.memberId, createdAt: now, before: { sourceCoverage: entry.batch.sourceCoverage ?? null }, after: { ledgerId, sourceCoverage } });
    return sourceCoverage;
  });
}
