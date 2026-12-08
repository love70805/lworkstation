const card = document.querySelector(".update-card");
const message = document.querySelector("#update-message");
const stateBadge = document.querySelector("#update-state");
const currentVersion = document.querySelector("#current-version");
const latestRow = document.querySelector("#latest-row");
const latestVersion = document.querySelector("#latest-version");
const sizeRow = document.querySelector("#size-row");
const packageSize = document.querySelector("#package-size");
const dateRow = document.querySelector("#date-row");
const releaseDate = document.querySelector("#release-date");
const progressRow = document.querySelector("#progress-row");
const progressBar = document.querySelector("#progress-bar");
const progressValue = document.querySelector("#progress-value");
const notesSection = document.querySelector("#notes-section");
const notesTitle = document.querySelector("#notes-title");
const releaseNotes = document.querySelector("#release-notes");
const releaseNotesAction = document.querySelector("#release-notes-action");
const updateHelp = document.querySelector(".update-help");
const actions = [...document.querySelectorAll("[data-update-action]")];
let latestState = null;
const pendingActions = new Set();
let actionError = '';
let displayedNotes = "";

const statusLabels = {
  disabled: "未启用",
  idle: "待检查",
  checking: "检查中",
  current: "最新",
  available: "可更新",
  downloading: "下载中",
  canceled: "已取消",
  downloaded: "待安装",
  installing: "准备安装",
  error: "异常",
};

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "--";
  return value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(value / 1024)} KB`;
}

function formatDate(value) {
  if (!value) return "--";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "--" : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function requestResize() {
  const style = card ? getComputedStyle(card) : null;
  const borders = style ? parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth) : 0;
  const height = Math.ceil((card?.scrollHeight || 0) + borders) + 8;
  if (height > 0) void window.updatePopover.resize(height);
}

function renderNotes(notes) {
  releaseNotes.hidden = !notes;
  if (notes === displayedNotes) return;
  displayedNotes = notes;
  releaseNotes.replaceChildren();
  let list;
  for (const line of notes.split("\n")) {
    if (line.startsWith("• ")) {
      if (!list) {
        list = document.createElement("ul");
        releaseNotes.append(list);
      }
      const item = document.createElement("li");
      item.textContent = line.slice(2);
      list.append(item);
    } else {
      list = null;
      if (line) {
        const paragraph = document.createElement("p");
        paragraph.textContent = line;
        releaseNotes.append(paragraph);
      }
    }
  }
  releaseNotes.scrollTop = 0;
}

function render(state) {
  if (!state?.update) return;
  latestState = state;
  document.documentElement.dataset.appearance = state.appearance === "dark" ? "dark" : "light";
  const update = state.update;
  const release = update.release || {};
  currentVersion.textContent = update.currentVersion ? `v${String(update.currentVersion).replace(/^v/i, "")}` : "--";
  document.querySelector("#update-channel").textContent = /-rc(?:[.+]|$)/.test(update.currentVersion || "") ? "RC" : /-beta(?:[.+]|$)/.test(update.currentVersion || "") ? "Beta" : "稳定版";
  message.textContent = actionError || update.message || "更新状态不可用";
  stateBadge.textContent = statusLabels[update.status] || "未知";
  stateBadge.dataset.tone = update.status === "error" ? "danger" : ["available", "downloading", "downloaded"].includes(update.status) ? "primary" : "muted";

  latestRow.hidden = !update.availableVersion;
  latestVersion.textContent = update.availableVersion ? `v${String(update.availableVersion).replace(/^v/i, "")}` : "--";
  sizeRow.hidden = !release.size;
  packageSize.textContent = formatBytes(release.size);
  dateRow.hidden = !release.releaseDate;
  releaseDate.textContent = formatDate(release.releaseDate);

  progressRow.hidden = update.status !== "downloading";
  const progress = Math.max(0, Math.min(100, Number(update.progress || 0)));
  progressBar.style.width = `${progress}%`;
  progressValue.textContent = `${Math.round(progress)}%`;

  notesSection.hidden = !release.notes && !release.releaseUrl && !release.size && !release.releaseDate;
  notesTitle.textContent = release.version ? `v${release.version} 更新详情` : "更新详情";
  renderNotes(release.notes || "");
  releaseNotesAction.hidden = !release.releaseUrl;
  releaseNotesAction.textContent = release.notes ? "查看完整说明" : "在发布页查看更新说明";
  updateHelp.hidden = !["downloading", "downloaded"].includes(update.status);
  updateHelp.textContent = update.status === "downloading" ? "关闭浮窗后会继续下载。" : "选择「稍后」后，可从左上角版本号继续安装。";

  const disabled = name => name === 'cancel' ? pendingActions.has('cancel') : pendingActions.size > 0;
  actions.forEach((button) => { button.hidden = true; button.disabled = disabled(button.dataset.updateAction); });
  const show = (...names) => names.forEach((name) => {
    const button = actions.find((entry) => entry.dataset.updateAction === name);
    if (button) { button.hidden = false; button.disabled = disabled(name); }
  });
  const recheck = ["available", "canceled"].includes(update.status)
    || (update.status === "error" && update.retryAction === "download");
  if (recheck || ["idle", "current"].includes(update.status)) {
    actions.find(entry => entry.dataset.updateAction === "check").textContent = recheck ? "重新检查" : "检查更新";
    show("check");
  }
  if (update.status === "available") show("download");
  if (update.status === "downloading") show("cancel");
  if (update.status === "canceled") show("retry");
  if (update.status === "error") show("retry");
  if (update.status === "installing") {
    show("install");
    actions.find(entry => entry.dataset.updateAction === 'install').disabled = true;
  }
  if (update.status === "downloaded") show("postpone", "install");
  requestResize();
}

async function runAction(name) {
  if (name === 'cancel' ? pendingActions.has('cancel') || latestState?.update?.status !== 'downloading' : pendingActions.size > 0) return;
  pendingActions.add(name);
  actionError = '';
  render(latestState);
  try {
    let result;
    if (name === "check") result = await window.updatePopover.check();
    if (name === "download") result = await window.updatePopover.download();
    if (name === "cancel") result = await window.updatePopover.cancel();
    if (name === "retry") {
      if (latestState?.update?.retryAction === "download") result = await window.updatePopover.download();
      else if (latestState?.update?.retryAction === "install") result = await window.updatePopover.install();
      else result = await window.updatePopover.retry();
    }
    if (name === "install") result = await window.updatePopover.install();
    if (name === "postpone") result = await window.updatePopover.postpone();
    if (result?.ok === false && !result.canceled) actionError = result.error || '操作未完成，请重试。';
  } catch (error) {
    actionError = error?.message || '操作未完成，请重试。';
  } finally {
    pendingActions.delete(name);
    if (latestState) render(latestState);
  }
}

actions.forEach((button) => button.addEventListener("click", () => { void runAction(button.dataset.updateAction); }));
releaseNotesAction.addEventListener("click", () => { void window.updatePopover.openReleaseNotes(); });
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  void window.updatePopover.close();
});
notesSection.addEventListener("toggle", requestResize);
window.updatePopover.onState(render);
window.updatePopover.getState().then(render);
window.addEventListener("load", () => { card?.focus(); requestResize(); });
