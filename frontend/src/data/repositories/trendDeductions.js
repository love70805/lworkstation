import { db } from '../db/clientDatabase';
import { getActiveMemberContext } from './selectionRepository';
import { readAccountingSupplement } from './inventoryAccountingRepository';
import { Exact } from '../../domain/profitAmounts';
import { salesStoreKey } from '../../domain/salesChartModel';

// Only the open monthly reconciliation reads deduction rows. Unadopted
// versions and months outside the selected range never participate.
export async function readTrendDeductions(workspaceId, ids) {
  const checkWorkspace = async () => {
    if ((await getActiveMemberContext()).workspaceId !== workspaceId) throw new Error('请重新选择当前工作区。');
  };
  await checkWorkspace();
  const result = await db.transaction('r', db.ledgers, db.monthlySupplementBatches, db.monthlySupplementRows, async () => {
    const deductions = new Map();
    for (const id of ids) {
      const ledger = await db.ledgers.get(id);
      if (!ledger || ledger.workspaceId !== workspaceId) throw new Error('月度账本已变化，请刷新总览。');
      const batch = await readAccountingSupplement(ledger, 'deduction');
      if (!batch) continue;
      const byStore = new Map();
      const covered = new Set((batch.coveredStores ?? []).map(salesStoreKey));
      let total = new Exact(0), count = 0;
      await db.monthlySupplementRows.where('batchId').equals(batch.id).each(row => {
        if (row.kind !== 'deduction' || row.ledgerId !== id || row.workspaceId !== workspaceId || !row.store || (row.period != null && row.period !== ledger.period))
          throw new Error('扣款明细与所选账本不一致，请核对扣款来源。');
        const key = salesStoreKey(row.store);
        total = total.plus(row.signedAmountExact);
        byStore.set(key, new Exact(byStore.get(key) ?? 0).plus(row.signedAmountExact).toFixed());
        count++;
      });
      if ((batch.rowCount != null && count !== batch.rowCount) || !total.isFinite() || !total.eq(batch.signedAmountExact))
        throw new Error('扣款合计与明细不一致，请在利润核算中核对。');
      deductions.set(id, {covered, byStore});
    }
    return deductions;
  });
  await checkWorkspace();
  return result;
}
