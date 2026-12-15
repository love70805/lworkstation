import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const PART = 1024 * 1024;
const LAYOUT = '{"backupLayout":"tables-v1",';
const damaged = () => new Error('备份文件不完整或校验失败，请选择未经改动的备份原件。');

export async function withBackupTransfer(runtime, source, run, onProgress) {
  const send = async input => {
    const result = await runtime.backupChunk(input);
    if (!result?.ok) throw new Error(result?.error || '无法完成本机备份分块。');
    return result;
  };
  const { transferId } = await send({ action:'begin' });
  if (!transferId) throw new Error('未取得本机备份编号。');
  let sequence = 0, count = 0;
  async function sendBatch(name, text) {
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + PART);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      await send({action:'append', transferId, name, sequence:sequence++, text:text.slice(offset,end), more:end < text.length});
      offset = end;
    }
  }
  async function writeRows(name, rows) {
    let batch = [], length = 0;
    for (const row of rows) {
      const text = JSON.stringify(row);
      if (length && length + text.length > PART) {
        await sendBatch(name, '[' + batch.join(',') + ']');
        batch = []; length = 0;
      }
      batch.push(text); length += text.length + 1;
    }
    await sendBatch(name, '[' + batch.join(',') + ']');
    count += rows.length;
    onProgress?.('正在整理备份，已读取 ' + count.toLocaleString('zh-CN') + ' 条记录');
  }
  try {
    const payload = typeof source === 'function' ? await source({writeRows}) : source;
    const {tables, ...header} = payload;
    delete header.desktopInbox;
    if (tables) {
      const names = Object.keys(header.manifest.tableCounts);
      if (names.length !== Object.keys(tables).length) throw damaged();
      for (const name of names) {
        if (!Array.isArray(tables[name])) throw damaged();
        await writeRows(name, tables[name]);
      }
    }
    onProgress?.('正在保存并校验备份…');
    return await run(payload, {transferId, header, sequence});
  } finally {
    // The desktop consumes the id on success or cancellation. A renderer
    // exception before handoff must also discard any unfinished staging data.
    try { await runtime.backupChunk({action:'abort',transferId}); } catch { /* cleaned up on desktop expiry */ }
  }
}

async function* readLines(file, onProgress) {
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let rest = '', progress = -1;
  for (let start = 0; start < file.size; start += PART) {
    const end = Math.min(start + PART, file.size);
    const bytes = await file.slice(start, end).arrayBuffer();
    const lines = decoder.decode(bytes, {stream:end < file.size}).split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    yield* lines;
    const percent = Math.floor(end * 100 / file.size);
    if (percent !== progress) onProgress?.('读取并校验备份 ' + percent + '%');
    progress = percent;
  }
  yield rest;
}

// The file remains an ordinary v2 JSON object. Read each unescaped LF as a
// framing boundary and verify the byte stream before offering a restore.
export async function readWorkspaceBackupFile(file, onProgress) {
  const start = file.slice?.(0, 64);
  if (!start?.arrayBuffer || !new TextDecoder().decode(await start.arrayBuffer()).startsWith(LAYOUT)) {
    const payload = JSON.parse(await file.text());
    if (payload?.backupLayout !== undefined || payload?.backupSha256 !== undefined) throw damaged();
    return payload;
  }
  const hash = sha256.create(), encoder = new TextEncoder();
  const lines = readLines(file, onProgress);
  async function read() {
    const {value,done} = await lines.next();
    if (done) throw damaged();
    hash.update(encoder.encode(value + '\n'));
    return value;
  }
  try {
    if (await read() !== LAYOUT) throw damaged();
    const meta = await read();
    if (!meta.endsWith(',')) throw damaged();
    const header = JSON.parse('{' + meta.slice(0,-1) + '}');
    if (await read() !== '"tables":{' || !header.manifest?.tableCounts) throw damaged();
    const tables = {};
    for (const [name, size] of Object.entries(header.manifest.tableCounts)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(name) || !Number.isSafeInteger(size) || size < 0
        || await read() !== (Object.keys(tables).length ? ',' : '') + JSON.stringify(name) + ':[') throw damaged();
      const rows = tables[name] = [];
      for (;;) {
        const line = await read();
        if (line === ']') break;
        if (!line || line.startsWith(',') !== Boolean(rows.length)) throw damaged();
        const batch = JSON.parse('[' + (rows.length ? line.slice(1) : line) + ']');
        if (!batch.length || rows.length + batch.length > size) throw damaged();
        for (const row of batch) rows.push(row);
      }
      if (rows.length !== size) throw damaged();
    }
    if (await read() !== '}' || (await lines.next()).value !== ',"backupSha256":"' + bytesToHex(hash.digest()) + '"}'
      || !(await lines.next()).done) throw damaged();
    return { ...header, tables };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw damaged();
    throw error;
  } finally { hash.destroy(); await lines.return(); }
}
