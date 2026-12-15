import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createBackupSaver } = require('./workspace-backup.cjs');
const { createBackupTransfers, bodyOf } = require('./workspace-backup-stream.cjs');
const { registerWorkspaceSystemIpc } = require('./workspace-system-ipc.cjs');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lworkstation-backup-test-'));
const target = path.join(root, 'backup.json');
const input = { fileName: 'backup.json', json: JSON.stringify({ format: 'shopeers-local-backup', formatVersion: 1, tables: { products: [{ title: '合成商品' }] } }) };
try {
  const save = createBackupSaver({ showSaveDialog: async () => ({ filePath: target, canceled: false }) });
  const saved = await save(input);
  assert.deepEqual(saved, { status: 'saved', fileName: 'backup.json', sizeBytes: Buffer.byteLength(input.json) });
  assert.equal(await fs.readFile(target, 'utf8'), input.json);
  const canceled = createBackupSaver({ showSaveDialog: async () => ({ canceled: true }) });
  assert.deepEqual(await canceled(input), { status: 'canceled' });
  const betaBackupDirectory = path.join(root, 'Lworkstation Beta 备份');
  const betaSave = createBackupSaver({
    defaultDirectory: betaBackupDirectory, productName: 'Lworkstation Beta',
    showSaveDialog: async options => {
      assert.equal(options.title, '保存 Lworkstation Beta 备份');
      assert.equal(options.defaultPath, path.join(betaBackupDirectory, input.fileName));
      return { canceled: true };
    },
  });
  assert.deepEqual(await betaSave(input), { status: 'canceled' });
  assert.deepEqual(await fs.readdir(betaBackupDirectory), []);
  await fs.rmdir(betaBackupDirectory);
  const broken = createBackupSaver({ showSaveDialog: async () => ({ filePath: target }), operations: {
    ...fs, open: async () => { throw Error('ENOSPC: fixture disk full'); },
  } });
  assert.match((await broken(input)).error, /ENOSPC/);
  assert.equal(await fs.readFile(target, 'utf8'), input.json, 'failed save preserves existing target');
  const failedSync = createBackupSaver({ showSaveDialog: async () => ({ filePath: target }), operations: {
    ...fs, open: async (...args) => {
      const handle = await fs.open(...args);
      return { writeFile: (...values) => handle.writeFile(...values), close: () => handle.close(), sync: async () => { throw Error('fixture sync failed'); } };
    },
  } });
  assert.equal((await failedSync(input)).status, 'failed');
  assert.deepEqual(await fs.readdir(root), ['backup.json'], 'failed temporary files are removed');
  assert.equal(await fs.readFile(target, 'utf8'), input.json);
  for (const invalid of [{ ...input, fileName: '../outside.json' }, { ...input, json: '{}' }, { ...input, fileName: 'con.json' }]) {
    assert.equal((await save(invalid)).status, 'failed');
  }

  const handlers = new Map();
  let dialogCalls = 0;
  let closeBehavior = 'tray';
  let resetCalls = 0, resetFailure = false;
  const captureEvents=[];
  const contents = { isDestroyed: () => false, mainFrame: { url: 'shopeers://workstation/data-security', send:(channel,id)=>captureEvents.push([channel,id]) } };
  registerWorkspaceSystemIpc({
    diagnostics:{snapshot:()=>({events:[]})},
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    getContents: () => contents, getWindow: () => ({}),
    backupDirectory: root,
    getInboxService: () => ({maintenanceRequest: async request => ({ok:true,maintenanceId:'fixture-clear-lock',snapshot:{format:'lworkstation-desktop-inbox-backup',formatVersion:1,records:[],leases:[],recordCount:0,leaseCount:0}}),clearBusinessData: async () => {
      resetCalls++;
      if (resetFailure) throw new Error('fixture inbox disk full');
      return { ok: true, clearedCount: 4 };
    }}),
    dialog: { showSaveDialog: async () => { dialogCalls++; return { canceled: true }; } },
    getLifecycle: () => ({ getState: () => ({ closeBehavior, trayAvailable: true }), setCloseBehavior: value => {
      if (!['tray', 'quit'].includes(value)) throw Error('invalid behavior');
      closeBehavior = value;
    } }),
  });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  for (const untrusted of [{ sender: {}, senderFrame: contents.mainFrame }, { sender: contents, senderFrame: { url: contents.mainFrame.url } }]) {
    assert.equal((await handlers.get('workspace:save-backup')(untrusted, input)).status, 'failed');
    assert.equal(handlers.get('workspace:set-close-behavior')(untrusted, 'quit').ok, false);
    assert.equal(handlers.get('workspace:read-runtime-diagnostics')(untrusted).ok, false);
    assert.equal((await handlers.get('workspace:clear-inbox-data')(untrusted)).ok, false);
  }
  contents.mainFrame.url = 'https://www.1688.com/';
  assert.equal(handlers.get('workspace:read-runtime-diagnostics')(event).ok, false);
  assert.equal((await handlers.get('workspace:save-backup')(event, input)).status, 'failed');
  assert.equal(dialogCalls, 0, 'untrusted senders never open a native dialog');
  assert.equal((await handlers.get('workspace:clear-inbox-data')(event)).ok, false);
  assert.equal(resetCalls, 0, 'remote origins and child frames cannot clear business data');
  contents.mainFrame.url = 'shopeers://workstation/diagnostics';
  assert.deepEqual(handlers.get('workspace:read-runtime-diagnostics')(event), {ok:true,report:{events:[]}});
  const originalParse=JSON.parse;
  let backupParses=0;
  JSON.parse=function(value,...args) {
    if(typeof value==='string'&&value.includes('shopeers-local-backup'))backupParses++;
    return originalParse(value,...args);
  };
  try { assert.equal((await handlers.get('workspace:save-backup')(event,input,7)).status,'canceled'); }
  finally { JSON.parse=originalParse; }
  assert.equal(backupParses,1,'the manual backup IPC validates and parses the incoming workspace only once');
  assert.deepEqual(captureEvents,[['workspace:backup-captured',7]]);
  for(const bad of [{...input,json:'{}',payload:{format:'shopeers-local-backup'}},{...input,fileName:'../invalid.json'}]){
    assert.equal((await handlers.get('workspace:save-backup')(event,bad,8)).status,'failed');
  }
  assert.equal(dialogCalls,1);
  assert.equal(captureEvents.length,1,'invalid requests cannot release snapshot protection');
  const cloud={...input,json:JSON.stringify({format:'shopeers-cloud-seed',formatVersion:1,tables:{}})};
  assert.equal((await handlers.get('workspace:save-backup')(event,cloud,9)).status,'canceled');
  assert.equal(captureEvents.length,1,'a cloud seed never captures the desktop inbox');
  assert.equal(handlers.get('workspace:get-close-behavior')(event).closeBehavior, 'tray');
  assert.equal(handlers.get('workspace:set-close-behavior')(event, 'quit').closeBehavior, 'quit');
  assert.equal(handlers.get('workspace:set-close-behavior')(event, 'invalid').ok, false);
  assert.equal(closeBehavior, 'quit');
  assert.equal((await handlers.get('workspace:clear-inbox-data')(event)).ok,false,'clear requires explicit confirmation');
  assert.equal((await handlers.get('workspace:clear-inbox-data')(event,{confirmation:'清空本机数据'})).ok,true);
  assert.equal(resetCalls,1);
  resetFailure = true;
  const failedClear=await handlers.get('workspace:clear-inbox-data')(event,{confirmation:'清空本机数据'});
  assert.equal(failedClear.ok,false);assert.equal(failedClear.clearStarted,true);
  assert.equal(resetCalls,2);

  let trusted = true;
  const navigated = createBackupSaver({ isTrusted: () => trusted, showSaveDialog: async () => {
    trusted = false; return { filePath: path.join(root, 'should-not-exist.json') };
  } });
  assert.equal((await navigated(input)).status, 'failed');
  assert.deepEqual(await fs.readdir(root), ['backup.json']);
  const stage = path.join(root, 'staging');
  await fs.mkdir(stage);
  await fs.writeFile(path.join(stage,'tables-12345678-1234-1234-1234-123456789012.part'),'interrupted');
  await fs.writeFile(path.join(stage,'keep.json'),'unrelated');
  const transfers = createBackupTransfers(stage);
  await transfers.cleanInterrupted();
  assert.deepEqual(await fs.readdir(stage),['keep.json']);
  const frame = contents.mainFrame;
  async function withSource(run) {
    const {transferId} = await transfers.transfer(frame,{action:'begin'});
    const request = {fileName:'backup.json',transferId,sequence:1,header:{format:'shopeers-local-backup',
      formatVersion:2,manifest:{tableCounts:{products:1}},recordCount:1}};
    await assert.rejects(transfers.use({},request,run),/分块/);
    await transfers.transfer(frame,{action:'append',transferId,name:'products',sequence:0,text:'[{"id":"test"}]'});
    return transfers.use(frame,request,run);
  }
  const badBody = await withSource(async source=>{
    await fs.appendFile(bodyOf(source).file,'corrupt');
    return save(source);
  });
  assert.equal(badBody.status,'failed');
  const unreadable = createBackupSaver({showSaveDialog:async()=>({filePath:target}),operations:{
    ...fs,open:async(file,flag,...args)=>{
      if (flag==='r' && file.endsWith('.tmp')) await fs.appendFile(file,'corrupt');
      return fs.open(file,flag,...args);
    },
  }});
  assert.match((await withSource(unreadable)).error,/回读校验失败/);
  const full = createBackupSaver({showSaveDialog:async()=>({filePath:target}),operations:{
    ...fs,open:async(file,flag,...args)=>{
      if (flag==='wx') throw Error('ENOSPC');
      return fs.open(file,flag,...args);
    },
  }});
  assert.match((await withSource(full)).error,/ENOSPC/);
  assert.equal(await fs.readFile(target,'utf8'),input.json,'a failed stream never replaces a known backup');
  assert.deepEqual(await fs.readdir(stage),['keep.json']);
  assert.deepEqual((await fs.readdir(root)).sort(),['backup.json','staging']);
  console.log('workspace system: saved/canceled/write failure/sync failure, atomic target protection, sender/frame/origin and close preference checks passed');
} finally {
  assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(root, { recursive: true, force: true });
}
