import 'fake-indexeddb/auto';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { validateSalesRows } from '../lib/salesImport';
import { db, createOrGetMonthlyLedger, saveProductCatalogRecord, getProductEditorSnapshot, saveSalesImport,
  saveErpCostRequest, receiveErpCostInboxEnvelope, saveManualCostOverride, getLedgerSnapshot, finalizeMonthlyLedger } from './database';
import { requestPrestorageCatalog, receiveErpCatalogInboxEnvelope, readTrustedErpCatalogRecords } from './repositories/erpCatalogRepository';
import { getActiveMemberContext } from './repositories/selectionRepository';
import { confirmVariantDiscovery, readVariantDiscovery } from './repositories/variantDiscoveryRepository';
import { buildErpCatalogInboxEnvelope, validateErpCatalogInboxEnvelope } from '../domain/erpCatalogRequest';
import { adoptZeroDispatch } from '../testFixtures/reportWorkflow';
import { buildErpCostRequest } from '../domain/erpCosts';
import { buildErpCostBatchEnvelope } from '../domain/erpCostBatchEnvelope';
import { buildErpCostInboxEnvelope } from '../domain/erpInboxContract';
import { resolveFormalCostDecision } from '../domain/costPolicy';
import * as transport from '../lib/erpInboxTransport';

const platformSkc='PARENT', store='27', platform='SHEIN';
const mapping=(platformSku, warehouseSku='COMMON', overrides={})=>({platformSku,platformSkc,warehouseSku,platform,storeName:store,attribute:platformSku,...overrides});
const hero=mapping('BASE','COMMON',{productName:'引流规格'});
const normal=mapping('NORMAL','UNRELATED-PREFIX',{productName:'正常商品',attribute:'深色'});
let product,workspaceId,groups;
beforeEach(async()=>{
  await db.delete(); await db.open();
  vi.spyOn(transport,'registerErpBridgeRequest').mockResolvedValue({accepted:true});
  await createOrGetMonthlyLedger({period:'2026-11'});
  ({product}=await saveProductCatalogRecord({status:'draft',draft:{prestorage:true,name:'手填名称',store,platformSkc,
    fieldEdits:{name:true},variants:[{platformSku:'BASE',warehouseSku:'COMMON',attribute:'手填',salePrice:0}]}}));
  workspaceId=product.workspaceId;
  groups=[{productId:product.id,platformSkc}];
});
afterEach(async()=>{vi.restoreAllMocks();db.close();await db.delete();});
async function register(){return (await requestPrestorageCatalog({workspaceId,groups,discoverVariants:true})).request;}
function receipt(request,rows,complete=true,conflicts=[]) {
  return buildErpCatalogInboxEnvelope({deliveryId:'D-'+request.id,catalog:{requestId:request.id,workspaceId,ledgerId:null,
    ledgerPeriod:request.ledgerPeriod,generatedAt:new Date().toISOString(),batchId:'B-'+request.id,platformScopePolicy:'ledger_platform_pair',
    query:{unit:'platform_skc',platformSkcs:[platformSkc]},rows:[],warehouseEvidence:[],
    discovery:[{platformSkc,complete,directoryComplete:complete,rows,conflicts}]}},{request});
}
const read=async()=> (await readVariantDiscovery(workspaceId,[product.id])).groups[0];
async function deliver(rows,complete,conflicts){
  const request=await register();
  const envelope=receipt(request,rows,complete,conflicts);
  await receiveErpCatalogInboxEnvelope({envelope});
  return read();
}
const selection=(g,...skus)=>[{...g,skus}];

async function sell(platformSku, period='2026-11') {
  const columns=['store','supplierNumber','platformSkc','platformSku','quantity','amount'];
  const fieldMap=Object.fromEntries(columns.map(k=>[k,k]));
  const {rows,errors}=validateSalesRows([{store,supplierNumber:'S',platformSkc,platformSku,quantity:'2',amount:'12'}],fieldMap);
  expect(errors).toEqual([]);
  await createOrGetMonthlyLedger({period});
  await saveSalesImport({fileName:period+'.csv',mapping:fieldMap,summary:{sourceRowCount:1,errorCount:0,ignoredCount:0},
    rows,period,storeName:store,importedBy:'test'});
}

