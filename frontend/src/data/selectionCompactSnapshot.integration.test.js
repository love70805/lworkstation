import 'fake-indexeddb/auto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { liveQuery } from 'dexie';
import { db, getActiveMemberContext, setActiveMemberContext, getSelectionReferenceSnapshot, getProductEditorSnapshot, saveProductCatalogRecord,
  getSelectionPrestorageSnapshot, getSelectionPrestorageAutomationSnapshot } from './database';
import { derivedCacheDb, tableRevisionReader, clearDerivedMemory, sourceRevision, selectionFactsRevision, cachedDerived, derivedValueBytes } from './db/derivedCache';
import { buildSelectionReferenceRows } from '../lib/selectionReferences';
import * as computations from './repositories/derivedComputationService';
import { ensureDefaultWorkspace } from './repositories/selectionRepository';
import { checkContinuousCatalogIdentity } from '../domain/continuousCatalogQueue';

beforeEach(async () => {
  const storage = new Map();
  vi.stubGlobal('localStorage', { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) });
  clearDerivedMemory(); await db.delete(); await db.open(); await derivedCacheDb.delete(); await derivedCacheDb.open();
  await setActiveMemberContext({ workspaceId: 'W', memberId: 'M' });
  await db.ledgers.put({ id: 'L', workspaceId: 'W', period: '2026-08' });
  await db.importBatches.put({ id: 'B', workspaceId: 'W', ledgerId: 'L', status: 'completed', period: '2026-08', store: '甲', validRowCount: 3, sourceCoverage: { version: 1, period: '2026-08', store: '甲', scope: 'full_month', declarationSource: 'import_preview' } });
  await db.salesRows.bulkAdd([['SKU-A', 'SKC-A', 11], ['SKU-A', 'SKC-A', 2], ['SKU-B', 'SKC-B', 1]].map(([platformSku, platformSkc, quantity], index) => ({ workspaceId: 'W', ledgerId: 'L', batchId: 'B', platformSku, platformSkc, store: '甲', sourceSheet: '明细', sourceRow: index + 2, sourceAddedAt: '2026-08-31T12:00:00+08:00', sourceAddedDate: '2026-08-31', sourceTimePrecision: 'second', quantity, unitPrice: '0.0001', amountExact: String(quantity * 0.0001), raw: { original: 'retained' } })));
});
afterEach(async () => { await db.delete(); await derivedCacheDb.delete(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('ignores the previous desktop cache when only the attribute comparison rules changed', async () => {
  const sales = await db.salesRows.where('platformSku').equals('SKU-A').toArray();
  await db.salesRows.update(sales[0].id, { attribute: '杏色-多色' });
  await db.salesRows.update(sales[1].id, { attribute: '多色-杏色' });
  const context = await getActiveMemberContext();
  const scope = [context.workspaceId, context.memberId, context.role, context.canSeeAllSelection, 'all'];
  const revision = JSON.stringify(db.tables.filter(t => t.name !== 'auditEvents').map(t => tableRevisionReader(t.name)()));
  await cachedDerived({ formula: 'selection-reference@10-adopted-erp', scope, revision, revisionReader: () => revision,
    compute: () => ({ workspaceId: 'W', computedReferenceRows: [{ platformSku: 'SKU-A', attributeConflict: true }] }) });
  clearDerivedMemory();
  const snapshot = await getSelectionReferenceSnapshot({ compact: true });
  const row = snapshot.computedReferenceRows.find(item => item.platformSku === 'SKU-A');
  expect(row).toMatchObject({ attributeConflict: false, attributeOrderEquivalent: true });
  expect(row.attributeEvidence.map(item => item.value).sort()).toEqual(['多色-杏色', '杏色-多色'].sort());
});

it('keeps price and whole-store seven-day completeness while targeting one product', async () => {
  const full = buildSelectionReferenceRows({ ...await getSelectionReferenceSnapshot(), compactEvidence: true });
  const snapshot = await getSelectionReferenceSnapshot({ compact: true, platformSkc: 'SKC-A' });
  const [row] = buildSelectionReferenceRows(snapshot);
  expect(snapshot.salesRows).toBeUndefined();
  expect(snapshot.computedReferenceRows).toHaveLength(1);
  expect(row.ledgerSalePrice).toEqual(full.find(item => item.platformSku === 'SKU-A').ledgerSalePrice);
  expect(row.automaticSalesTag).toMatchObject({ status: 'ready', label: '一般', quantityExact: '13' });
  expect(row.platformSkcEvidence[0]).toMatchObject({ sourceCount: 2, sources: [expect.objectContaining({ sourceRow: 2 })] });
  expect((await db.salesRows.toArray()).every(item => item.raw.original === 'retained')).toBe(true);
});

it('reads cost evidence in bounded chunks and never transfers raw financial copies to the reference Worker', async () => {
  const evidence = { raw: 'immutable'.repeat(20000), selectedRecords: [{ recordId: 'ORIGINAL', unitPrice: '0.000001' }] };
  await db.erpCostRows.add({ workspaceId: 'W', ledgerId: 'L', platformSku: 'SKU-A', platformSkc: 'SKC-A',
    unitCost: 0.000001, currency: 'CNY', publishedAt: '2026-08-31', resolutionStatus: 'resolved', evidence });
  const compute = vi.spyOn(computations, 'runDerivedComputation');
  const snapshot = await getSelectionReferenceSnapshot({ compact: true });
  expect(snapshot.computedReferenceRows.find(row => row.platformSku === 'SKU-A').referenceUnitCost).toBe(0.000001);
  const input = compute.mock.calls.find(([kind]) => kind === 'selection')[1];
  expect(input.erpCosts[0].evidence).toBeUndefined();
  expect((await db.erpCostRows.toArray())[0].evidence).toEqual(evidence);
});

it('omits unpublishable purchase details from catalog workers while preserving the full source and the reference result', async () => {
  const batchId = 'COST-ONLY';
  await db.erpCostBatches.add({ id:batchId, workspaceId:'W', ledgerId:'L', status:'published', sourceContract:{sourceMeta:{catalogPublication:{mode:'on_demand'}}} });
  await db.erpCostRows.add({ batchId, ledgerId:'L', workspaceId:'W', platformSkc:'SKC-A', platformSku:'SKU-A',
    unitCost:9, purchaseRecords:[{recordId:'QA',supplierName:'采购供应商'}] });
  const full = buildSelectionReferenceRows({ ...await getSelectionReferenceSnapshot(), compactEvidence:true }).find(row=>row.platformSku==='SKU-A');
  const worker = vi.spyOn(computations,'runDerivedComputation');
  const {computedReferenceRows} = await getSelectionReferenceSnapshot({compact:true});
  const lean = worker.mock.calls.find(([kind])=>kind==='selection')[1].erpCosts[0];
  expect(lean).toMatchObject({platformSku:'SKU-A',platformSkc:'SKC-A',ledgerId:'L',catalogEligible:false});
  expect(lean.purchaseRecords).toBeUndefined();
  const projected = computedReferenceRows.find(row=>row.platformSku==='SKU-A');
  for (const field of ['referenceUnitCost','referenceKind','coverSalesQuantity','supplierName','platformSkcEvidence']) expect(projected[field]).toEqual(full[field]);
  expect((await db.erpCostRows.toCollection().first()).purchaseRecords).toHaveLength(1);
});

it('reuses after process cache clear, then invalidates same-count edit, replacement and workspace switch', async () => {
  const compute = vi.spyOn(computations, 'runDerivedComputation');
  await getSelectionReferenceSnapshot({ compact: true });
  clearDerivedMemory();
  await getSelectionReferenceSnapshot({ compact: true, platformSkus: ['SKU-A'] });
  expect(compute).toHaveBeenCalledTimes(2); // immutable facts + current catalog projection
  const first = await db.salesRows.toCollection().first();
  await db.salesRows.update(first.id, { unitPrice: '2' });
  const updated = await getSelectionReferenceSnapshot({ compact: true });
  expect(updated.computedReferenceRows.find(row => row.platformSku === 'SKU-A').catalogSalePrice).toBe(2);
  await db.importBatches.update('B', { status: 'replaced' });
  expect((await getSelectionReferenceSnapshot({ compact: true })).computedReferenceRows).toHaveLength(0);
  await setActiveMemberContext({ workspaceId: 'OTHER', memberId: 'M' });
  expect((await getSelectionReferenceSnapshot({ compact: true })).workspaceId).toBe('OTHER');
  expect((await getSelectionReferenceSnapshot({ compact: true })).computedReferenceRows).toHaveLength(0);
});

it('keeps unique settlement evidence through compact reads and promotion and blocks tied prices', async () => {
  const workspaceId='W', ledgerId='L', platformSku='SKU-A', platformSkc='SKC-A', store='甲';
  const scope={workspaceId,ledgerId,platformSku,platformSkc}, sourceKind='store_procurement';
  await db.products.add({id:'P',workspaceId,platformSkc,store,name:'合成鞋架',status:'draft',productStatus:'on_sale',
    imageUrl:'https://example.com/image.png', sourceUrl:'https://example.com/supplier', attributes:{catalogOrigin:'ledger_import'}});
  await db.platformSkus.add({...scope,id:'S',productId:'P',canonicalPlatformSku:platformSku,attribute:'多色-杏色'});
  await db.importBatches.update('B',{sourceKind});
  await db.salesRows.where('platformSku').equals(platformSku).modify(row=>{
    row.sourceKind=sourceKind; row.amountExact=String(5*row.quantity); delete row.unitPrice;
  });
  await db.erpCostBatches.add({id:'C', workspaceId, ledgerId, status:'published',
    sourceContract:{sourceMeta:{catalogPublication:{mode:'on_demand'}}}});
  const record = {recordId:'C', warehouseSku:'WH', purchaseDate:'2026-08-01', quantity:2, unitPrice:2};
  await db.erpCostRows.add({...scope,batchId:'C',warehouseSku:'WH',unitCost:2,publishedAt:'2026-08-01',
    resolutionStatus:'resolved',purchaseRecords:[record],selectedRecordIds:[record.recordId]});
  const immutable = async()=>Promise.all([db.salesRows.toArray(),db.erpCostRows.toArray(),db.ledgers.toArray(),db.costApprovals.toArray()]);
  const before = await immutable();
  const full = buildSelectionReferenceRows(await getSelectionReferenceSnapshot()).find(row=>row.platformSku===platformSku);
  expect(full).toMatchObject({referenceKind:'adopted_erp',referenceUnitCost:2,catalogSalePrice:5,settlementPrice:true,
    ledgerSalePrice:{status:'ready',basis:'procurement',settlementQuotes:[{priceExact:'5'}]}});
  for (let pass=0; pass<2; pass++) {
    const compact = (await getSelectionPrestorageSnapshot()).rows.find(row=>row.platformSku===platformSku);
    expect(compact.currentPrices[0]).toMatchObject({status:'ready',value:'5',basis:'procurement',settlementQuotes:[{priceExact:'5'}]});
    expect(compact.referenceUnitCost).toBe(2);
    expect((await getSelectionPrestorageAutomationSnapshot()).products[0].readiness.ready).toBe(true);
    clearDerivedMemory();
  }
  const bill = before[0].find(row=>row.platformSku===platformSku);
  await db.salesRows.update(bill.id,{amountExact:'29'});
  expect((await getSelectionPrestorageAutomationSnapshot()).products[0].readiness.ready).toBe(false);
  expect((await getProductEditorSnapshot({productId:'P'})).draft.variants[0].salePrice).toBe('');
  await db.salesRows.update(bill.id,{amountExact:bill.amountExact});
  const {promoteSelectionPrestorageRecord} = await import('./repositories/selectionRepository');
  await promoteSelectionPrestorageRecord({productId:'P',expectedWorkspaceId:workspaceId});
  const reopened = await getProductEditorSnapshot({productId:'P'});
  expect(reopened.product.status).toBe('active');
  expect(reopened.draft.variants[0]).toMatchObject({salePrice:5,salePriceSource:{kind:'ledger',basis:'procurement'}});
  expect(await immutable()).toEqual(before);
});

it('projects only the current owned ERP adoption into full, compact and transactional catalog reads', async () => {
  const workspaceId = 'W', ledgerId = 'L', platformSku = 'SKU-A', platformSkc = 'SKC-A', store = '甲';
  const scope = {workspaceId, ledgerId, platformSku, platformSkc};
  await db.products.add({id:'QA-P', workspaceId, name:'QA', status:'draft', productStatus:'on_sale', platformSkc, store});
  await db.platformSkus.add({id:'QA-S', workspaceId, productId:'QA-P', platformSku, canonicalPlatformSku:platformSku, platformSkc});
  await db.ledgers.update(ledgerId, {warehouseRate:'0.41'});
  const batch = {id:'QA-COST', workspaceId, ledgerId, status:'published', sourceContract:{sourceMeta:{catalogPublication:{mode:'on_demand'}}}};
  await db.erpCostBatches.add(batch);
  const record = {recordId:'QA-PO', warehouseSku:'QA-WH', purchaseDate:'2026-08-01', unitPrice:1.079, quantity:2};
  const cost = {...scope, batchId:batch.id, warehouseSku:'QA-WH', unitCost:1.079, publishedAt:'2026-08-10',
    resolutionStatus:'resolved', purchaseRecords:[record], selectedRecordIds:[record.recordId]};
  const sourceRecordId = await db.erpCostRows.add({...cost});
  const read = () => getSelectionReferenceSnapshot();
  const compactRow = async () => (await getSelectionReferenceSnapshot({compact:true})).computedReferenceRows.find(row=>row.platformSku===platformSku);
  expect((await read()).adoptedErpCosts).toEqual([{ledgerId,period:'2026-08',store,platformSku,platformSkc,
    unitCost:'1.079',unitCostFraction:['1079','1000'],sourceRecordId,warehouseRate:'0.41'}]);
  expect(await compactRow()).toMatchObject({referenceKind:'adopted_erp', referenceUnitCost:1.079});
  const { workspaceId: _owner, ...historicalCost } = cost;
  const invalid = await db.erpCostRows.add({...historicalCost,publishedAt:'2026-08-11',resolutionStatus:'missing'});
  expect((await read()).adoptedErpCosts).toEqual([]);
  expect(await compactRow()).toMatchObject({referenceUnitCost:null});
  await db.erpCostRows.delete(invalid);
  const oldSale = await db.salesRows.add({ledgerId,store,platformSku,platformSkc:'QA-OLD-PARENT',quantity:1,amount:2});
  expect((await read()).adoptedErpCosts).toEqual([]);
  expect(await compactRow()).toMatchObject({referenceUnitCost:null});
  await db.salesRows.update(oldSale, {workspaceId:'ANOTHER'});
  expect((await read()).adoptedErpCosts).toHaveLength(1);
  expect(await compactRow()).toMatchObject({referenceKind:'adopted_erp', referenceUnitCost:1.079});
  await db.salesRows.delete(oldSale);
  await db.costApprovals.add({id:'QA-OVERRIDE', ...scope, status:'approved', approvedAmount:0, currency:'CNY',
    approvedBy:'M', approvedAt:'2026-08-11', reason:'QA', referenceSnapshot:{kind:'manual_override',store}});
  expect(await compactRow()).toMatchObject({referenceUnitCost:null});
  await db.transaction('rw',db.tables,async()=>{
    await db.costApprovals.update('QA-OVERRIDE', {status:'revoked'});
    expect((await read()).adoptedErpCosts).toHaveLength(1);
  });
  expect(await compactRow()).toMatchObject({referenceKind:'adopted_erp'});
  await db.erpCostBatches.add({...batch,id:'QA-NEW',status:'voided'});
  const replacement = await db.erpCostRows.add({...cost,batchId:'QA-NEW',publishedAt:'2026-08-11'});
  expect((await read()).adoptedErpCosts).toEqual([]);
  expect(await compactRow()).toMatchObject({referenceUnitCost:null});
  await db.erpCostBatches.update('QA-NEW',{status:'published'});
  await db.erpCostRows.update(replacement,{purchaseRecords:[{...record,purchaseDate:'2026-09-01'}]});
  expect((await read()).adoptedErpCosts).toEqual([]);
  await db.erpCostRows.update(replacement,{purchaseRecords:[record],platformSkc:'QA-OTHER'});
  expect((await read()).adoptedErpCosts).toEqual([]);
});

it('rechecks only the owning store’s current month while preserving historical ERP evidence', async () => {
  const workspaceId = 'W', platformSku = 'SKU-A', platformSkc = 'SKC-A';
  const sku = {workspaceId, platformSku, platformSkc};
  await db.products.add({id:'P', workspaceId, name:'洗衣袋', status:'draft', productStatus:'on_sale', platformSkc, store:'甲',
    imageUrl:'https://example.com/image.png', sourceUrl:'https://example.com/supplier', attributes:{catalogOrigin:'ledger_import'}});
  await db.platformSkus.add({...sku, id:'S', productId:'P', canonicalPlatformSku:platformSku, attribute:'多色-S'});
  for (const [ledgerId, period, store] of [['SEP','2026-09','甲'], ['OCT','2026-10','乙']]) {
    await db.ledgers.add({id:ledgerId, workspaceId, period, warehouseRate:0.7});
    await db.importBatches.add({id:ledgerId, ledgerId, workspaceId, status:'completed', store, period});
    await db.salesRows.add({...sku, ledgerId, batchId:ledgerId, store, quantity:1, unitPrice:'1.16', sourceRow:2,
      sourceAddedAt:period+'-09T12:00:00+08:00', sourceAddedDate:period+'-09'});
  }
  const addCost = async (ledgerId, date, unitPrice) => {
    const batchId = 'C-'+ledgerId;
    await db.erpCostBatches.add({id:batchId, workspaceId, ledgerId, status:'published',
      sourceContract:{sourceMeta:{catalogPublication:{mode:'on_demand'}}}});
    const record = {recordId:ledgerId, warehouseSku:'WH', purchaseDate:date, quantity:2, unitPrice};
    return db.erpCostRows.add({...sku, ledgerId, batchId, warehouseSku:'WH', unitCost:unitPrice, publishedAt:date,
      resolutionStatus:'resolved', purchaseRecords:[record], selectedRecordIds:[record.recordId]});
  };
  const latest = await addCost('SEP', '2026-09-01', 1.079);
  const old = await addCost('L', '2026-08-01', 2);
  await addCost('OCT', '2026-10-01', 3);
  const full = await getSelectionReferenceSnapshot();
  expect(full.adoptedErpCosts.map(item=>item.sourceRecordId)).toEqual(expect.arrayContaining([old, latest]));
  const reads = vi.spyOn(db.erpCostRows, 'bulkGet');
  const current = async () => (await getSelectionPrestorageSnapshot()).rows.find(item=>item.platformSku===platformSku);
  const row = await current();
  expect(row).toMatchObject({referenceKind:'adopted_erp', referenceUnitCost:1.079, averageSalePrice:1.16, referenceUnitProfit:-0.619});
  expect(row.ledgerSalePrice).toEqual(buildSelectionReferenceRows(full).find(item=>item.platformSku===platformSku).ledgerSalePrice);
  expect((await getSelectionPrestorageAutomationSnapshot()).products[0].readiness.ready).toBe(true);
  await getProductEditorSnapshot({productId:'P'});
  expect(reads.mock.calls).toEqual([[[latest]]]);

  await db.costApprovals.add({...sku, id:'OVERRIDE', ledgerId:'SEP', status:'approved', approvedAmount:0, currency:'CNY',
    approvedBy:'M', approvedAt:'2026-09-15', reason:'QA', referenceSnapshot:{kind:'manual_override',store:'甲'}});
  reads.mockClear();
  expect((await current()).referenceUnitCost).toBeNull();
  expect(reads).not.toHaveBeenCalled();
  await db.costApprovals.update('OVERRIDE', {status:'revoked'});
  expect((await current()).referenceUnitCost).toBe(1.079);
  await db.erpCostBatches.update('C-SEP', {status:'voided'});
  reads.mockClear();
  expect((await current()).referenceUnitCost).toBeNull();
  expect(reads).not.toHaveBeenCalled();
  await db.importBatches.update('SEP', {status:'replaced'});
  expect((await current()).referenceUnitCost).toBe(2);
  expect(reads.mock.calls).toEqual([[[old]]]);
});

it('observes an ERP cost write even when a live reader starts from a shared cache hit', async () => {
  await getSelectionReferenceSnapshot({ compact: true });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { subscription.unsubscribe(); reject(new Error('not invalidated')); }, 3000);
    let wrote = false;
    const subscription = liveQuery(() => getSelectionReferenceSnapshot({ compact: true })).subscribe({
      next(snapshot) {
        if (snapshot.computedReferenceRows.some(row => row.referenceUnitCost === 3)) { clearTimeout(timer); subscription.unsubscribe(); resolve(); }
        else if (!wrote) { wrote = true; setTimeout(() => db.erpCostRows.add({ workspaceId: 'W', platformSku: 'SKU-A', unitCost: 3, publishedAt: '2026-09-01' }), 0); }
      }, error(error) { clearTimeout(timer); reject(error); },
    });
  });
});

