import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import { handleCollectionTaskRequest, validateCollectionDelivery, recordCollectionDelivery, collectionCatalogSeed, directCatalogDelivery } from './erp-collection-tasks.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(root, 'frontend/package.json'));
const { Window } = await import(pathToFileURL(require.resolve('happy-dom')).href);
const sourceDir = path.join(root, 'integrations/erp-assistant-extension/src');
const source = Object.fromEntries(await Promise.all(['background.js','result-policy.js','catalog-collector.js','request-context.js','shopeers-bridge.js','content.js','xlsx-reader.js','bulk-purchase.js','product-archive.js'].map(async name => [name, await readFile(path.join(sourceDir,name),'utf8')])));
const extensionVersion=JSON.parse(await readFile(path.join(root,'integrations/erp-assistant-extension/manifest.json'),'utf8')).version;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function scenario(size, mode = '', options = {}) {
  const direct = mode === 'prestorage';
  if (direct) options = {...options, archive:true, expectedDeliveries:0};
  const expectedDeliveries = options.expectedDeliveries ?? (options.taskFlow ? 1 : Math.ceil(size / 5));
  const skcs = Array.from({length:size},(_,i) => `SKC-${i}`);
  const request = { kind:'request', requestId:'REQ', workspaceId:'WS', ledgerId:'LEDGER', ledgerPeriod:'2026-08', ledgerVersion:'IMPORT-1', registeredAt:new Date(Date.now()-60000).toISOString(), status:'registered', platformSkcs:skcs.map(platformSkc => ({platformSkc,canonicalPlatformSkc:platformSkc})), expectedSkus:options.expectedSkus ?? skcs.map((platformSkc,i)=>({platformSkc,platformSku:`SKU-${i}`,store:'店铺一'})) };
  if (direct) {
    const confirmedSkus = Array.from({length:size*2+4},(_,i)=>({platformSkc:skcs[i%size],platformSku:'SKU-'+i}));
    Object.assign(request,{requestKind:'catalog',ledgerId:null,platformSkcs:skcs,expectedSkus:confirmedSkus,confirmedSkus,
      sourceProductIds:skcs.map(id=>'PRODUCT-'+id)});
  }
  const records = [request], deliveries = [], catalogs = [], calls = [], errors = [], listTimes = new Map(), windows = [], claims = [];
  const storage = { shopeersErpInboxBaseUrl:'http://127.0.0.1:5397', shopeersErpInboxCapability:'SYNTHETIC-CAPABILITY-01234567890123456789', shopeersErpWorkspaceId:'WS' };
  const storageQuota = options.storageQuotaBytes ?? 10 * 1024 * 1024;
  const storageBytes = values => Object.entries(values).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value)), 0);
  let peakStorageBytes = 0, storageRejected = false;
  let dispatch, window, inflight = 0, maxInflight = 0, maxInflightAfterLimit = 0, lists = 0, maxLists = 0, paused = false, lostAck = false, limited = false, remoteStopped = false, permissionCatalogBlocked = false, partitionInterrupted = false;
  const sender = { url:'https://www.zhuolinkeji.cn/view/system/purchaseOrderModule/purchasingManagement.html', frameId:0 };
  const chrome = { storage:{local:{QUOTA_BYTES:storageQuota,getBytesInUse:async()=>storageBytes(storage),get:async keys=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,structuredClone(storage[key])])),set:async values=>{
    if(options.storageResume && !storageRejected && values.shopeersErpPendingCostResultsV2?.length) { storageRejected=true;throw new Error('Resource::kQuotaBytes quota exceeded'); }
    const bytes=storageBytes({...storage,...values});
    if(!options.desktopStorage && bytes>storageQuota)throw new Error('Resource::kQuotaBytes quota exceeded');
    peakStorageBytes=Math.max(peakStorageBytes,bytes);Object.assign(storage,structuredClone(values));
  }}},runtime:{getManifest:()=>({version:extensionVersion,permissions:options.desktopStorage ? ['storage','unlimitedStorage'] : ['storage']}),onMessage:{addListener:fn=>{dispatch=fn;}},onInstalled:{addListener(){}},onStartup:{addListener(){}}},alarms:{create(){},onAlarm:{addListener(){}}} };
  const context = vm.createContext({ __SHOPEERS_ERP_BACKGROUND_TEST__:true,chrome,URL,AbortController,TextEncoder,crypto:webcrypto,setTimeout,clearTimeout,console,fetch:async(raw,init={})=>{
    const url = new URL(raw), payload = init.body ? JSON.parse(init.body) : {};
    // The longstanding scenarios exercise saved/older five-SKC tasks. New
    // task-flow scenarios opt in explicitly and run the shipped default.
    if (url.pathname === '/erp/v1/collection-tasks' && init.method === 'POST' && !options.taskFlow) delete payload.costFlow;
    let body;
    try {
      if(options.pausePartition && !partitionInterrupted && payload.state==='partition') { partitionInterrupted=true; records[1].status='paused'; }
      if(options.receiverRestart && url.pathname.endsWith('/'+records[1]?.taskId) && window.document.body.textContent.includes('等待本机核算完成')) throw Object.assign(new Error('isolated receiver restart'),{status:503});
      const result = handleCollectionTaskRequest(records,{method:init.method||'GET',url,payload,instanceId:'test'});
      if (result) {
        body=result.body; if(payload.action==='claim')claims.push(payload.runnerId);
        if(body.catalogSeedReceipt) {
          const delivery=deliveries.find(item=>item.deliveryId===body.catalogSeedReceipt);
          body={seed:collectionCatalogSeed({rows:delivery.rows,sourceMeta:delivery.sourceMeta,warehouseEvidence:delivery.warehouseEvidence})};
          if(options.permissionCatalog)for(const row of body.seed.results)row.catalogMappingsComplete=false;
        }
      }
      else if(url.pathname==='/erp/v1/requests') body={records:[request,...((options.afterCosts||options.archive&&!direct)?[{...request,requestId:'REQ-CATALOG',sourceRequestId:'REQ',requestKind:'catalog',confirmedSkus:request.expectedSkus}]:[]),
        ...(options.catalogAmbiguity&&deliveries.length===expectedDeliveries?[
          {...request,requestId:'OLDER-REQ',ledgerId:'OLDER-LEDGER',ledgerPeriod:'2026-07'},
          {...request,requestId:'OLDER-REQ-CATALOG',sourceRequestId:'OLDER-REQ',requestKind:'catalog',ledgerId:'OLDER-LEDGER',ledgerPeriod:'2026-07',confirmedSkus:request.expectedSkus},
        ]:[])]};
      else if(url.pathname==='/erp/v1/extension-status') body={ok:true};
      else if(url.pathname==='/erp/v1/catalog-results') {
        assert.equal(deliveries.length,expectedDeliveries);
        if(options.afterCosts)assert.ok(records[1].batches.every(batch=>batch.adoptionReportedAt),'no materials before every local calculation outcome');
        if (direct) {
          const batch=directCatalogDelivery(records,request,payload);
          batch.catalogDeliveryId='CAT-'+(catalogs.length+1);
        }
        catalogs.push(payload);body={deliveryId:`CAT-${catalogs.length}`,batchId:`CAT-B-${catalogs.length}`,resultDeliveryId:payload.resultDeliveryId};
      }
      else if(url.pathname==='/erp/v1/cost-results') {
        const task = validateCollectionDelivery(records,payload);
        const existing = deliveries.find(item=>item.resultDeliveryId===payload.resultDeliveryId);
        if(existing) return {ok:true,status:200,json:async()=>({deliveryId:existing.deliveryId,batchId:existing.batchId,resultDeliveryId:payload.resultDeliveryId})};
        body={deliveryId:`DEL-${deliveries.length}`,batchId:`IMPORT-${deliveries.length}`,resultDeliveryId:payload.resultDeliveryId};
        recordCollectionDelivery(task,body); deliveries.push({...payload,...body,elapsedMs:Date.now()-began,listCount:calls.filter(x=>x.endpoint==='purchase-order-page').length});
        if(options.afterCosts||options.archive)records.push({kind:'batch',deliveryId:body.deliveryId,workspaceId:'WS',requestId:'REQ'});
      } else throw Error(url.pathname);
      return {ok:true,status:200,json:async()=>structuredClone(body)};
    } catch(error) {return {ok:false,status:error.status||400,json:async()=>({code:error.code,message:error.message})};}
  }});
  vm.runInContext(source['background.js'],context);
  async function open() {
    window = new Window({url:direct ? sender.url+'?lworkstationRequest=REQ&lworkstationResume='+records[1].resumeRequestId : sender.url});
    window.console.error=(...args)=>errors.push(args.map(String).join(' '));
    windows.push(window);
    window.confirm=()=>true;
    const schedule=window.setTimeout.bind(window);
    if(mode==='lost-ack'||options.lostPartition)window.setTimeout=(fn,ms,...args)=>schedule(fn,[15000,70000,210000].includes(ms)?100:ms,...args);
    window.chrome={runtime:{sendMessage:(message,done)=>dispatch(message,sender,response=>{
      if(mode==='lost-ack'&&!lostAck&&message.type==='shopeers.erp.submitCostResult'){lostAck=true;return;}
      if(options.lostPartition&&!partitionInterrupted&&message.type==='shopeers.erp.collectionTask'&&message.payload.state==='partition'&&response.ok){partitionInterrupted=true;return;}
      done(response);
    })}};
    window.fetch=async (raw,init={})=>{
      const url=new URL(raw),endpoint=url.pathname.split('/').at(-1),target=url.searchParams.get('sku')||url.searchParams.get('purchaseOrderId')||url.searchParams.get('productId')||url.searchParams.get('skuGroup')||url.searchParams.get('skuList');
      assert.notEqual(target,'[object Object]'); calls.push({endpoint,target,page:Number(url.searchParams.get('page')||0),cache:init.cache,at:Date.now()});
      const timeKey = Math.floor(Number(target.split('-').at(-1)) / 5);
      if(endpoint==='purchase-order-page'&&!listTimes.has(timeKey))listTimes.set(timeKey,{start:performance.now()});
      inflight++; maxInflight=Math.max(maxInflight,inflight);if(limited)maxInflightAfterLimit=Math.max(maxInflightAfterLimit,inflight);
      if(endpoint==='purchase-order-page'){lists++;maxLists=Math.max(maxLists,lists);}
      if(['pause','workstation'].includes(mode) && !paused && deliveries.length===1 && endpoint==='purchase-order-page'){paused=true;window.document.getElementById('erpa-pause').click();}
      if(mode==='remote-stop'&&!remoteStopped&&endpoint==='purchase-order-page'){
        remoteStopped=true;schedule(()=>{records[1].status='stopped';},10);
      }
      await delay(options.requestDelay ?? (mode==='remote-stop'&&endpoint==='purchase-order-page'?4000:mode.startsWith('benchmark') ? 8 : 1));
      inflight--; if(endpoint==='purchase-order-page'){lists--;listTimes.get(timeKey).end=performance.now();}
      if(['throttle','speed-recovery'].includes(mode)&&!limited&&endpoint==='purchase-order-page'){limited=true;return {ok:false,status:429,statusText:'Limited',headers:{get:()=> '1'}};}
      if(permissionCatalogBlocked&&endpoint==='product-info-sku')return {ok:true,status:200,json:async()=>({code:-40102,msg:'校验用户店铺权限失败！'})};
      if((options.archive||options.bulk)&&endpoint==='export-select-goods') {
        assert.equal(url.searchParams.get('exportMode'),'2');
        const xlsx=require('xlsx'), book=xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(book,xlsx.utils.aoa_to_sheet([['商品ID','商品名称','图片链接','1688链接片段','采购单价','平台SKU片段'],...target.split(',').map(id=>[id,'表格商品'+id,'https://images.example.invalid/'+id+'.jpg','https://detail.1688.com/offer/900000000001.html',999,'WRONG'])]),'商品档案');
        const binary=xlsx.write(book,{type:'array',bookType:'xlsx'});
        return {ok:true,status:200,headers:{get:name=>name==='content-type'?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':null},arrayBuffer:async()=>binary};
      }
      if (options.fixture) {
        const value = await options.fixture(url);
        if (value?.binary) return { ok: true, status: 200, headers: { get: name => ({
          'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-length': value.contentLength,
        })[name] ?? null }, arrayBuffer: async () => value.binary };
        return { ok: true, status: 200, json: async () => value };
      }
      const id=target.split('-').at(-1);
      if (direct && endpoint==='product-page') {
        const pairs=request.expectedSkus.filter(row=>target===row.platformSku || target===row.platformSkc && row.platformSku!=='SKU-0');
        const data=pairs.map(row=>({itemId:row.platformSku.replace('SKU-','WH-'),supplierData:options.noSupplier ? [] : [{supplierName:'合成供货方'}]}));
        return {ok:true,status:200,json:async()=>({code:0,count:data.length,data})};
      }
      if (direct && endpoint==='product-info-sku') {
        const data=[{associatedProductId:target,barcodeSkuid:'SKU-'+id,barcodeSkcid:'SKC-'+(Number(id)%size),barcodeAttributeSet:'红色'}];
        return {ok:true,status:200,json:async()=>({code:0,count:data.length,data})};
      }
      const data=endpoint==='product-page'?[{itemId:`WH-${mode==='shared-orders'?Number(id)%20:id}`}]:endpoint==='purchase-order-page'?[{purchaseOrderId:`PO-${mode==='shared-orders'?Number(id)%20:id}`}]:endpoint==='purchase-order-details'?[{purchaseOrderDetailId:`D-${id}`,itemId:`WH-${id}`,creationTime:'2026-08-20',purchaseQuantity:2,purchaseUnitPrice:4}]:Array.from({length:mode==='shared-orders'?size/20:1},(_,index)=>({associatedProductId:`WH-${id}`,barcodeSkuid:`SKU-${Number(id)+index*20}`,barcodeSkcid:`SKC-${Number(id)+index*20}`}));
      return {ok:true,status:200,json:async()=>({code:0,count:data.length,data})};
    };
    const lanes = mode==='benchmark-serial' ? 1 : mode==='benchmark-two-lanes' ? 2 : 4;
    for(const name of [...(options.bulk?['xlsx-reader.js','bulk-purchase.js','product-archive.js']:options.archive?['xlsx-reader.js','product-archive.js']:[]),'result-policy.js','catalog-collector.js','request-context.js','shopeers-bridge.js','content.js']){
      let script=options.sources?.[name]??source[name];
      if(options.afterCosts&&name==='content.js')script=script.replace("costFlow: 'task', catalogMode: 'on_demand'", "costFlow: 'task', catalogMode: 'after_costs'");
      if(mode.startsWith('benchmark')&&name==='content.js')script=script.replace('run.task?.executionProtocol === 2 ? 4 : 2',`run.task?.executionProtocol === 2 ? ${lanes} : 2`);
      if(mode==='speed-recovery'&&name==='content.js')script=script.replace('const REQUEST_RECOVERY_DELAY_MS = 30000;','const REQUEST_RECOVERY_DELAY_MS = 100;');
      window.eval(script);
    }
    window.dispatchEvent(new window.CustomEvent('shopeers:erp-v8-query-captured',{detail:{url:'https://www.zhuolinkeji.cn/purchase/purchase/v1/purchase-order-page?sku=SKC-0'}}));
  }
  const until=async predicate=>{const end=Date.now()+120000;while(!predicate()){if(Date.now()>end)throw Error(window.document.body.textContent.slice(0,2500));await delay(5);}};
  const began=Date.now();
  try {
    if (direct) {
      const post=(suffix,payload)=>handleCollectionTaskRequest(records,{method:'POST',instanceId:'test',
        url:new URL('http://localhost/erp/v1/collection-tasks'+suffix),payload:{workspaceId:'WS',...payload}}).body;
      const {task}=post('',{requestId:'REQ',filters:{sku:'SKC-0'},executionProtocol:2,executionTarget:'desktop',catalogOnly:true,catalogMode:'on_demand'});
      post('/'+task.taskId+'/control',{action:'request_resume',mode:'catalog'});
      await open();
      const end=Date.now()+30000;
      await until(()=>['paused','completed','partial'].includes(task.status) && !task.runnerId || Date.now()>end);
      assert.equal(task.status,options.noSupplier?'partial':'completed',JSON.stringify({status:task.status,errors,batches:task.batches.map(b=>b.catalogError),requests:calls.length,claims}));
      assert.equal(task.summary.catalogCompleted,options.noSupplier?0:size);
      if (options.noSupplier) assert.ok(task.batches.every(b=>b.catalogError.includes('供应商/1688链接缺项')));
      assert.equal(catalogs.length,Math.ceil(size/20));
      assert.equal(deliveries.length,0);
      assert.equal(claims.length,1);
      assert.deepEqual(catalogs.flatMap(c=>c.rows.map(row=>row.platformSku)).sort(),request.confirmedSkus.map(row=>row.platformSku).sort());
      assert.ok(catalogs.every(c=>c.rows.every(row=>row.productName.startsWith('表格商品') && row.archive1688Links[0].url==='https://detail.1688.com/offer/900000000001.html' && !row.unitCost)));
      assert.deepEqual(calls.filter(call=>call.endpoint==='product-page'&&call.target.startsWith('SKU-')).map(call=>call.target),['SKU-0']);
      assert.deepEqual(errors,[]);
      console.log(JSON.stringify({mode,size,verifiedPairs:request.expectedSkus.length,receipts:catalogs.length,requests:calls.length,elapsedMs:Date.now()-began}));
      return;
    }
    if(mode==='two-pages'||options.resumeLegacy) {
      const task=handleCollectionTaskRequest(records,{method:'POST',url:new URL('http://localhost/erp/v1/collection-tasks'),payload:{workspaceId:'WS',requestId:'REQ',filters:{sku:'SKC-0'},executionProtocol:2,
        catalogMode:options.afterCosts?'after_costs':'on_demand'},instanceId:'test'}).body.task;
      await open(); if(mode==='two-pages')await open();
      assert.equal(calls.length,0,'paused tasks do not restart merely because ERP pages open');
      handleCollectionTaskRequest(records,{method:'POST',url:new URL(`http://localhost/erp/v1/collection-tasks/${task.taskId}/control`),payload:{workspaceId:'WS',action:'request_resume',scopeHash:task.scopeHash},instanceId:'test'});
    } else { await open(); window.document.getElementById('erpa-cost-trigger').click(); }
    if(options.storageResume) {
      await until(()=>records[1]?.status==='paused'&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.equal(deliveries.length,0);
      assert.equal(records[1].pauseReason.code,'ERP_DELIVERY_FAILED');
      assert.match(records[1].pauseReason.message,/暂存空间不足/);
      assert.equal(records[1].batches[0].status,'collected','an unconfirmed original identity remains available for receipt reconciliation');
      assert.equal((storage.shopeersErpPendingCostResultsV2||[]).length,0);
      assert.match(window.document.getElementById('erpa-task-status').textContent,/成本回传未完成/);
      window.document.getElementById('erpa-resume').click();
    }
    if(options.lostPartition || options.pausePartition) {
      await until(()=>partitionInterrupted&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.equal(deliveries.length,0,'no receipt from the retired or paused attempt');
      assert.equal(records[1].status,'paused');
      if(options.lostPartition)assert.equal(records[1].batches.length,2,'durable partition survives its missing response');
      window.document.getElementById('erpa-resume').click();
    }
    if(mode==='remote-stop'){
      await until(()=>remoteStopped&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.equal(records[1].status,'stopped');assert.equal(deliveries.length,0);assert.equal(calls.filter(call=>call.endpoint==='purchase-order-page').length,4,'remote stop aborts active purchase requests and prevents new work');assert.equal(calls.filter(call=>call.endpoint==='purchase-order-details').length,0);
      console.log(JSON.stringify({mode,elapsedMs:Date.now()-began,requests:calls.length,delivered:0}));return;
    }
    if(mode==='lost-ack'){
      await until(()=>lostAck&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.equal(deliveries.length,1);assert.equal(records[1].batches[0].status,'delivered','lost page ACK does not demote service receipt');
      window.document.getElementById('erpa-resume').click();
    }
    if(['pause','workstation'].includes(mode)){
      await until(()=>paused&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.equal(deliveries.length,1);assert.equal(records[1].status,'paused');
      const before=calls.length;await window.happyDOM.close(); await open();
      window.document.getElementById('erpa-cost-trigger').click();await delay(40);
      assert.equal(calls.length,before,'restart never automatically resumes ERP reads');
      if (mode === 'workstation') {
        handleCollectionTaskRequest(records,{method:'POST',url:new URL(`http://localhost/erp/v1/collection-tasks/${records[1].taskId}/control`),payload:{workspaceId:'WS',action:'request_resume',scopeHash:records[1].scopeHash,mode:'cost'},instanceId:'test'});
        assert.equal(records[1].status,'ready','workstation persists intent before the ERP page starts');
      } else window.document.getElementById('erpa-resume').click();
    }
    if(options.archive&&!options.afterCosts) {
      await until(()=>deliveries.length===expectedDeliveries&&!window.document.getElementById('erpa-recalculate').disabled);
      const task=records[1], before=calls.length;
      handleCollectionTaskRequest(records,{method:'POST',url:new URL(`http://localhost/erp/v1/collection-tasks/${task.taskId}/control`),payload:{workspaceId:'WS',action:'request_resume',mode:'catalog',catalogMode:'on_demand'},instanceId:'test'});
      await until(()=>catalogs.length===expectedDeliveries&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.ok(calls.slice(before).every(call=>call.endpoint==='export-select-goods'),'catalog acquisition reuses persisted identities and evidence');
      assert.equal(calls.slice(before).length,expectedDeliveries);
    }
    if(options.afterCosts) {
      await until(()=>deliveries.length===expectedDeliveries);
      assert.equal(catalogs.length,0);assert.ok(records[1].batches.every(batch=>!batch.catalogStatus));
      if(options.receiverRestart) {
        await until(()=>!window.document.getElementById('erpa-recalculate').disabled);
        assert.equal(catalogs.length,0);assert.deepEqual(errors,[]);
        assert.equal(deliveries.length,2);assert.equal(calls.length,size*4);
        console.log(JSON.stringify({mode,size,receiverRestart:true,retainedBatches:deliveries.length,catalogs:0,errors:0}));
        return;
      }
      const before=calls.length;
      const costReads=()=>calls.filter(call=>['purchase-order-page','purchase-order-details'].includes(call.endpoint)).length;
      const costReadsBefore=costReads();
      if(options.permissionCatalog){
        window.document.getElementById('erpa-pause').click();
        await until(()=>records[1].status==='paused'&&!window.document.getElementById('erpa-recalculate').disabled);
      }
      for(const batch of records[1].batches) {
        assert.equal(catalogs.length,0,'no material delivery while any calculation remains');
        handleCollectionTaskRequest(records,{method:'POST',url:new URL(`http://localhost/erp/v1/collection-tasks/${records[1].taskId}/adoption`),
          payload:{workspaceId:'WS',deliveryId:batch.deliveryId,adoptedCount:batch.platformSkcs.length},instanceId:'test'});
      }
      if(options.permissionCatalog){
        permissionCatalogBlocked=true;
        window.document.getElementById('erpa-resume').click();
        await until(()=>records[1].pauseReason?.code==='ERP_PERMISSION_REQUIRED'&&!window.document.getElementById('erpa-recalculate').disabled);
        assert.equal(records[1].status,'paused');assert.equal(deliveries.length,expectedDeliveries);assert.equal(catalogs.length,0);
        assert.equal(costReads(),costReadsBefore,'a material permission failure never restarts completed costs');
        assert.equal(records[1].batches[1].catalogStatus,undefined,'no following material batch starts after a permission failure');
        permissionCatalogBlocked=false;
        window.document.getElementById('erpa-resume').click();
      }
      await until(()=>catalogs.length===expectedDeliveries&&!window.document.getElementById('erpa-recalculate').disabled);
      if(options.catalogAmbiguity)assert.ok(catalogs.every(item=>item.requestId==='REQ-CATALOG'),'task materials use their exact companion despite historical requests with the same SKCs');
      if(options.permissionCatalog){assert.equal(costReads(),costReadsBefore);assert.equal(records[1].pauseReason,undefined);}
      else if(options.bulk) assert.ok(calls.slice(before).every(call=>['product-info-sku','export-select-goods'].includes(call.endpoint)),'catalog exports registered warehouse metadata and only supplements missing platform mappings');
      else assert.equal(calls.length,before,'durable seeds reuse directory, mapping and complete history even after the task cache is gone');
    }
    await until(()=>{
      if(options.fixture && records[1]?.batches.some(batch=>batch.status==='failed') && !window.document.getElementById('erpa-recalculate').disabled)throw Error(JSON.stringify(records[1].batches));
      if(options.expectCapacitySplit && records[1]?.status==='paused')throw Error(JSON.stringify(records[1].pauseReason));
      return (options.expectCapacitySplit ? records[1]?.summary.delivered===size : deliveries.length===expectedDeliveries)&&!window.document.getElementById('erpa-recalculate').disabled;
    });
    assert.equal(records[1].summary.delivered,size);
    if(options.expectCapacitySplit)assert.ok(deliveries.length>1,'whole-task delivery splits before native storage fills');
    assert.equal(new Set(deliveries.map(item=>item.resultDeliveryId)).size,deliveries.length);
    assert.ok(deliveries[0].listCount<=(options.firstBatchListLimit??(mode==='throttle'?6:5)),'first five SKCs are durable before the remaining targets');
    assert.equal(maxLists,options.maxLists??(mode==='benchmark-serial'?1:mode==='benchmark-two-lanes'?2:4));assert.ok(maxInflight<=12);
    assert.ok(deliveries.every(item=>(options.taskFlow || item.querySkcs.length<=5)&&item.warehouseEvidence.warehouses.every(row=>row.evidenceComplete)));
    if(options.taskFlow)assert.equal(records[1].costFlow,'task');
    assert.equal(records[1].catalogMode,options.afterCosts?'after_costs':'on_demand');
    assert.ok(records[1].batches.every(batch=>(options.afterCosts||options.archive)?['completed','failed'].includes(batch.catalogStatus):!batch.catalogStatus),'material execution follows the task policy');
    if(mode==='two-pages') {
      assert.equal(claims.length,1,'two ERP pages can claim the workstation command only once');
      assert.equal(calls.length,size*4,'a second page does not duplicate any authoritative ERP read');
      await until(()=>windows.every(item=>item.document.getElementById('erpa-task-status').textContent.includes('成本全部送达')));
    }
    if(mode==='throttle'){
      const target=calls.find(item=>item.endpoint==='purchase-order-page').target,attempts=calls.filter(item=>item.endpoint==='purchase-order-page'&&item.target===target);
      assert.equal(attempts.length,2);assert.ok(attempts[1].at-attempts[0].at>=1000,'Retry-After is honored');assert.ok(maxInflightAfterLimit<=2,'rate limiting reduces global concurrency after the 429 response');
    }
    if(['lost-ack','pause','workstation'].includes(mode))assert.equal(calls.filter(item=>options.bulk ? item.endpoint==='export-purchase-order' : item.endpoint==='purchase-order-page'&&item.target==='SKC-0').length,1,'recovery does not reread delivered costs');
    if(mode==='shared-orders'){
      assert.equal(calls.filter(item=>item.endpoint==='purchase-order-details').length,20,'shared orders are read once across batches');
      assert.equal(calls.filter(item=>item.endpoint==='product-info-sku').length,20,'shared warehouse mappings are read once across batches');
      assert.equal(new Set(deliveries.flatMap(item=>item.rows.map(row=>row.platformSku))).size,size);
      const sharedTitle=window.document.querySelector('.erpa-cell-platform').getAttribute('title');
      assert.match(sharedTitle,/SKU-0 · SKC-0/);assert.match(sharedTitle,/SKU-80 · SKC-80/,'preview preserves mappings across all five batches');
    }
    if(mode==='recalculate'){
      listTimes.clear();const oldId=records[1].taskId;window.document.getElementById('erpa-recalculate').click();
      await until(()=>deliveries.length===expectedDeliveries*2&&!window.document.getElementById('erpa-recalculate').disabled);
      assert.equal(records[1].status,'stopped');assert.notEqual(records[2].taskId,oldId);
      assert.equal(calls.filter(item=>item.endpoint==='purchase-order-details').length,size*2,'explicit new task rereads authoritative history');
    }
    const listMs=[...listTimes.values()].reduce((sum,time)=>sum+time.end-time.start,0);
    console.log(JSON.stringify({size,mode,listMs:Math.round(listMs),elapsedMs:Date.now()-began,firstReceiptMs:deliveries[0]?.elapsedMs,requests:calls.length,maxInflight,maxLists,batches:deliveries.length,...(options.bulk?{}:{duplicateRequests:calls.length-(mode==='shared-orders'?size*2+40:mode==='recalculate'?size*8:size*4)}),heapMb:Math.round(process.memoryUsage().heapUsed/1048576)}));
    return options.returnMetrics ? {task:structuredClone(records[1]),body:window.document.body.textContent,listMs,elapsedMs:Date.now()-began,firstReceiptMs:deliveries[0]?.elapsedMs,maxInflight,maxInflightAfterLimit,calls,deliveries,catalogs,peakStorageBytes} : listMs;
  } finally {await Promise.all(windows.map(item=>item.happyDOM.close()));}
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
if(process.env.ERP_BATCH_SCENARIO){await scenario(100,process.env.ERP_BATCH_SCENARIO);} else {
await scenario(56,'prestorage');
await scenario(3,'prestorage',{noSupplier:true});
for(const size of [100,500,2000])await scenario(size);
await scenario(40,'pause');
await scenario(40,'workstation');
await scenario(40,'two-pages');
await scenario(40,'lost-ack');
await scenario(40,'remote-stop');
await scenario(40,'throttle');
await scenario(100,'shared-orders');
await scenario(40,'recalculate');

const serialMs=await scenario(100,'benchmark-serial');
const previousTwoLaneMs=await scenario(100,'benchmark-two-lanes');
const parallelMs=await scenario(100,'benchmark-parallel');
assert.ok(parallelMs/serialMs<=0.7,`four-worker list phase must improve >=30% (${serialMs}→${parallelMs} ms)`);
console.log(JSON.stringify({listImprovementPercent:Math.round((1-parallelMs/serialMs)*100),comparedWithTwoLanesPercent:Math.round((1-parallelMs/previousTwoLaneMs)*100)}));

// Use the real optional collector with enough valid warehouse mappings to cross
// the previous 500-request cap; retain bounded paging and evidence validation.
{
 const window=new Window(); let calls=0;
 try {
  window.eval(source['result-policy.js']);window.eval(source['catalog-collector.js']);
  const collector=window.ShopeersErpCatalogCollector.create({policy:window.ShopeersErpResultPolicy,apiGet:async(path,params)=>{
   calls++;
   const data=path.endsWith('product-page')?Array.from({length:Math.max(0,Math.min(100,601-(params.page-1)*100))},(_,i)=>({itemId:`WH-${(params.page-1)*100+i}`})):[{associatedProductId:params.productId,barcodeSkuid:`SKU-${params.productId}`,barcodeSkcid:'SKC-A'}];
   return {code:0,count:path.endsWith('product-page')?601:data.length,data};
  },readWarehouseEvidence:async warehouseSku=>({warehouseSku,evidenceComplete:true,purchaseRecords:[],excludedRecords:[]})});
  const result=await collector.collect(['SKC-A'],{controller:new AbortController(),expectedSkus:Array.from({length:601},(_,i)=>({platformSku:`SKU-WH-${i}`,platformSkc:'SKC-A'}))});
  assert.equal(result.results.length,601);assert.ok(calls>500);assert.equal(result.coverage.mappings.state,'complete');
  const pauseCollector=window.ShopeersErpCatalogCollector.create({policy:window.ShopeersErpResultPolicy,apiGet:async()=>{throw Object.assign(new Error('paused'),{code:'ERP_COLLECTION_PAUSED'});},readWarehouseEvidence:async()=>{}});
  await assert.rejects(()=>pauseCollector.collect(['SKC-A'],{controller:new AbortController(),expectedSkus:[{platformSku:'SKU-ONE',platformSkc:'SKC-A'}]}),error=>error.code==='ERP_COLLECTION_PAUSED');
  console.log(JSON.stringify({catalogRequests:calls,catalogWarehouses:result.results.length,pausePropagated:true}));
 } finally {await window.happyDOM.close();}
}

}

}
