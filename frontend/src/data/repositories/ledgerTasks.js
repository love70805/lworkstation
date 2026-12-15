import { deductionCoverage } from '../../domain/ledgerWorkflow';
import { assertSourceRevision, observeSourceRevision, retrySourceRead, sourceRevision, tableRevisionReader } from '../db/derivedCache';
import { db } from '../db/clientDatabase';
import { readLedgerStoreNames } from './ledgerReadCache';
import { readAccountingSupplement } from './inventoryAccountingRepository';
import { getActiveMemberContext } from './selectionRepository';

// Cost and import issues take precedence. Inspect only ready months, in order,
// without reading ERP receipts, archived workbooks or all supplement lines.
export async function readDeductionTasks(workspaceId, readyMonths) {
  if (!readyMonths?.length) return [];
  return retrySourceRead(async () => {
    await observeSourceRevision();
    const revision = sourceRevision();
    const active = await getActiveMemberContext();
    if (!workspaceId || active.workspaceId !== workspaceId) throw new Error('请刷新当前工作区。');
    const tasks = [];
    const salesVersion = tableRevisionReader('salesRows')();
    const ledgers = await db.ledgers.bulkGet(readyMonths.map(month => month.id));
    for (const [index, month] of readyMonths.entries()) {
      const { id, period } = month;
      const ledger = ledgers[index];
      if (ledger?.workspaceId !== workspaceId || ledger.period !== period) throw new Error('账本月份已变化，请刷新总览。');
      const [stores, deduction] = await Promise.all([
        salesVersion && salesVersion === month.salesVersion && Array.isArray(month.stores)
          ? month.stores : readLedgerStoreNames(workspaceId, id),
        readAccountingSupplement(ledger, 'deduction'),
      ]);
      assertSourceRevision(revision);
      if (!stores.length) {
        tasks.push({ ledgerId: id, period, kind: 'ledger' });
        continue;
      }
      const { missingStores } = deductionCoverage(stores, deduction);
      if (missingStores.length) tasks.push({ ledgerId: id, period, kind: 'deduction', missingStores });
    }
    return tasks;
  });
}