it('carries editor workspace and rejects saving a stale workspace draft', async () => {
  const snapshot = await getProductEditorSnapshot({ platformSkc: 'SKC-A' });
  expect(snapshot.context.workspaceId).toBe('W');
  await setActiveMemberContext({ workspaceId: 'OTHER', memberId: 'M' });
  await expect(saveProductCatalogRecord({ expectedWorkspaceId: 'W', draft: { ...snapshot.draft, name: '商品A' } })).rejects.toThrow('工作区已变化');
  expect(await db.products.count()).toBe(0);
});

it('isolates store-specific price candidates and sales-label projections', async () => {
  await db.importBatches.put({ id: 'B2', workspaceId: 'W', ledgerId: 'L', status: 'completed', period: '2026-08', store: '乙', validRowCount: 1, sourceCoverage: { version: 1, period: '2026-08', store: '乙', scope: 'full_month', declarationSource: 'import_preview' } });
  await db.salesRows.add({ workspaceId: 'W', ledgerId: 'L', batchId: 'B2', platformSku: 'SKU-A', platformSkc: 'SKC-A', store: '乙', sourceRow: 2, sourceAddedDate: '2026-08-31', sourceAddedAt: '2026-08-31T12:00:00+08:00', quantity: 700, unitPrice: 5 });
  const read = async store => (await getSelectionReferenceSnapshot({ compact: true, store })).computedReferenceRows.find(row => row.platformSku === 'SKU-A');
  expect(await read('甲')).toMatchObject({ catalogSalePrice: 0.0001, automaticSalesTag: { quantityExact: '13', label: '一般' } });
  expect(await read('乙')).toMatchObject({ catalogSalePrice: 5, automaticSalesTag: { quantityExact: '700', label: '爆款' } });
  expect((await read('all')).ledgerSalePrice.status).toBe('choose');
});

