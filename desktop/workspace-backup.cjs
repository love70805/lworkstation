const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isStream, writeStream, fileDigest } = require('./workspace-backup-stream.cjs');

function checkBackupFile(input) {
  if (!input || (!isStream(input) && typeof input.json !== 'string') || typeof input.fileName !== 'string'
    || !/^[\p{L}\p{N}_. -]+\.json$/u.test(input.fileName) || input.fileName.length > 160
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(input.fileName)) throw Error('备份保存请求无效。');
  if (isStream(input)) return input;
  const sizeBytes = Buffer.byteLength(input.json, 'utf8');
  if (sizeBytes > 512 * 1024 * 1024) throw Error('备份超过单文件保存上限（512 MB）。');
  return { fileName: input.fileName, json: input.json, sizeBytes };
}

function validateBackupRequest(input) {
  const file = checkBackupFile(input);
  if (isStream(file)) return file;
  const payload = JSON.parse(input.json);
  if (!['shopeers-local-backup', 'shopeers-cloud-seed'].includes(payload?.format)
    || !(payload.formatVersion===1||payload.format==='shopeers-local-backup'&&payload.formatVersion===2) || !payload.tables || typeof payload.tables !== 'object'
    || Array.isArray(payload.tables)) throw Error('只能保存 Lworkstation JSON 备份或种子包。');
  return { ...file, payload };
}

function createBackupSaver({ showSaveDialog, operations = fs, isTrusted = () => true, defaultDirectory, productName = 'Lworkstation', validateRequest = validateBackupRequest }) {
  let saving = false;
  return async function saveBackup(input) {
    if (saving) return { status: 'failed', error: '已有备份正在保存，请完成后再试。' };
    if (!isTrusted()) return { status: 'failed', error: '无效的工作站请求。' };
    saving = true;
    let stagingPath;
    let handle;
    try {
      const backup = validateRequest(input);
      if (defaultDirectory) await operations.mkdir(defaultDirectory, { recursive: true });
      const selected = await showSaveDialog({
        title: '保存 ' + productName + ' 备份',
        defaultPath: defaultDirectory ? path.join(defaultDirectory, backup.fileName) : backup.fileName,
        filters: [{ name: 'JSON 备份', extensions: ['json'] }],
        properties: ['showOverwriteConfirmation', 'createDirectory'],
      });
      if (selected.canceled || !selected.filePath) return { status: 'canceled' };
      if (!isTrusted()) throw Error('工作站已离开当前页面，未保存备份。');
      const target = path.resolve(selected.filePath);
      if (path.extname(target).toLowerCase() !== '.json') throw Error('请使用 .json 扩展名保存备份。');
      stagingPath = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
      handle = await operations.open(stagingPath, 'wx', 0o600);
      const streamed = isStream(backup) ? await writeStream(handle, backup, operations) : null;
      if (!streamed) await handle.writeFile(backup.json, 'utf8');
      const sizeBytes = streamed?.sizeBytes ?? backup.sizeBytes;
      await handle.sync();
      const stat = await handle.stat();
      if (stat.size !== sizeBytes) throw Error('备份文件未完整写入。');
      await handle.close();
      handle = null;
      if (streamed && await fileDigest(stagingPath, operations) !== streamed.sha256) throw Error('备份回读校验失败。');
      if (!isTrusted()) throw Error('工作站已离开当前页面，未保存备份。');
      await operations.rename(stagingPath, target);
      stagingPath = null;
      return { status: 'saved', fileName: path.basename(target), sizeBytes, ...(streamed && {sha256:streamed.sha256}) };
    } catch (error) {
      return { status: 'failed', error: `备份未保存：${error.message}` };
    } finally {
      try { await handle?.close(); } catch {}
      if (stagingPath) { try { await operations.unlink(stagingPath); } catch {} }
      saving = false;
    }
  };
}

module.exports = { checkBackupFile, createBackupSaver, validateBackupRequest };
