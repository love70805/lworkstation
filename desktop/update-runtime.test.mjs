import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { CancellationToken } = require("electron-updater");
const {
  PRODUCTION_FEED_CONFIG,
  UPDATE_INTERVAL_MS,
  createUpdateRuntime,
  isPrereleaseVersion,
  normalizeFeedConfig,
  normalizeFeedUrl,
  normalizeReleaseUrl,
  sanitizeError,
  sanitizeUpdateInfo,
} = require("./update-runtime.cjs");
const legacyPrivateRepo = ["shopeers", "workstation"].join("-");

assert.deepEqual(normalizeFeedConfig(PRODUCTION_FEED_CONFIG), PRODUCTION_FEED_CONFIG);
assert.deepEqual(normalizeFeedConfig({ provider: "github", owner: "love70805", repo: "lworkstation" }), PRODUCTION_FEED_CONFIG);
assert.deepEqual(normalizeFeedConfig({ enabled: false, ...PRODUCTION_FEED_CONFIG }), PRODUCTION_FEED_CONFIG);
assert.deepEqual(
  normalizeFeedConfig({ ...PRODUCTION_FEED_CONFIG, channel: "beta" }, { allowPrerelease: true }),
  { ...PRODUCTION_FEED_CONFIG, channel: "beta" },
);
assert.equal(normalizeFeedConfig({ ...PRODUCTION_FEED_CONFIG, channel: "beta" }), null);
assert.equal(normalizeFeedConfig({ ...PRODUCTION_FEED_CONFIG, channel: "rc" }), null);
assert.deepEqual(normalizeFeedConfig({ ...PRODUCTION_FEED_CONFIG, channel: "rc" }, { allowPrerelease: true }), { ...PRODUCTION_FEED_CONFIG, channel: "rc" });
assert.equal(normalizeFeedConfig({ ...PRODUCTION_FEED_CONFIG, channel: "rc", token: "secret" }, { allowPrerelease: true }), null);
assert.equal(normalizeFeedConfig({ ...PRODUCTION_FEED_CONFIG, token: "secret" }), null);
assert.equal(normalizeFeedConfig({ provider: "github", owner: "other", repo: "lworkstation" }), null);
assert.equal(normalizeFeedConfig({ provider: "github", owner: "love70805", repo: legacyPrivateRepo }), null);
assert.equal(normalizeFeedConfig({ provider: "generic", url: "https://github.com/love70805/lworkstation/releases/latest/download" }), null);
assert.equal(normalizeFeedUrl("https://github.com/love70805/lworkstation/releases/latest/download"), null);
assert.equal(normalizeFeedUrl("http://127.0.0.1:3210"), null);
assert.equal(normalizeFeedUrl("http://127.0.0.1:3210", { allowLoopback: true }), "http://127.0.0.1:3210");
assert.deepEqual(normalizeFeedConfig("http://127.0.0.1:3210", { allowLoopback: true }), { provider: "generic", url: "http://127.0.0.1:3210", channel: "latest" });
assert.deepEqual(
  normalizeFeedConfig({ provider: "generic", url: "http://127.0.0.1:3210", channel: "beta" }, { allowLoopback: true, allowPrerelease: true }),
  { provider: "generic", url: "http://127.0.0.1:3210", channel: "beta" },
);
assert.equal(normalizeFeedConfig({ provider: "generic", url: "http://127.0.0.1:3210", channel: "beta" }, { allowLoopback: true }), null);
assert.equal(isPrereleaseVersion("0.2.6-beta.1"), true);
assert.equal(isPrereleaseVersion("0.2.5"), false);
assert.equal(normalizeReleaseUrl("https://github.com/love70805/lworkstation/releases/tag/v0.2.6-beta.1"), "https://github.com/love70805/lworkstation/releases/tag/v0.2.6-beta.1");
assert.equal(normalizeReleaseUrl(`https://github.com/love70805/${legacyPrivateRepo}/releases/tag/v0.2.6-beta.1`), null);
assert.equal(normalizeReleaseUrl("https://example.com/releases/v0.2.6"), null);
assert.equal(UPDATE_INTERVAL_MS, 4 * 60 * 60 * 1000);

const sanitized = sanitizeUpdateInfo({
  version: "0.2.6",
  files: [{ size: 1024 }, { size: 2048 }],
  releaseDate: "2026-08-26T10:00:00.000Z",
  releaseNotes: "<b>修复</b> [详情](https://example.com)",
});
assert.equal(sanitized.size, 2048);
assert.equal(sanitized.notes, "修复 详情");
assert.equal(sanitizeUpdateInfo({ version: "3.0.0", releaseNotes: "# 3.0.0\r\n\r\n- 选择月份\r\n- 清空店铺" }).notes,
  "• 选择月份\n• 清空店铺");
assert.equal(sanitizeUpdateInfo({ releaseNotes: [{ note: "<ul><li>第一项</li><li>第二项</li></ul>" }] }).notes,
  "• 第一项\n• 第二项");