it('allows an excluded-only draft with a same-store sale to discover a normal variant and preserves that exclusion after later sales',async()=>{
  await sell('BASE');
  await db.platformSkus.clear();
  const attrs={...product.attributes,excludedVariants:[hero],variantChoices:{BASE:{state:'excluded',source:'manual'}}};
  await db.products.update(product.id,{skuCount:0,attributes:attrs});
  const view=await deliver([hero,normal].map(r=>({...r,storeName:'示例店',storeId:'DEMO'})));
  expect(view.rows[0]).toMatchObject({kind:'excluded',hasSalesRows:true,selectable:false});
  expect(view.rows[1]).toMatchObject({kind:'new',hasSalesRows:false,selectable:true});
  const totals=await db.salesRows.toArray();
  await confirmVariantDiscovery(workspaceId,selection(view,'NORMAL'));
  expect((await db.products.get(product.id)).attributes.variantChoices.BASE).toEqual(attrs.variantChoices.BASE);
  expect(await db.salesRows.toArray()).toEqual(totals);
  const added=await db.platformSkus.toArray();
  expect(added).toHaveLength(1);
  expect(added[0].productId).toBe(product.id);
  await sell('NORMAL','2026-12');
  expect(await db.platformSkus.toArray()).toEqual(added);
  expect(await db.products.count()).toBe(1);
});

it('preserves an active product and restores no exclusions when choosing more siblings later',async()=>{
  await db.products.update(product.id,{status:'active'});
  const view=await deliver([hero,normal,mapping('PROMO','COMMON',{attribute:'引流'})]);
  await confirmVariantDiscovery(workspaceId,selection(view,'NORMAL'));
  const next=await read();
  expect(next.rows.filter(row=>row.selectable).map(r=>r.id)).toEqual(['PROMO']);
  await confirmVariantDiscovery(workspaceId,selection(next,'PROMO'));
  expect(await db.products.get(product.id)).toMatchObject({skuCount:3,status:'active',name:'手填名称'});
  expect(await db.platformSkus.count()).toBe(3);
  expect((await db.platformSkus.toArray()).find(s=>s.platformSku==='NORMAL').status).toBe('active');
});

it('rejects a new owner appearing after preview even when the original product revision did not change',async()=>{
  const view=await deliver([hero,normal]);
  const original=await db.products.get(product.id);
  await db.platformSkus.add({workspaceId,id:'UNRELATED',productId:'OTHER',platformSku:'normal',canonicalPlatformSku:'NORMAL',platformSkc:'OTHER'});
  await expect(confirmVariantDiscovery(workspaceId,selection(view,'NORMAL'))).rejects.toThrow();
  expect(await db.products.get(product.id)).toEqual(original);
  expect((await read()).rows.find(r=>r.id==='NORMAL').kind).toBe('conflict');
});