it('retries a workspace switch occurring between member-context read and source snapshot', async () => {
  const original = db.settings.get.bind(db.settings);
  let changed = false;
  vi.spyOn(db.settings, 'get').mockImplementation(async key => {
    const value = await original(key);
    if (!changed && value?.workspaceId === 'W' && value?.memberId === 'M') {
      changed = true;
      await setActiveMemberContext({ workspaceId: 'OTHER', memberId: 'M' });
    }
    return value;
  });
  const snapshot = await getSelectionReferenceSnapshot({ compact: true });
  expect(snapshot.workspaceId).toBe('OTHER');
  expect(snapshot.computedReferenceRows).toHaveLength(0);
  expect((await getProductEditorSnapshot()).context.workspaceId).toBe('OTHER');
});

it('preserves legacy sku-alias rows when projecting the latest sale price', async () => {
  await db.salesRows.clear();
  await db.erpCostRows.add({ workspaceId: 'W', platformSku: 'SKU-A', platformSkc: 'SKC-A', unitCost: 1 });
  await db.salesRows.add({ workspaceId: 'W', ledgerId: 'L', batchId: 'B', store: '甲', sku: 'SKU-A', platformSkc: 'SKC-A', quantity: 1, unitPrice: 9, sourceAddedAt: '2026-08-31T12:00:00+08:00', sourceAddedDate: '2026-08-31' });
  const full = buildSelectionReferenceRows(await getSelectionReferenceSnapshot());
  const compact = buildSelectionReferenceRows(await getSelectionReferenceSnapshot({ compact: true }));
  expect(full[0].catalogSalePrice).toBe(9);
  expect(compact[0].catalogSalePrice).toBe(9);
});