assert.equal(sanitizeUpdateInfo({ releaseNotes: "月".repeat(600) }).notes.length, 600);
assert.match(sanitized.releaseUrl, /^https:\/\/github\.com\/love70805\/lworkstation\/releases\/tag\/v0\.2\.6$/);
assert.doesNotMatch(sanitizeError(new Error("C:\\Users\\demo\\secret.exe failed")), /Users|secret\.exe/);
assert.equal(sanitizeError(new Error('503 Service Unavailable "method: GET url: https://example.invalid/latest.yml"')), "更新服务暂时不可用，请稍后重试");
assert.equal(sanitizeError(new Error('Cannot find channel "latest.yml" update info: HttpError: 404')), "暂未找到可用更新，请稍后重试");

class FakeUpdater extends EventEmitter {
  constructor() {
    super();
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.checkCalls = 0;
    this.downloadCalls = 0;
    this.failFirstCheck = true;
    this.cancelFirstDownload = true;
  }

  setFeedURL(value) { this.feed = value; }

  async checkForUpdates() {
    this.checkCalls += 1;
    this.emit("checking-for-update");
    if (this.failFirstCheck) {
      this.failFirstCheck = false;
      throw new Error("temporary update failure");
    }
    const info = {
      version: "0.2.6-beta.2",
      files: [{ url: "Lworkstation-Setup-0.2.6-beta.2.exe", size: 4096 }],
      releaseDate: "2026-08-26T10:00:00.000Z",
      releaseNotes: "beta 测试更新链验证",
    };
    this.emit("update-available", info);
    return { updateInfo: info };
  }

  downloadUpdate(token) {
    this.downloadCalls += 1;
    if (this.cancelFirstDownload) {
      this.cancelFirstDownload = false;
      return token.createPromise((_resolve, _reject, onCancel) => {
        this.emit("download-progress", { percent: 12 });
        onCancel(() => this.emit("update-cancelled", { version: "0.2.6-beta.2" }));
      });
    }
    this.emit("download-progress", { percent: 64 });
    this.emit("update-downloaded", { version: "0.2.6-beta.2" });
    return Promise.resolve(["C:\\ignored\\update.exe"]);
  }
}

const productionUpdater = new FakeUpdater();
for (const feedConfig of [{ enabled: false, channel: "rc" }, PRODUCTION_FEED_CONFIG, { ...PRODUCTION_FEED_CONFIG, channel: "beta" }]) {
  const rcUpdater = new FakeUpdater();
  let schedules = 0;
  const rcRuntime = createUpdateRuntime({ updater: rcUpdater, CancellationToken, currentVersion: "0.3.0-rc.1", enabled: true, feedConfig,
    setIntervalFn: () => { schedules += 1; }, clearIntervalFn: () => {} });
  rcRuntime.start();
  assert.equal((await rcRuntime.check()).ok, false);
  assert.equal((await rcRuntime.download()).ok, false);
  assert.equal(rcRuntime.snapshot().status, "disabled");
  assert.equal(rcRuntime.feedConfig, null);
  assert.equal(rcRuntime.canInstall(), false);
  assert.equal(rcUpdater.feed, undefined);
  assert.equal(rcUpdater.checkCalls, 0);
  assert.equal(rcUpdater.downloadCalls, 0);
  assert.equal(schedules, 0);
  rcRuntime.stop();
}
const disabledProductionRuntime = createUpdateRuntime({
  updater: productionUpdater,
  CancellationToken,
  currentVersion: "0.2.5",
  enabled: false,
  feedConfig: PRODUCTION_FEED_CONFIG,
});
{
  const rcUpdater = new FakeUpdater();
  const rcRuntime = createUpdateRuntime({ updater: rcUpdater, CancellationToken, currentVersion: "1.0.0-rc.1", enabled: true,
    feedConfig: { ...PRODUCTION_FEED_CONFIG, channel: "rc" } });
  assert.equal(rcRuntime.snapshot().status, "idle");
  assert.equal(rcUpdater.feed.channel, "rc");
  assert.equal(rcUpdater.allowPrerelease, true);
  assert.equal(rcUpdater.allowDowngrade, false);
  for (const version of ["1.0.0", "1.1.0-beta.1", "1.0.0-rc.1"]) {
    rcUpdater.emit("update-available", { version });
    assert.equal(rcRuntime.snapshot().status, "error");
    assert.equal(rcRuntime.canInstall(), false);
  }
  rcUpdater.emit("update-available", { version: "1.0.0-rc.2" });
  assert.equal(rcRuntime.snapshot().availableVersion, "1.0.0-rc.2");
  assert.equal(rcRuntime.canInstall(), false);
}
assert.equal(productionUpdater.feed.provider, "custom");
assert.equal(disabledProductionRuntime.snapshot().status, "disabled");
assert.equal(productionUpdater.allowPrerelease, false);
assert.equal(productionUpdater.channel, "latest");
disabledProductionRuntime.start();
assert.equal(productionUpdater.checkCalls, 0, "disabled production config must not schedule update requests");