it('keeps the original reports, manual price and both accounting decisions when adding an unsold sibling',async()=>{
  await sell('BASE');
  const period='2026-11',platformSku='BASE',warehouseSku='COMMON';
  const {id:ledgerId}=await createOrGetMonthlyLedger({period});
  const scope={workspaceId,ledgerId,platformSkcs:[platformSkc],expectedSkus:[{platformSkc,platformSku}]};
  const request=buildErpCostRequest({...scope,id:'COST',requestedBy:'test',requestedAt:'2026-11-15T00:00:00Z'});
  await saveErpCostRequest(request);
  const batch=buildErpCostBatchEnvelope({...scope,batchId:'COST-BATCH',requestId:request.id,generatedAt:'2026-11-15T01:00:00Z',
    results:[{warehouseSku,mappings:scope.expectedSkus,previewUnitCost:2}],
    warehouseEvidence:[{warehouseSku,evidenceComplete:true,purchaseRecords:[
      {warehouseSku,recordId:'REC',purchaseDate:'2026-11-01',quantity:1,unitPrice:2,eligible:true,exclusionReasons:[]}]}]});
  const receipt=await receiveErpCostInboxEnvelope({envelope:buildErpCostInboxEnvelope({batch,deliveryId:'COST-RECEIPT'})});
  expect(receipt.status,receipt.adoptionError).toBe('applied');
  await adoptZeroDispatch(ledgerId);
  await finalizeMonthlyLedger({ledgerId});
  const manual=await saveManualCostOverride({ledgerId,store,platformSku,unitCost:3,reason:'合成测试'});
  async function readCosts() {
    const manualOverride=await db.costApprovals.get(manual.id);
    return Promise.all(['weighted','historical_lowest'].map(async accountingMode=>{
      const {costs,revisionKind}=await getLedgerSnapshot(ledgerId,{requestedMode:accountingMode});
      expect(revisionKind).toBe(accountingMode==='weighted'?'inventory':'inventory-lowest');
      return resolveFormalCostDecision({workspaceId,ledgerId,period,store,platformSku,manualOverride,accountingMode,erpCost:costs[0]}).unitCost;
    }));
  }
  const readTables=()=>Promise.all([db.salesRows,db.erpCostRows,db.erpCostBatches,db.costApprovals,
    db.profitLines,db.profitReports,db.profitReportLines,db.erpCostRequests].map(table=>table.toArray()));
  expect(await readCosts()).toEqual([3,2]);
  expect(await db.profitReportLines.count()).toBeGreaterThan(0);
  const before=await readTables();
  const preview=await deliver([hero,normal]);
  await confirmVariantDiscovery(workspaceId,selection(preview,'NORMAL'));
  expect(await readCosts()).toEqual([3,2]);
  expect(await readTables()).toEqual(before);
});

it('reads 50 shared mappings with the packaged collector, keeping two target identities without any purchase read',async()=>{
  const sandbox={window:{},URL,AbortController,setTimeout,clearTimeout};
  for(const file of ['result-policy','catalog-collector']) vm.runInNewContext(readFileSync('../integrations/erp-assistant-extension/src/'+file+'.js','utf8'),sandbox);
  const policy=sandbox.window.ShopeersErpResultPolicy, collector=sandbox.window.ShopeersErpCatalogCollector;
  const other=Array.from({length:48},(_,i)=>mapping('OUT-'+i,'COMMON',{platformSkc:'OTHER-'+i}));
  const readWarehouseEvidence=vi.fn(),readProductArchive=vi.fn();
  const apiGet=vi.fn(async(path,query)=>{
    const data=path===collector.PRODUCT_PATH ? [{itemId:'COMMON',tradeName:'引流'}] :
      [hero,mapping('SIBLING'),...other].map(row=>({...row,associatedProductId:query.productId}));
    return {code:0,count:data.length,data};
  });
  const result=await collector.create({apiGet,policy,readWarehouseEvidence,readProductArchive}).collect([platformSkc],
    {expectedSkus:[hero],discoverVariants:true,controller:new AbortController(),task:{catalogOnly:true}});
  expect(apiGet).toHaveBeenCalledTimes(2);
  expect(result.discovery[0].rows.map(r=>r.platformSku)).toEqual(['BASE','SIBLING']);
  expect(result.results).toEqual([]);expect(readWarehouseEvidence).not.toHaveBeenCalled();expect(readProductArchive).not.toHaveBeenCalled();
  const view=await deliver(JSON.parse(JSON.stringify(result.discovery[0].rows)));
  expect(view).toMatchObject({warehouseCount:1,registeredCount:1,matched:1});
  expect(view.rows.map(row=>row.kind)).toEqual(['existing','traffic']);
  await confirmVariantDiscovery(workspaceId,selection(view,'SIBLING'));
  expect((await db.products.get(product.id)).attributes.variantChoices.SIBLING).toMatchObject({state:'included',source:'manual'});
});

