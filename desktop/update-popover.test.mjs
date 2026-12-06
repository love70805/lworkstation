import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const element = () => ({ dataset: {}, style: {}, hidden: false, disabled: false, scrollHeight: 300, addEventListener() {}, focus() {} });
const actions = ['check', 'download', 'cancel', 'retry', 'install', 'postpone'].map(name => ({ ...element(), dataset: { updateAction: name } }));
const elements = new Map();
let onState;
let resolveDownload;
let downloads = 0;
let cancels = 0;
const base = { currentVersion: '0.3.0-beta.4', availableVersion: '0.3.0-beta.5' };
const state = update => ({ update: { ...base, ...update } });
const context = vm.createContext({
  console, Intl, Math, Number, Date, parseFloat,
  getComputedStyle: () => ({ borderTopWidth: '1', borderBottomWidth: '1' }),
  document: {
    querySelector: selector => { if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); },
    querySelectorAll: () => actions, documentElement: { dataset: {} }, addEventListener() {},
  },
  window: { addEventListener() {}, updatePopover: {
    resize() {}, onState: callback => { onState = callback; }, getState: async () => state({ status: 'available' }),
    check: async () => {
      onState(state({ status: 'checking' }));
      base.availableVersion = '0.3.0-beta.8';
      onState(state({ status: 'available' }));
      return { ok: true, available: true };
    },
    download: () => { downloads++; onState(state({ status: 'downloading' })); return new Promise(resolve => { resolveDownload = resolve; }); },
    cancel: async () => { cancels++; onState(state({ status: 'canceled', retryAction: 'download' })); resolveDownload({ ok: false, canceled: true }); return { ok: true }; },
  } },
});
vm.runInContext(fs.readFileSync(new URL('./update-popover.js', import.meta.url), 'utf8'), context);
await Promise.resolve();
const check = actions.find(action => action.dataset.updateAction === 'check');
assert.equal(check.hidden, false);
assert.equal(check.textContent, '重新检查');
await vm.runInContext("runAction('check')", context);
assert.equal(elements.get('#latest-version').textContent, 'v0.3.0-beta.8');
assert.equal(downloads, 0);
const pending = vm.runInContext("runAction('download')", context);
assert.equal(check.hidden, true);
const cancel = actions.find(action => action.dataset.updateAction === 'cancel');
assert.equal(cancel.hidden, false);
assert.equal(cancel.disabled, false, 'cancel stays interactive while the download Promise is pending');
await vm.runInContext("runAction('download')", context);
assert.equal(downloads, 1, 'download cannot be started twice');
await vm.runInContext("runAction('cancel')", context);
await pending;
assert.equal(cancels, 1);
assert.equal(check.hidden, false);
assert.equal(actions.find(action => action.dataset.updateAction === 'retry').disabled, false);
const retry = vm.runInContext("runAction('retry')", context);
assert.equal(downloads, 2);
assert.equal(cancel.disabled, false);
onState(state({ status: 'downloaded' }));
assert.equal(check.hidden, true, 'do not replace the staged installer');
resolveDownload({ ok: true });
await retry;
assert.equal(actions.find(action => action.dataset.updateAction === 'install').disabled, false);
let installCalls = 0, finishInstall;
context.window.updatePopover.install = () => {
  installCalls++;
  onState(state({ status: 'installing' }));
  return new Promise(resolve => { finishInstall = resolve; });
};
const installing = vm.runInContext("runAction('install')", context);
assert.equal(actions.find(action => action.dataset.updateAction === 'install').disabled, true);
await vm.runInContext("runAction('install')", context);
assert.equal(installCalls, 1);
onState(state({ status: 'error', retryAction: 'install', message: '已取消管理员授权，请重试' }));
finishInstall({ ok: false, error: '已取消管理员授权，请重试' });
await installing;
assert.equal(actions.find(action => action.dataset.updateAction === 'retry').disabled, false);
const retryInstall = vm.runInContext("runAction('retry')", context);
assert.equal(installCalls, 2, 'retry invokes installation rather than update check or download');
finishInstall({ ok: true });
await retryInstall;
console.log('update popover: pending download cancellation, duplicate guard, retry and install readiness passed');