const stableBetaUpdater = new FakeUpdater();
const stableBetaRuntime = createUpdateRuntime({
  updater: stableBetaUpdater,
  CancellationToken,
  currentVersion: "0.2.5",
  enabled: true,
  feedConfig: { ...PRODUCTION_FEED_CONFIG, channel: "beta" },
});
assert.equal(stableBetaRuntime.snapshot().status, "disabled", "stable 0.2.5 must not opt into prerelease updates");
assert.equal(stableBetaUpdater.allowPrerelease, false);

const githubBetaUpdater = new FakeUpdater();
const githubBetaRuntime = createUpdateRuntime({
  updater: githubBetaUpdater,
  CancellationToken,
  currentVersion: "0.2.6-beta.1",
  enabled: true,
  feedConfig: { ...PRODUCTION_FEED_CONFIG, channel: "beta" },
});
assert.equal(githubBetaRuntime.snapshot().status, "idle");
assert.equal(githubBetaUpdater.feed.provider, "custom");
assert.equal(githubBetaUpdater.feed.channel, "beta");
assert.equal(githubBetaUpdater.allowPrerelease, true);
assert.equal(githubBetaUpdater.channel, "beta");

const updater = new FakeUpdater();
const observed = [];
let scheduledInterval = null;
const runtime = createUpdateRuntime({
  updater,
  CancellationToken,
  currentVersion: "0.2.6-beta.1",
  enabled: true,
  feedConfig: { provider: "generic", url: "http://127.0.0.1:3210", channel: "beta" },
  allowLoopback: true,
  onState: (state) => observed.push(state),
  now: () => Date.parse("2026-08-26T12:00:00.000Z"),
  setIntervalFn: (callback, delay) => { scheduledInterval = { callback, delay }; return scheduledInterval; },
  clearIntervalFn: () => { scheduledInterval = null; },
});

assert.equal(updater.autoDownload, false);
assert.equal(updater.autoInstallOnAppQuit, false);
assert.equal(updater.allowPrerelease, true, "installed beta builds must allow the controlled beta channel");
assert.equal(updater.channel, "beta");
assert.equal(updater.feed.url, "http://127.0.0.1:3210");

const failedCheck = await runtime.check();
assert.equal(failedCheck.ok, false);
assert.equal(runtime.snapshot().status, "error");
assert.equal(runtime.snapshot().retryAction, "check");

const successfulCheck = await runtime.check();
assert.equal(successfulCheck.ok, true);
assert.equal(runtime.snapshot().status, "available");
assert.equal(runtime.snapshot().availableVersion, "0.2.6-beta.2");
assert.equal(updater.downloadCalls, 0, "available updates must not auto-download");

const firstDownload = runtime.download();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(runtime.snapshot().status, "downloading");
assert.equal(runtime.snapshot().progress, 12);
assert.equal(runtime.cancel().ok, true);
assert.equal((await firstDownload).canceled, true);
assert.equal(runtime.snapshot().status, "canceled");

const retryDownload = await runtime.download();
assert.equal(retryDownload.ok, true);
assert.equal(runtime.snapshot().status, "downloaded");
assert.equal(runtime.snapshot().release.notes, "beta 测试更新链验证", "a download notification containing only the version keeps its description");
assert.equal(runtime.snapshot().release.size, 4096);
assert.equal(runtime.snapshot().progress, 100);
assert.equal(updater.downloadCalls, 2);
assert.equal(runtime.canInstall(), true);
assert.equal(runtime.postpone().ok, true);
assert.match(runtime.snapshot().message, /稍后/);
runtime.beginInstall();
assert.equal(runtime.snapshot().status, 'installing');
assert.equal(runtime.canInstall(), false);
assert.equal((await runtime.check()).ok, false);
runtime.installFailed(Object.assign(new Error('已取消管理员授权，请重试'), { code: '1223' }));
assert.equal(runtime.snapshot().retryAction, 'install');
assert.equal(runtime.canInstall(), true);
assert.equal((await runtime.check()).ok, false);
runtime.beginInstall();
runtime.installFailed(Object.assign(new Error('安装包校验失败，请重新下载'), { code: 'CHECKSUM' }));
assert.equal(runtime.snapshot().retryAction, 'check');
assert.equal(runtime.canInstall(), false);

runtime.start();
assert.equal(scheduledInterval.delay, UPDATE_INTERVAL_MS);
runtime.stop();
assert.equal(scheduledInterval, null);
assert.ok(observed.some((state) => state.status === "available"));
assert.ok(observed.some((state) => state.status === "canceled"));
assert.ok(observed.some((state) => state.status === "downloaded"));

console.log("desktop update runtime tests passed");
