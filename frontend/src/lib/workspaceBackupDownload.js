import { withWorkspaceReset } from './workspaceBackgroundTasks';
import { withBackupTransfer } from './workspaceBackupStream';
import { getDesktopRuntime } from './desktopRuntime';

export function serializeWorkspaceBackup(payload) {
  let json;
  try { json = JSON.stringify(payload); }
  catch(error) {
    if(error instanceof RangeError)throw new Error('备份数据超过当前单个 JSON 可生成的大小，文件未保存。');
    throw error;
  }
  return {
    json,
    sizeBytes: new Blob([json]).size,
  };
}

export async function withBackupRequest(source, run, onProgress) {
  const runtime = getDesktopRuntime();
  if (runtime?.desktop && runtime.backupChunk && (typeof source === 'function'
    || (source?.format === 'shopeers-local-backup' && source.formatVersion === 2 && source.manifest))) {
    return withBackupTransfer(runtime, source, run, onProgress);
  }
  const payload = typeof source === 'function' ? await source() : source;
  return run(payload, serializeWorkspaceBackup(payload));
}

export async function downloadWorkspaceBackup(source, { prefix = "shopeers-backup", onCaptured, onProgress, onPayload } = {}) {
  return withBackupRequest(source, (payload, request) => {
    onPayload?.(payload);
    return saveBackup(payload, request, prefix, onCaptured);
  }, onProgress);
}

async function saveBackup(payload, request, prefix, onCaptured) {
  const generatedAt = new Date(payload.generatedAt ?? Date.now());
  const date = [
    generatedAt.getFullYear(),
    String(generatedAt.getMonth() + 1).padStart(2, "0"),
    String(generatedAt.getDate()).padStart(2, "0"),
  ].join("-");
  const fileName = `${prefix}-${date}.json`;
  const runtime = getDesktopRuntime();
  if (runtime?.desktop) {
    if (!runtime.saveBackup) return { status: 'failed', error: '当前桌面尚不支持保存确认，请更新并重启后重试。' };
    try {
      const receipt = await runtime.saveBackup({ fileName, ...request }, onCaptured);
      if (!['saved', 'canceled', 'failed'].includes(receipt?.status)) return { status: 'failed', error: '未取得有效的文件保存结果。' };
      return receipt;
    } catch (error) { return { status: 'failed', error: error.message || '备份保存失败。' }; }
  }
  const {json, sizeBytes} = request;
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return { status: 'requested', fileName, sizeBytes };
}

export async function createAndDownloadWorkspaceBackup(createPayload, options) {
  let download;
  const payload = await withWorkspaceReset(async () => {
    let workspace;
    let onCaptured;
    const captured = new Promise(resolve => { onCaptured = resolve; });
    download = downloadWorkspaceBackup(createPayload, { ...options, onCaptured, onPayload:value=>{workspace=value;} });
    // Desktop releases both snapshots before opening the save dialog. An
    // early failure, browser download or older bridge settles via the receipt.
    await Promise.race([captured, download]);
    return workspace;
  });
  return { payload, download: await download };
}

export function requireSavedWorkspaceBackup(receipt) {
  if (receipt?.status === 'saved') return receipt;
  if (receipt?.status === 'canceled') throw new Error('已取消保存回滚备份，未执行恢复。');
  if (receipt?.status === 'requested') throw new Error('浏览器无法确认回滚备份已保存，未执行恢复。请在桌面工作站恢复，或确认已有独立备份后关闭回滚保护。');
  throw new Error(receipt?.error || '回滚备份未保存，未执行恢复。');
}

export function backupSaveMessage(receipt) {
  if (receipt?.status === 'canceled') return '已取消保存备份。';
  if (receipt?.status === 'requested') return `已请求下载 ${receipt.fileName}，请确认文件保存完成；本次未登记为已保存备份。`;
  if (receipt?.status === 'failed') throw new Error(receipt.error || '备份保存失败。');
  return null;
}
