// @vitest-environment happy-dom
import {afterEach, beforeEach, expect, it, vi} from 'vitest';

let log;
beforeEach(async () => {
  window.localStorage.clear();
  window.shopeersDesktopRuntime = {desktop:true,version:'2.0.0',edition:'stable'};
  vi.resetModules();
  log = await import('./supportLog');
});
afterEach(() => { vi.restoreAllMocks(); delete window.shopeersDesktopRuntime; });

it('retains case steps after reload, with only safe structure and local bundle offsets', async () => {
  const caseId=log.newDispatchCase();
  log.recordSupport('dispatch_open',{caseId});
  const error = new TypeError('私有文件名.xlsx 订单 电话 SECRET');
  error.stack = 'TypeError: SECRET\n    at foo (shopeers://workstation/assets/index-AbCd1234.js:125:2300)\n    at https://private.invalid/foo.js?token=SECRET:22:14';
  log.recordSupport('store_missing',{caseId,sourceIndex:2,sourceRow:51,quantityColumn:6,
    sourceName:'私有文件名.xlsx',owner:'姓名',store:'店铺A',businessId:'SECRET',mode:'replace',selection:'one'},error);
  const stored = window.localStorage.getItem(window.localStorage.key(0));
  expect(stored).not.toMatch(/私有|SECRET|姓名|店铺A|订单|电话|index-|private.invalid/);
  vi.resetModules();
  const report=await (await import('./supportLog')).buildSupportReport(caseId);
  expect(report).toMatchObject({caseId,version:'2.0.0',edition:'stable',desktop:null,persisted:true});
  expect(report.events.map(row=>row.code)).toEqual(['dispatch_open','store_missing']);
  expect(report.events[1]).toMatchObject({caseId,sourceIndex:2,sourceRow:51,quantityColumn:6,
    frames:[{bundle:'AbCd1234',line:125,column:2300}],mode:'replace',selection:'one',errorType:'TypeError'});
  expect(JSON.stringify(report)).not.toMatch(/私有|SECRET|姓名|店铺A|电话|private.invalid/);
});

it('rechecks persisted fields at export and ignores malformed and unknown entries',async()=>{
  const raw={time:new Date().toISOString(),code:'file_failed',sourceRow:8,version:'SECRET',caseId:'SECRET',
    page:'SECRET',mode:'SECRET',description:'SECRET',sourceRowCount:'SECRET',frames:[{bundle:'SECRET',line:1,column:2}]};
  window.localStorage.setItem('lworkstation.support-log.v1',JSON.stringify([raw,null,{...raw,code:'SECRET'}]));
  const report=await log.buildSupportReport('SECRET');
  expect(report.events).toHaveLength(1);
  expect(report.events[0].sourceRow).toBe(8);
  expect(JSON.stringify(report)).not.toContain('SECRET');
});

it('bounds the log, avoids duplicates and exports from memory even when storage or the bridge fails',async()=>{
  for(let i=0; i<140; i++) log.recordSupport('store_missing',{sourceRow:i});
  log.recordSupport('store_missing',{sourceRow:139});
  expect(log.readSupportLog().events[0].sourceRow).toBe(20);
  vi.spyOn(window,'localStorage','get').mockImplementation(()=>{throw Error('denied')});
  window.shopeersDesktopRuntime.readRuntimeDiagnostics=async()=>{throw Error('secret')};
  expect(()=>log.recordSupport('save_failed',{},new Error('quota'))).not.toThrow();
  const report=await log.buildSupportReport();
  expect(report.persisted).toBe(false);
  expect(report.desktop).toBeNull();
  expect(report.events).toHaveLength(120);
  expect(report.events.at(-1)).toMatchObject({code:'save_failed',cause:'quota'});
});

it('records global exceptions and rejected tasks without their raw messages',()=>{
  const target=new EventTarget(), uninstall=log.installSupportListeners(target);
  target.dispatchEvent(Object.assign(new Event('error'),{error:new Error('SECRET')}));
  target.dispatchEvent(Object.assign(new Event('unhandledrejection'),{reason:'网络超时 SECRET'}));
  uninstall();
  target.dispatchEvent(new Event('error'));
  expect(log.readSupportLog().events.map(row=>row.code)).toEqual(['script_error','promise_error']);
  expect(log.readSupportLog().events[1].cause).toBe('network');
  expect(JSON.stringify(log.readSupportLog())).not.toContain('SECRET');
});
