import 'fake-indexeddb/auto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm, stat, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from './db/clientDatabase';
import { createWorkspaceBackupPayload, restoreWorkspaceBackupPayload, inspectWorkspaceBackupPayload } from './repositories/workspaceRepository';
import { createAndDownloadWorkspaceBackup } from '../lib/workspaceBackupDownload';
import { readWorkspaceBackupFile } from '../lib/workspaceBackupStream';
import { setWorkspaceRecoveryError } from '../lib/workspaceBackgroundTasks';

const { registerWorkspaceSystemIpc } = createRequire(import.meta.url)('../../../desktop/workspace-system-ipc.cjs');
const snapshot = {format:'lworkstation-desktop-inbox-backup',formatVersion:1,records:[],leases:[],recordCount:0,leaseCount:0};
let directory, target, save, restored, interrupted, calls;
const contents = {isDestroyed:()=>false,mainFrame:{url:'shopeers://workstation/diagnostics',send:vi.fn()}};
const event = {sender:contents,senderFrame:contents.mainFrame};

function start() {
  const handlers = new Map();
  registerWorkspaceSystemIpc({
    ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},getContents:()=>contents,getWindow:()=>null,
    backupDirectory:directory,transferDirectory:join(directory,'staging'),
    dialog:{showSaveDialog:save},
    getInboxService:()=>({maintenanceRequest:async input=>{
      calls.push(input.action);
      if (interrupted && input.action === 'hold') throw Error('synthetic restart');
      if (input.action === 'restore') restored = input.snapshot;
      return {ok:true,maintenanceId:'M',snapshot};
    }}),
  });
  const bridge = channel => input => handlers.get('workspace:'+channel)(event, input);
  window.shopeersDesktopRuntime = {desktop:true,backupChunk:bridge('backup-chunk'),saveBackup:bridge('save-backup'),
    prepareInboxRestore:bridge('prepare-inbox-restore'),recoverInboxRestore:bridge('recover-inbox-restore'),finishInboxRestore:bridge('finish-inbox-restore')};
  return handlers;
}

beforeEach(async()=>{
  setWorkspaceRecoveryError();
  await db.delete(); await db.open();
  directory = await mkdtemp(join(tmpdir(),'workstation-stream-'));
  target = join(directory,'manual.json'); calls=[]; restored=null; interrupted=false;
  vi.stubGlobal('window',{});
  save=vi.fn(async()=>({filePath:target}));
  start();
});
afterEach(async()=>{
  db.close(); await db.delete(); setWorkspaceRecoveryError();
  vi.unstubAllGlobals();
  await rm(directory,{recursive:true,force:true});
});

const exportData = () => createAndDownloadWorkspaceBackup(createWorkspaceBackupPayload);
const read = async file => readWorkspaceBackupFile(new Blob([await readFile(file)]));
const staging = () => readdir(join(directory,'staging'));

it('uses the same v2 manifest, reads bounded pages, preserves escaped values and restores through desktop recovery',async()=>{
  const title = '💰中文\\\n\"' + '大'.repeat(1050000);
  await db.products.bulkAdd(Array.from({length:1002},(_,i)=>({id:'P'+i,title:i===70?title:'常规'+i})));
  await db.erpCostRows.add({ledgerId:'L',unitCost:0.00000001});
  const expected=await createWorkspaceBackupPayload();
  const {payload,download}=await exportData();
  expect(download.status,download.error).toBe('saved');
  expect(payload.tables).toBeUndefined();
  expect(download.sizeBytes).toBe((await stat(target)).size);
  const actual = await read(target);
  expect(actual.tables).toEqual(expected.tables);
  expect(actual.desktopInbox).toEqual(snapshot);
  expect(inspectWorkspaceBackupPayload(actual).recordCount).toBe(expected.recordCount);
  const legacy=JSON.parse(await readFile(target,'utf8'));
  expect(inspectWorkspaceBackupPayload(legacy).recordCount).toBe(expected.recordCount);
  expect(await readWorkspaceBackupFile(new Blob([JSON.stringify(expected)]))).toEqual(expected);
  await db.products.clear();
  await db.products.add({id:'before-restore'});
  interrupted=true;
  const messages=[];
  await restoreWorkspaceBackupPayload(actual,'local-user',{onProgress:message=>messages.push(message)});
  expect(messages[0]).toContain('校验台账原件');
  expect(messages.some(message=>message.includes('保存回滚备份'))).toBe(true);
  expect(messages.some(message=>message.includes('正在写入本机记录 1,0'))).toBe(true);
  expect(messages.at(-1)).toContain('收件与采集任务');
  expect((await db.products.get('P70')).title).toBe(title);
  expect(await db.products.count()).toBe(1002);
  expect(restored).toEqual(snapshot);
  const files=await readdir(directory);
  const rollback=files.find(name=>name.startsWith('Lworkstation-before-restore'));
  const preserved=files.find(name=>name.startsWith('Lworkstation-recovery-current'));
  expect((await read(join(directory,rollback))).tables.products).toEqual([{id:'before-restore'}]);
  expect((await read(join(directory,preserved))).tables.products).toEqual(expected.tables.products);
  expect(files.filter(name=>name.startsWith('restore-data'))).toEqual([]);
  expect(await staging()).toEqual([]);
});

