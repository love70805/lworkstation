import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createInboxServiceController,requestJson}=require('./inbox-service.cjs');
const {createWorkspaceSafety}=require('./workspace-safety.cjs');
const directory=await fs.mkdtemp(path.join(os.tmpdir(),'workspace-safety-http-'));
const spoolPath=path.join(directory,'inbox.json'),port=32000+Math.floor(Math.random()*10000),capability='synthetic-safety-http-capability-0123456789';
const envelope={batch:{formatVersion:2,evidenceStatus:'complete',warehouseEvidence:[{evidenceComplete:true}],rows:[{platformSku:'SYNTHETIC',unitCost:0.004,raw:'evidence-'.repeat(250000)}]}};
const initial=[{kind:'request',requestId:'synthetic-request',workspaceId:'fixture',status:'registered',registeredAt:new Date().toISOString()},
  {kind:'batch',deliveryId:'synthetic-delivery',batchId:'synthetic-batch',workspaceId:'fixture',status:'acknowledged',envelope}];
await fs.writeFile(spoolPath,JSON.stringify(initial));
const controller=createInboxServiceController({executable:process.execPath,scriptPath:fileURLToPath(new URL('../tools/erp-inbox-server.mjs',import.meta.url)),spoolPath,port,capability,pollIntervalMs:60_000});
const input={fileName:'fixture.json',json:JSON.stringify({format:'shopeers-local-backup',formatVersion:1,tables:{products:[{id:'synthetic'}]},localCostDrafts:{formatVersion:1,entries:[]}})};
const options={directory:path.join(directory,'backups'),getInboxService:()=>controller};
try {
  await controller.start();
  for(let i=0;i<100&&controller.getState().status!=='online';i++)await new Promise(r=>setTimeout(r,25));
  assert.equal(controller.getState().status,'online');
  const denied=await requestJson({port,capability,path:'/erp/v1/workspace-maintenance',method:'POST',body:{action:'begin'}});
  assert.equal(denied.statusCode,403,'the renderer/extension capability cannot export or replace local histories');
  const safety=createWorkspaceSafety(options);
  const exported=await controller.maintenanceRequest({action:'begin'});
  const backup={desktopInbox:exported.snapshot};
  assert.deepEqual(backup.desktopInbox.records,initial);
  await controller.maintenanceRequest({action:'end',maintenanceId:exported.maintenanceId});
  const held=await controller.maintenanceRequest({action:'begin-clear'});
  await assert.rejects(controller.maintenanceRequest({action:'export'}),/已有数据备份或恢复/);
  assert.equal(held.snapshot,undefined,'clear locks never export historical evidence');
  const blocked=await requestJson({port,capability,path:'/erp/v1/requests',method:'POST',body:{request:{id:'must-wait'}}});
  assert.equal(blocked.statusCode,503,'desktop snapshot remains frozen until deletion/abort');
  const savedIndex=await fs.readFile(spoolPath);
  await fs.writeFile(spoolPath,'invalid temporary index');
  try {
    await assert.rejects(controller.maintenanceRequest({action:'snapshot',maintenanceId:held.maintenanceId}),/索引/);
    await controller.refresh();
    assert.equal(controller.getState().status,'error');
    assert.equal(controller.getState().ownership,'managed','an authenticated storage error is not a port conflict');
    await controller.maintenanceRequest({action:'hold',maintenanceId:held.maintenanceId});
    await controller.maintenanceRequest({action:'end',maintenanceId:held.maintenanceId});
  }finally{await fs.writeFile(spoolPath,savedIndex);}
  await controller.refresh();assert.equal(controller.getState().status,'online','health recovers once the index is repaired');
  for(const blob of await fs.readdir(spoolPath+'.evidence'))await fs.writeFile(path.join(spoolPath+'.evidence',blob),'corrupt fixture');
  await assert.rejects(controller.maintenanceRequest({action:'export'}),/证据/);
  await safety.clear({confirmation:'清空本机数据'});
  await assert.rejects(fs.access(options.directory),{code:'ENOENT'});
  await assert.rejects(fs.access(spoolPath+'.evidence'),{code:'ENOENT'});
  assert.equal((await fs.readdir(directory)).some(name=>name.includes('.legacy-')),false);
  let session=await controller.maintenanceRequest({action:'begin'});
  assert.equal(session.snapshot.recordCount,0);await controller.maintenanceRequest({action:'end',maintenanceId:session.maintenanceId});
  const prepared=await safety.prepareRestore({snapshot:backup.desktopInbox,currentWorkspace:input});
  // A real child-process restart loses its in-memory lock. The native durable
  // journal and committed renderer marker must still complete the same import.
  await controller.retry();
  for(let i=0;i<100&&controller.getState().status!=='online';i++)await new Promise(r=>setTimeout(r,25));
  const resumed=createWorkspaceSafety(options);
  await resumed.recoverRestore({committedId:prepared.id});
  await resumed.finishRestore({id:prepared.id});
  session=await controller.maintenanceRequest({action:'begin'});
  assert.deepEqual(session.snapshot.records,initial);
  await controller.maintenanceRequest({action:'end',maintenanceId:session.maintenanceId});
  const status=await requestJson({port,capability});
  assert.equal(status.payload.latestBatch.rowCount,1);
  assert.equal(status.payload.latestBatch.evidenceStatus,'complete','cold summary preserves desktop evidence status');
  async function post(route,body,expectedStatus=200) {
    const result=await requestJson({port,capability,path:'/erp/v1/'+route,method:'POST',body:{workspaceId:'fixture',...body}});
    assert.equal(result.statusCode,expectedStatus,JSON.stringify(result.payload));
    return result.payload;
  }
  await post('requests',{request:{id:'R-backup-runner',workspaceId:'fixture',ledgerId:'L',ledgerPeriod:'2026-09',ledgerVersion:'fixture',platformSkcs:['SKC-X']},
    expectedSkus:[{platformSku:'SKU-X',platformSkc:'SKC-X'}]},202);
  const {task}=await post('collection-tasks',{requestId:'R-backup-runner',executionProtocol:2},201);
  const control='collection-tasks/'+task.taskId+'/control';
  const queued=await post(control,{action:'request_resume'});
  const runnerId='RUNNER-backup-fixture';
  await post(control,{action:'claim',runnerId,resumeRequestId:queued.task.resumeRequestId});
  const progress={label:'采购明细',completed:1,total:3,phase:'cost'};
  await post(control,{action:'heartbeat',runnerId,progress});
  const manualFile=path.join(directory,'manual-complete.json');
  const manual=createWorkspaceSafety({...options,saveBackup:async request=>{
    const [renewed]=await Promise.all([
      post(control,{action:'heartbeat',runnerId,progress:{...progress,completed:2}}),
      post('extension-status',{extensionId:'erp-assistant-frame-backup',version:'8.0.36',ready:true,context:'extension-isolated',handshakeVersion:1,sessionState:'authenticated',pageState:'query_ready',queryAvailable:true},202),
      post('requests',{request:{id:'R-after-snapshot',workspaceId:'fixture',ledgerId:'L-after',ledgerPeriod:'2026-10',ledgerVersion:'fixture',platformSkcs:['SKC-Y']},
        expectedSkus:[{platformSku:'SKU-Y',platformSkc:'SKC-Y'}]},202),
    ]);
    assert.equal(renewed.task.status,'running','a pending save dialog accepts collection heartbeats');
    await fs.writeFile(manualFile,request.json);
    return {status:'saved',fileName:path.basename(manualFile),sizeBytes:Buffer.byteLength(request.json)};
  }});
  assert.equal((await manual.exportBackup(input)).status,'saved');
  const manualPayload=JSON.parse(await fs.readFile(manualFile,'utf8'));
  assert.deepEqual(manualPayload.desktopInbox.records.slice(0,initial.length),initial);
  assert.ok(!manualPayload.desktopInbox.records.some(row=>row.requestId==='R-after-snapshot'));
  assert.equal(manualPayload.desktopInbox.leases.find(row=>row.taskId===task.taskId).progress.completed,1,'later heartbeats do not change the captured backup');
  assert.equal(manualPayload.manifest.desktopRecordCount,manualPayload.desktopInbox.records.length);
  const interrupted=await safety.prepareRestore({snapshot:backup.desktopInbox,currentWorkspace:input});
  await controller.retry();
  const arrived=await requestJson({port,capability,path:'/erp/v1/requests',method:'POST',body:{
    request:{id:'DURING-RESTART',workspaceId:'fixture',ledgerId:'fixture-ledger',ledgerPeriod:'2026-09',ledgerVersion:'fixture',platformSkcs:['SKC-NEW']},
    expectedSkus:[{platformSku:'SKU-NEW',platformSkc:'SKC-NEW'}],
  }});
  assert.equal(arrived.statusCode,202);
  let backupFailure=true;
  const retrying=createWorkspaceSafety({...options,operations:{...fs,open:async(file,...args)=>{
    if(backupFailure&&String(file).includes('Lworkstation-recovery-current'))throw new Error('ENOSPC actual recovery fixture');
    return fs.open(file,...args);
  }}});
  for(let i=0;i<2;i++)await assert.rejects(retrying.recoverRestore({committedId:interrupted.id}),/ENOSPC actual recovery/);
  const pendingRetry=JSON.parse(await fs.readFile(path.join(options.directory,'pending-inbox-restore.json'),'utf8'));
  assert.equal(pendingRetry.backupRequired,true);
  const beforeRetry=await controller.maintenanceRequest({action:'snapshot',maintenanceId:pendingRetry.maintenanceId});
  assert.ok(beforeRetry.snapshot.records.some(record=>record.requestId==='DURING-RESTART'));
  backupFailure=false;await retrying.recoverRestore({committedId:interrupted.id});
  const finished=JSON.parse(await fs.readFile(path.join(options.directory,'pending-inbox-restore.json'),'utf8'));
  assert.ok(JSON.parse(await fs.readFile(finished.recoveryBackup.filePath,'utf8')).desktopInbox.records.some(record=>record.requestId==='DURING-RESTART'));
  await retrying.finishRestore({id:interrupted.id});
  console.log('Native controller HTTP: no-snapshot clear without backup or evidence hydration, physical archive purge, protected freeze, child restart and complete restore passed');
}finally{await controller.stop({wait:true});await fs.rm(directory,{recursive:true,force:true});}
