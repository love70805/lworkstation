import { useLiveQuery } from 'dexie-react-hooks';
import { useErpCollectionTasks } from './useErpCollectionTasks';
import { erpCostEditingGuard } from '../domain/erpCostEditingGuard';
import { hasCostTaskTransport } from '../data/repositories/erpCostEditingGuard';
import { listErpCostAdoptionStates } from '../data/repositories/profitRepository';

export function useCostEditingGuard(workspaceId, ledgerId) {
  const enabled = hasCostTaskTransport() && Boolean(workspaceId && ledgerId);
  const collection = useErpCollectionTasks(enabled ? workspaceId : null, ledgerId);
  const receiptWorkspace = enabled ? workspaceId : null;
  const receipts = useLiveQuery(async () => {
    if (!receiptWorkspace) return null;
    try { return { workspaceId: receiptWorkspace, rows: await listErpCostAdoptionStates({ workspaceId: receiptWorkspace }) }; }
    catch (error) { return { workspaceId: receiptWorkspace, rows: [], error: error.message }; }
  }, [receiptWorkspace]);
  const currentReceipts = enabled && receipts?.workspaceId === workspaceId ? receipts : null;
  const checking = enabled && (collection.loading || !currentReceipts);
  return { ...erpCostEditingGuard({ workspaceId, ledgerId,
    tasks: enabled ? collection.tasks : [], inboxes: currentReceipts?.rows ?? [],
    loading: checking, error: enabled ? collection.error || currentReceipts?.error : '' }),
    checking, refresh: collection.refresh };
}