it('pages compound primary keys without skipping or repeating an original and cleans up cancellation',async()=>{
  const originals=Array.from({length:17},(_,i)=>({ledgerId:'L'+Math.floor(i/9),fileHash:'hash-'+i}));
  await db.ledgerSourceFiles.bulkAdd(originals);
  const expected=await db.ledgerSourceFiles.toArray();
  const {download}=await exportData();
  expect(download.status,download.error).toBe('saved');
  expect((await read(target)).tables.ledgerSourceFiles).toEqual(expected);
  save.mockResolvedValue({canceled:true});
  expect((await exportData()).download.status).toBe('canceled');
  expect(await staging()).toEqual([]);
});

it('aborts every table if a later restore batch fails and never applies the target inbox',async()=>{
  await db.products.add({id:'before'});
  const data=await createWorkspaceBackupPayload();
  data.tables.products=Array.from({length:1001},(_,i)=>({id:'new-'+(i%1000)}));
  data.recordCount+=1000;
  data.manifest.tableCounts.products=1001;
  data.desktopInbox=snapshot;
  Object.assign(data.manifest,{desktopInboxIncluded:true,desktopRecordCount:0,desktopLeaseCount:0});
  await expect(restoreWorkspaceBackupPayload(data)).rejects.toThrow();
  expect(await db.products.toArray()).toEqual([{id:'before'}]);
  expect(calls).toContain('begin');
  expect(calls).not.toContain('restore');
  expect(calls.at(-1)).toBe('end');
  expect(await staging()).toEqual([]);
});

it('rejects truncated, edited or reordered data before restore and discards an unfinished snapshot',async()=>{
  await db.products.put({id:'fixture',title:'标题'});
  expect((await exportData()).download.status).toBe('saved');
  const text=await readFile(target,'utf8');
  for (const changed of [text.slice(0,-4),text.replace('标题','损坏'),text.replace('"title"','"titles"'),text.replace(',"products":[','"products":['),text+'\n']) {
    await expect(readWorkspaceBackupFile(new Blob([changed]))).rejects.toThrow('校验失败');
  }
  await expect(createAndDownloadWorkspaceBackup(async({writeRows})=>{
    await writeRows('products',[{id:'P'}]); throw Error('synthetic abort');
  })).rejects.toThrow('synthetic abort');
  expect(await staging()).toEqual([]);
  expect(calls).toEqual(['export']);
});

it('rejects a foreign frame, dropped, mixed or replayed parts and false table counts',async()=>{
  const handlers=start(), transfer=handlers.get('workspace:backup-chunk');
  expect((await transfer({...event,senderFrame:{}},{action:'begin'})).ok).toBe(false);
  const {backupChunk,saveBackup}=window.shopeersDesktopRuntime;
  for (const bad of [{sequence:1},{name:'../path'},{text:'[null]'},{text:'[],"extra":[]'}]) {
    const {transferId}=await backupChunk({action:'begin'});
    expect((await backupChunk({action:'append',transferId,name:'products',sequence:0,text:'[]',...bad})).ok).toBe(false);
  }
  const {transferId}=await backupChunk({action:'begin'});
  const append={action:'append',transferId,name:'products',sequence:0,text:'[]'};
  expect((await backupChunk(append)).ok).toBe(true);
  const request={transferId,sequence:1,fileName:'fixture.json',header:{format:'shopeers-local-backup',formatVersion:2,
    manifest:{tableCounts:{products:1}},recordCount:1}};
  expect((await saveBackup(request)).status).toBe('failed');
  expect((await backupChunk(append)).ok).toBe(false);
  expect(save).not.toHaveBeenCalled();
  expect(await staging()).toEqual([]);
});

// An opt-in disk test exercises both sides of the previous 512 MiB ceiling.
// Escaped text expands on disk but keeps this fixture usable on a small PC.
it('saves, reads and rolls back a multi-part workspace without File.text()',async()=>{
  const large=process.env.LWORKSTATION_LARGE_BACKUP_TEST==='1', count=large?530:10;
  const body='\u0000'.repeat(172000);
  for (let i=0;i<count;i+=10) await db.products.bulkAdd(Array.from({length:10},(_,j)=>({id:'P'+(i+j),body})));
  const {download}=await exportData();
  expect(download.status,download.error).toBe('saved');
  expect(download.sizeBytes).toBeGreaterThan((large?512:9)*1024**2);
  async function readLarge(file) {
    const handle=await open(file,'r');
    try {
      return await readWorkspaceBackupFile({size:(await handle.stat()).size,slice:(from,to)=>({arrayBuffer:async()=>{
        const b=Buffer.alloc(to-from);
        expect((await handle.read(b,0,b.length,from)).bytesRead).toBe(b.length);
        return b;
      }})});
    } finally {await handle.close();}
  }
  const data=await readLarge(target);
  expect(data.tables.products).toHaveLength(count);
  await db.products.put({id:'only-in-rollback'});
  await restoreWorkspaceBackupPayload(data);
  expect(await db.products.count()).toBe(count);
  expect((await db.products.get('P'+(count-1))).body).toBe(body);
  const rollback=(await readdir(directory)).find(name=>name.startsWith('Lworkstation-before-restore'));
  const rollbackPath=join(directory,rollback);
  expect((await readLarge(rollbackPath)).tables.products).toContainEqual({id:'only-in-rollback'});
  if (large) console.log('Verified saved / rollback bytes',download.sizeBytes,(await stat(rollbackPath)).size);
  expect(await staging()).toEqual([]);
},240_000);