it('reuses immutable ledger facts after a real product save, including after process restart', async () => {
  await ensureDefaultWorkspace();
  await db.workspaces.put({ id: 'W', name: 'W' });
  const before = await getProductEditorSnapshot({ platformSkc: 'SKC-A' });
  expect(before.prefill.sources).toEqual([]);
  expect(checkContinuousCatalogIdentity({ platformSkc: 'SKC-A', platformSku: 'SKU-A' }, before)).toBeNull();
  const factsVersion = selectionFactsRevision(), version = sourceRevision();
  const read = vi.spyOn(db.salesRows, 'bulkGet');
  const draft = { ...before.draft, name: '手工标题', salesStatus: 'on_sale' };
  await saveProductCatalogRecord({ expectedWorkspaceId: 'W', draft });
  expect(sourceRevision()).not.toBe(version);
  expect(selectionFactsRevision()).toBe(factsVersion);
  const next = await getProductEditorSnapshot({ platformSkc: 'SKC-B' });
  expect(next.draft.platformSkc).toBe('SKC-B');
  expect(read).not.toHaveBeenCalled();
  db.close(); derivedCacheDb.close(); clearDerivedMemory();
  await db.open(); await derivedCacheDb.open();
  const product = await db.products.toCollection().first();
  await db.products.update(product.id, { name: '重启后标题' });
  const returned = await getSelectionReferenceSnapshot({ compact: true });
  expect(returned.computedReferenceRows.find(row => row.platformSku === 'SKU-A').productName).toBe('重启后标题');
  expect(read).not.toHaveBeenCalled();
  const values = await derivedCacheDb.entries.toArray();
  for (const entry of values) expect(entry.bytes).toBe(derivedValueBytes(entry.value));
  for (let index = 0; index < 4; index++) {
    await db.products.update(product.id, { name: `继续保存${index}` });
    await getSelectionReferenceSnapshot({ compact: true });
  }
  const keys = await derivedCacheDb.entries.toCollection().primaryKeys();
  expect(keys.filter(key => key.includes('selection-reference@12-prestorage-coverage'))).toHaveLength(1);
  expect(keys.filter(key => key.includes('selection-ledger-facts@8-settlement-hints'))).toHaveLength(1);
  expect(read).not.toHaveBeenCalled();
});

