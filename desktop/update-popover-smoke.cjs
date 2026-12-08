// Isolated renderer fixture; no public feed, download, or installer is invoked.
if (process.type === "renderer") {
  const { ipcRenderer } = require("electron");
  window.__actions = [];
  window.updatePopover = Object.fromEntries(["check", "download", "cancel", "retry", "install", "postpone", "close", "openReleaseNotes"].map(name => [name, async () => { window.__actions.push(name); }]));
  window.updatePopover.resize = height => ipcRenderer.invoke("fixture:resize", height);
  window.updatePopover.onState = () => {};
  window.updatePopover.getState = async () => ({ update: { status: "idle", currentVersion: "0.2.10", message: "尚未检查更新" } });
} else {
  const { app, BrowserWindow, ipcMain, Menu } = require("electron");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "lworkstation-popover-"));
  app.setPath("userData", path.join(output, "profile"));
  app.whenReady().then(async () => {
    // Match the production size limits and paint resizes even on a hidden window.
    Menu.setApplicationMenu(null);
    const window = new BrowserWindow({ width: 376, height: 132, show: false, resizable: false, titleBarStyle: "hidden",
      minWidth: 280, maxWidth: 376, minHeight: 132, maxHeight: 440,
      webPreferences: { preload: __filename, contextIsolation: false, nodeIntegration: true, offscreen: true, backgroundThrottling: false } });
    ipcMain.handle("fixture:resize", (_event, height) => window.setBounds({ width: 376, height: Math.max(132, Math.min(440, height)) }));
    await window.loadFile(path.join(__dirname, "update-popover.html"));
    const cases = {
      idle: ["check"], checking: [], current: ["check"], available: ["check", "download"],
      downloading: ["cancel"], canceled: ["check", "retry"], downloaded: ["install", "postpone"],
      error: ["retry"], disabled: [],
    };
    const evidence = [];
    for (const appearance of ["light", "dark"]) {
      for (const [status, actions] of Object.entries(cases)) {
        const recheck = status === "available" || status === "canceled";
        const state = { appearance, update: { status, currentVersion: recheck ? "2.2.5" : "0.2.10-beta.12",
          availableVersion: recheck ? "2.2.8" : ["downloading", "downloaded"].includes(status) ? "0.2.11-beta.1" : null,
          message: status === "error" ? "更新服务暂时不可用，请稍后重试。".repeat(5) : "更新状态与操作验证", progress: 52, retryAction: status === "canceled" ? "download" : "check",
          release: { notes: "更新说明".repeat(180), size: 100000, releaseDate: "2026-09-10", releaseUrl: "https://github.com/love70805/lworkstation/releases/" } } };
        await window.webContents.executeJavaScript(`render(${JSON.stringify(state)})`);
        await new Promise(resolve => setTimeout(resolve, 100));
        window.webContents.invalidate();
        await window.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        const layout = await window.webContents.executeJavaScript(`({actions:[...document.querySelectorAll('[data-update-action]')].filter(b=>!b.hidden).map(b=>b.dataset.updateAction).sort(), channel:document.querySelector('#update-channel').textContent, overflow:card.scrollWidth>card.clientWidth, verticalOverflow:card.scrollHeight>card.clientHeight})`);
        assert.deepEqual(layout.actions, actions.toSorted());
        assert.equal(layout.channel, recheck ? "稳定版" : "Beta");
        assert.equal(layout.overflow, false);
        if (["idle", "current", "available", "canceled", "downloaded"].includes(status)) assert.equal(layout.verticalOverflow, false, `${status}: short content must not scroll`);
        if (recheck) {
          const check = await window.webContents.executeJavaScript(`(() => {
            const button = document.querySelector('[data-update-action="check"]');
            const rect = button.getBoundingClientRect();
            button.click();
            return { label: button.textContent, clicked: window.__actions.at(-1), visible: rect.top >= 0 && rect.bottom <= innerHeight && button.scrollWidth <= button.clientWidth };
          })()`);
          assert.deepEqual(check, { label: "重新检查", clicked: "check", visible: true });
        }
        for (const action of actions) await window.webContents.executeJavaScript(`runAction(${JSON.stringify(action)})`);
        await window.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        if (["idle", "available", "canceled", "downloaded", "error"].includes(status)) fs.writeFileSync(path.join(output, `${appearance}-${status}.png`), (await window.webContents.capturePage()).toPNG());
        evidence.push({ appearance, status, ...layout, size: window.getSize() });
        if (status === "downloaded") {
          const collapsedHeight = window.getSize()[1];
          await window.webContents.executeJavaScript("notesSection.open = true; requestResize()");
          await new Promise(resolve => setTimeout(resolve, 150));
          const expanded = await window.webContents.executeJavaScript(`({notesScroll:releaseNotes.scrollHeight>releaseNotes.clientHeight, reachable:[...document.querySelectorAll('[data-update-action]')].filter(b=>!b.hidden).every(b=>{const r=b.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight-4;})})`);
          assert.equal(expanded.notesScroll, true);
          assert.equal(expanded.reachable, true);
          await window.webContents.executeJavaScript("notesSection.open = false; requestResize()");
          await new Promise(resolve => setTimeout(resolve, 150));
          assert.equal(await window.webContents.executeJavaScript("card.scrollHeight<=card.clientHeight"), true);
          assert.equal(window.getSize()[1], collapsedHeight);
        }
      }
    }
    const invoked = await window.webContents.executeJavaScript("window.__actions");
    for (const action of ["check", "download", "cancel", "retry", "install", "postpone"]) assert.ok(invoked.includes(action));
    const version = require("./package.json").version;
    const installed = require("./update-runtime.cjs").createInitialUpdateState({ currentVersion: version, enabled: true });
    for (const appearance of ["light", "dark"]) {
      await window.webContents.executeJavaScript(`render(${JSON.stringify({ appearance, update: { ...installed, status: "current", message: "已是最新版本" } })}); notesSection.open = true; requestResize()`);
      await new Promise(resolve => setTimeout(resolve, 150));
      const details = await window.webContents.executeJavaScript(`({title:notesTitle.textContent, text:releaseNotes.textContent, items:releaseNotes.querySelectorAll('li').length, overflow:card.scrollWidth>card.clientWidth})`);
      assert.equal(details.title, `v${version} 更新详情`);
      assert.ok(details.text.includes(installed.release.notes.split("\n")[0].replace(/^• /, "")));
      assert.equal(details.items, installed.release.notes.split("\n").filter(line => line.startsWith("• ")).length);
      assert.equal(details.overflow, false);
      fs.writeFileSync(path.join(output, `${appearance}-release-notes.png`), (await window.webContents.capturePage()).toPNG());
    }
    fs.writeFileSync(path.join(output, "result.json"), JSON.stringify({ ok: true, evidence, invoked }, null, 2));
    console.log(`Popover renderer smoke passed: ${output}`);
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
