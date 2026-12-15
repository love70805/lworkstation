// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {db,getWorkspaceOperationalSummary,setActiveMemberContext} from './database';
import { LEDGER_COST_IDENTITY_VERSION } from '../domain/ledgerCostIdentity';
import { readDeductionTasks } from './repositories/ledgerTasks';
import { saveManualCostOverride } from './database';

beforeEach(async()=>{
  localStorage.clear();await db.delete();await db.open();
  await setActiveMemberContext({workspaceId:'projection',memberId:'reader',role:'admin'});
  await db.workspaces.put({id:'projection'});
  await db.products.put({id:'P',workspaceId:'projection',status:'active',draft:{raw:'large'.repeat(5000)}});
  await db.platformSkus.put({id:'S',workspaceId:'projection',productId:'P',platformSku:'SKU'});
  await db.captures.put({id:'C',workspaceId:'projection',status:'pending',validation:{blocking:[{raw:'large'.repeat(5000)}]}});
});
afterEach(async()=>{vi.restoreAllMocks();db.close();await db.delete();localStorage.clear();});

it('uses the verified store list once and invalidates it after a same-count change',async()=>{
  const workspaceId='projection',ledgerId='L',store='甲',platformSku='SKU';
  await db.ledgers.put({id:ledgerId,workspaceId,period:'2026-11',status:'cost_pending'});
  const id=await db.salesRows.add({workspaceId,ledgerId,store,platformSku,platformSkc:'P',quantity:1,amount:15});
  await saveManualCostOverride({ledgerId,store,platformSku,unitCost:2,reason:'核实成本'});
  // Simulate an older ledger whose summary needs the current identity check.
  await db.ledgers.update(ledgerId,{costSummary:{},status:'ready'});
  const summary=await getWorkspaceOperationalSummary({includeRecordCount:false});
  expect(summary.readyMonths).toMatchObject([{id:ledgerId,stores:['甲']}]);
  const reads=vi.fn(row=>row);
  db.salesRows.hook('reading').subscribe(reads);
  try {
    expect(await readDeductionTasks(workspaceId,summary.readyMonths)).toMatchObject([{missingStores:['甲']}]);
    await db.auditEvents.add({workspaceId,createdAt:new Date().toISOString(),action:'test'});
    const afterAudit=await getWorkspaceOperationalSummary({includeRecordCount:false});
    expect(afterAudit.readyMonths).toEqual(summary.readyMonths);
    expect(reads).not.toHaveBeenCalled();
    await db.salesRows.update(id,{store:'乙'});
    expect(await readDeductionTasks(workspaceId,summary.readyMonths)).toMatchObject([{missingStores:['乙']}]);
    const changed=await getWorkspaceOperationalSummary({includeRecordCount:false});
    expect(changed.readyMonths).toEqual([]);
    expect(changed.pendingLedgerTasks).toMatchObject([{kind:'cost',ledgerId}]);
  } finally {db.salesRows.hook('reading').unsubscribe(reads);}
});

it('reads navigation counts without scanning historical costs, and supplies the full count on demand', async () => {
  await db.ledgers.put({ id: 'L', workspaceId: 'projection', period: '2026-10', status: 'cost_pending',
    costSummary: { identityPolicyVersion: LEDGER_COST_IDENTITY_VERSION } });
  await db.erpCostRows.add({ ledgerId: 'L', workspaceId: 'projection', platformSku: 'SKU' });
  const reads = vi.fn(row => row);
  db.erpCostRows.hook('reading').subscribe(reads);
  try {
    const shell = await getWorkspaceOperationalSummary({ includeRecordCount: false });
    expect(shell).toMatchObject({ recordCount: null, productCount: 1, platformSkuCount: 1, pendingCaptureCount: 1 });
    expect(reads).not.toHaveBeenCalled();
    const full = await getWorkspaceOperationalSummary();
    expect(full.recordCount).toBeGreaterThan(0);
    expect({ ...full, recordCount: null }).toEqual(shell);
  } finally { db.erpCostRows.hook('reading').unsubscribe(reads); }
});

it('reuses compact catalog projections across audit-only writes and invalidates equal-count edits',async()=>{
  const read=vi.spyOn(Object.getPrototypeOf(db.products),'each');
  const productReads=()=>read.mock.contexts.filter(table=>table.name==='products').length;
  const first=await getWorkspaceOperationalSummary();
  expect(first).toMatchObject({productCount:1,platformSkuCount:1,blockedCaptureCount:1});
  expect(productReads()).toBe(1);
  await db.auditEvents.add({workspaceId:'projection',createdAt:'2026-10-22',objectType:'fixture'});
  const second=await getWorkspaceOperationalSummary();
  expect(second.recordCount).toBe(first.recordCount+1);
  expect(second.productCount).toBe(1);expect(productReads()).toBe(1);
  await db.products.update('P',{status:'deleted'});
  expect(await getWorkspaceOperationalSummary()).toMatchObject({productCount:0,platformSkuCount:0});
  expect(productReads()).toBe(2);
});

it('does not reuse private ownership or stale cached values when the revision store is unavailable',async()=>{
  await getWorkspaceOperationalSummary();
  await db.products.update('P',{visibility:'private',ownerId:'other'});
  await setActiveMemberContext({workspaceId:'projection',memberId:'reader',role:'member'});
  expect(await getWorkspaceOperationalSummary()).toMatchObject({productCount:0,platformSkuCount:0});
  const get=vi.spyOn(localStorage,'getItem').mockImplementation(()=>{throw Error('fixture clock unavailable');});
  try {
    await db.products.update('P',{visibility:'workspace'});
    expect(await getWorkspaceOperationalSummary()).toMatchObject({productCount:1,platformSkuCount:1});
  }finally{get.mockRestore();}
});