it('isolates discovery from projection, preserves manual edits and zero, and confirms unsold SKUs once after reopen',async()=>{
  const view=await deliver([hero,normal,normal]);
  expect(view.rows.map(r=>r.kind)).toEqual(['existing','new']);
  expect(await readTrustedErpCatalogRecords(await getActiveMemberContext())).toEqual([]);
  expect(await db.platformSkus.count()).toBe(1);
  const chosen=selection(view,'NORMAL');
  expect(await confirmVariantDiscovery(workspaceId,chosen)).toHaveLength(1);
  db.close();await db.open();
  expect(await confirmVariantDiscovery(workspaceId,chosen)).toEqual([]);
  const editor=await getProductEditorSnapshot({productId:product.id});
  expect(editor.draft.name).toBe('手填名称');
  expect(editor.draft.variants).toHaveLength(2);
  expect((await db.platformSkus.toArray()).find(r=>r.platformSku==='BASE')).toMatchObject({attribute:'手填',salePrice:0});
  expect((await db.platformSkus.toArray()).find(r=>r.platformSku==='NORMAL')).toMatchObject({attribute:'深色',salePrice:null});
  for(const table of [db.erpCostRows,db.salesRows,db.erpCostBatches,db.costApprovals,db.profitLines,db.catalogManualCosts])expect(await table.count()).toBe(0);
});

it.each([
  ['跨店', [normal,{...normal,storeName:'别店'}]],
  ['跨平台',[{...normal,platform:'OTHER'}]],
  ['多个仓库',[normal,{...normal,warehouseSku:'SECOND'}]],
  ['疑似店号',[{...normal,storeName:'其他27'}]],
  ['缺店铺',[{...normal,storeName:''}]],
  ['跨父款',[normal],['NORMAL']],
])('blocks %s before de-duplication',async(_label,rows,conflicts=[])=>{
  const view=await deliver([hero,...rows],true,conflicts);
  expect(view.rows.find(r=>r.id==='NORMAL')).toMatchObject({kind:'conflict',selectable:false});
  await expect(confirmVariantDiscovery(workspaceId,selection(view,'NORMAL'))).rejects.toThrow();
  expect(await db.platformSkus.count()).toBe(1);
});
it('resolves exact store names through a known warehouse mapping, preserving five standard and two traffic identities',async()=>{
  const rows=[hero,mapping('PROMO','COMMON',{attribute:'1% of people choose'}),...Array.from({length:5},(_,i)=>mapping('STANDARD-'+i,'WH-'+i))];
  const view=await deliver(rows.map(row=>({...row,storeName:'示例店铺',storeId:'SHOP-A'})));
  expect(view.rows).toHaveLength(7);
  expect(view.rows.filter(r=>r.kind==='new')).toHaveLength(5);
  expect(view.rows.filter(r=>r.traffic)).toHaveLength(2);
});
it('rejects foreign rows and refuses to widen an exact catalog request',async()=>{
  const request=await register();
  expect(()=>receipt(request,[{...normal,platformSkc:'OTHER'}])).toThrow();
  const envelope=receipt(request,[normal]);
  expect(()=>validateErpCatalogInboxEnvelope(envelope,{request:{...request,discoveryTargets:undefined}})).toThrow();
  envelope.catalog.rows.push(hero);
  expect(()=>validateErpCatalogInboxEnvelope(envelope,{request})).toThrow();
});
it('fails closed for partial pages, delayed receipts, changed products and stale previews',async()=>{
  const partial=await deliver([hero,normal],false);
  expect(partial.rows.every(row=>!row.selectable)).toBe(true);
  await expect(confirmVariantDiscovery(workspaceId,selection(partial,'NORMAL'))).rejects.toThrow();
  const old=await register();
  const latest=await deliver([hero,normal]);
  await receiveErpCatalogInboxEnvelope({envelope:receipt(old,[hero])});
  expect((await read()).batchId).toBe(latest.batchId);
  await db.products.update(product.id,{updatedAt:'2026-12-01T00:01:00.000Z'});
  await expect(confirmVariantDiscovery(workspaceId,selection(latest,'NORMAL'))).rejects.toThrow();
  expect(await db.platformSkus.count()).toBe(1);
});
it('rolls back the new SKU and ownership when the audit write fails',async()=>{
  const view=await deliver([hero,normal]);
  const hook=()=>{throw Error('audit failed')};
  db.auditEvents.hook('creating',hook);
  try{await expect(confirmVariantDiscovery(workspaceId,selection(view,'NORMAL'))).rejects.toThrow('audit failed');}
  finally{db.auditEvents.hook('creating').unsubscribe(hook);}
  expect(await db.platformSkus.count()).toBe(1);
  expect(await db.products.get(product.id)).toEqual(product);
});