it('reuses reference calculations for audit-only writes while keeping the source-version contract',async()=>{
  const first=await getSelectionReferenceSnapshot({compact:true});
  const compute=vi.spyOn(computations,'runDerivedComputation');
  await db.auditEvents.add({workspaceId:'W',objectType:'fixture',createdAt:new Date().toISOString(),after:{raw:'large'.repeat(10000)}});
  const second=await getSelectionReferenceSnapshot({compact:true});
  expect(second.computedReferenceRows).toEqual(first.computedReferenceRows);
  expect(second.dataVersion).toBe(sourceRevision());
  expect(second.dataVersion).not.toBe(first.dataVersion);
  expect(compute).not.toHaveBeenCalled();
});

it('refreshes final financial/context projections while reusing unchanged sales facts and rejecting aborted source writes', async () => {
  await getSelectionReferenceSnapshot({ compact: true });
  const mutations = [
    [() => db.importBatches.update('B', { fileHash: 'changed' }), false],
    [() => db.salesRows.toCollection().modify({ unitPrice: 0 }), true],
    [() => db.ledgers.update('L', { status: 'finalized' }), false],
    [() => db.erpCostRows.add({ workspaceId: 'W', ledgerId: 'L', platformSku: 'SKU-A', unitCost: 1 }), false],
    [() => db.catalogManualCosts.put({ id: 'MANUAL', workspaceId: 'W', platformSku: 'SKU-A', amount: 0 }), false],
    [() => db.settings.put({ key: 'any-setting', value: true }), false],
  ];
  const reads = vi.spyOn(db.salesRows, 'bulkGet');
  for (const [mutation, salesChanged] of mutations) {
    const revision = selectionFactsRevision();
    await mutation();
    expect(selectionFactsRevision()).not.toBe(revision);
    reads.mockClear();
    const snapshot = await getSelectionReferenceSnapshot({ compact: true });
    expect(snapshot.dataVersion).toBe(sourceRevision());
    expect(reads.mock.calls.length > 0).toBe(salesChanged);
  }
  const revision = selectionFactsRevision();
  await expect(db.transaction('rw', db.products, db.salesRows, async () => {
    await db.products.put({ id: 'ROLLBACK', workspaceId: 'W' });
    await db.salesRows.toCollection().modify({ quantity: 900 });
    throw new Error('abort');
  })).rejects.toThrow('abort');
  expect(selectionFactsRevision()).not.toBe(revision);
  expect(await db.products.get('ROLLBACK')).toBeUndefined();
  expect((await getSelectionReferenceSnapshot({ compact: true })).computedReferenceRows.find(row => row.platformSku === 'SKU-A').automaticSalesTag.quantityExact).toBe('13');
});

it('rejects a cross-tab version rotation while facts are computing and falls back when sidecar is unavailable', async () => {
  const original = computations.runDerivedComputation;
  let changed = false;
  vi.spyOn(computations, 'runDerivedComputation').mockImplementation(async (kind, input) => {
    const value = await original(kind, input);
    if (kind === 'selection-facts' && !changed) {
      changed = true;
      // Same storage channel used by another tab's mutation middleware.
      localStorage.setItem('shopeers-table-source-revision-v1:salesRows', crypto.randomUUID());
      localStorage.setItem('shopeers-derived-source-revision-v1', crypto.randomUUID());
    }
    return value;
  });
  expect((await getSelectionReferenceSnapshot({ compact: true })).computedReferenceRows).toHaveLength(2);
  const factsCalls = computations.runDerivedComputation.mock.calls.filter(([kind]) => kind === 'selection-facts');
  expect(factsCalls).toHaveLength(2);
  clearDerivedMemory();
  vi.spyOn(derivedCacheDb.revisions, 'get').mockRejectedValue(new Error('sidecar unavailable'));
  const read = vi.spyOn(db.salesRows, 'bulkGet');
  expect((await getSelectionReferenceSnapshot({ compact: true })).computedReferenceRows).toHaveLength(2);
  expect(read).toHaveBeenCalled();
});

it('retains twelve bounded fact partitions through catalog-only writes without count eviction', async () => {
  const compute = vi.fn(async () => new Map([['values', new Set(['facts'])]]));
  const options = scope => ({ scope, formula: 'facts-retention-test', revisionReader: selectionFactsRevision, compute });
  for (let index = 0; index < 12; index++) await cachedDerived(options(index));
  await db.products.put({ id: 'P', workspaceId: 'W', name: 'changed' });
  for (let index = 0; index < 12; index++) await cachedDerived(options(index));
  expect(compute).toHaveBeenCalledTimes(12);
  clearDerivedMemory();
  for (let index = 0; index < 12; index++) expect(await cachedDerived(options(index))).toEqual(new Map([['values', new Set(['facts'])]]));
  expect(compute).toHaveBeenCalledTimes(12);
});
