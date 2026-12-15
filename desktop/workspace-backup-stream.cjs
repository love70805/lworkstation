const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

// Only the native process can issue a source. IPC callers receive a short-lived
// id scoped to their main frame, never a file name or file-system capability.
const source = Symbol('workspace tables');
const isStream = input => Boolean(input?.[source]);
const makeStream = (fileName, payload, body) => ({ fileName, payload, [source]: body });
const hash = () => createHash('sha256');
const invalid = () => Error('备份分块不完整或顺序不符，请重试。');

async function scan(file, operations, consume) {
  const handle = await operations.open(file, 'r');
  const sha = hash(), buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      const bytes = buffer.subarray(0, bytesRead);
      sha.update(bytes);
      if (consume) await consume(bytes);
    }
    return sha.digest('hex');
  } finally { await handle.close(); }
}

function createBackupTransfers(directory, operations = fs) {
  const pending = new Map();
  let initialized;
  async function initialize() {
    // This directory belongs to this edition's single-instance profile.
    // Only unpublished transfers are disposable, never restore journals.
    const files = await operations.readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of files) {
      if (/^tables-[a-f0-9-]{36}\.part$/.test(name)) await operations.unlink(path.join(directory, name)).catch(() => {});
    }
  }
  function cleanInterrupted() {
    initialized ??= initialize().catch(error => { initialized = null; throw error; });
    return initialized;
  }
  async function discard(item) {
    if (!pending.delete(item.id)) return;
    clearTimeout(item.timer);
    item.frame.removeListener?.('destroyed', item.expire);
    await item.handle?.close().catch(() => {});
    await operations.unlink(item.file).catch(() => {});
  }
  function keep(item) {
    clearTimeout(item.timer);
    item.timer = setTimeout(item.expire, 10 * 60_000);
    item.timer.unref?.();
  }
  async function begin(frame) {
    await cleanInterrupted();
    await operations.mkdir(directory, {recursive:true});
    if (pending.size >= 2) throw Error('已有完整备份或恢复正在进行。');
    const id = randomUUID(), file = path.join(directory, 'tables-' + id + '.part');
    const item = { id, frame, file, sequence:0, counts:new Map(), sha:hash(), parts:[], busy:true };
    item.expire = () => { if (!item.claimed && !item.busy) void discard(item); };
    pending.set(id, item);
    try {
      item.handle = await operations.open(file, 'wx', 0o600);
      item.write = async text => { item.sha.update(text); await item.handle.writeFile(text, 'utf8'); };
      await item.write('{\n');
      item.busy = false;
      frame.once?.('destroyed', item.expire);
      keep(item);
      return { ok:true, transferId:id };
    } catch (error) { await discard(item); throw error; }
  }
  function acquire(frame, id) {
    const item = pending.get(id);
    if (!item || item.frame !== frame || item.busy || item.claimed) throw invalid();
    item.busy = true;
    clearTimeout(item.timer);
    return item;
  }
  async function transfer(frame, input = {}) {
    if (input.action === 'begin') return begin(frame);
    if (input.action === 'abort' && !pending.has(input.transferId)) return {ok:true};
    const item = acquire(frame, input.transferId);
    try {
      if (input.action === 'abort') { await discard(item); return {ok:true}; }
      const { name, text, sequence, more } = input;
      if (input.action !== 'append' || sequence !== item.sequence++ || !/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(name)
        || typeof name !== 'string' || typeof text !== 'string' || !text || text.length > 1024 * 1024
        || /[\r\n]/.test(text) || (item.parts.length && item.partName !== name)) throw invalid();
      item.partName = name;
      item.parts.push(text);
      if (!more) {
        const json = item.parts.join('');
        item.parts.length = 0;
        let rows;
        try { rows = JSON.parse(json); } catch { throw invalid(); }
        if (json[0] !== '[' || !json.endsWith(']') || !Array.isArray(rows)
          || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw invalid();
        if (item.name !== name) {
          if (item.counts.has(name)) throw invalid();
          await item.write((item.name ? ']\n,' : '') + JSON.stringify(name) + ':[\n');
          item.name = name;
          item.counts.set(name, 0);
        }
        const count = item.counts.get(name);
        if (rows.length) await item.write((count ? ',' : '') + json.slice(1, -1) + '\n');
        item.counts.set(name, count + rows.length);
      }
      keep(item);
      return { ok:true };
    } catch (error) { await discard(item); throw error; }
    finally { item.busy = false; }
  }
  async function use(frame, request, run) {
    if (!request?.transferId) return run(request);
    const item = acquire(frame, request.transferId);
    item.claimed = true;
    try {
      const { header, fileName, sequence } = request;
      const expected = header?.manifest?.tableCounts;
      if (item.parts.length || sequence !== item.sequence || !item.name || header?.format !== 'shopeers-local-backup'
        || header.formatVersion !== 2 || ['tables','desktopInbox','backupLayout','backupSha256'].some(key => Object.hasOwn(header,key))
        || !expected || Object.keys(expected).length !== item.counts.size
        || [...item.counts].some(([name, n],index) => expected[name] !== n || Object.keys(expected)[index] !== name)
        || [...item.counts.values()].reduce((a,b) => a+b, 0) !== header.recordCount) throw invalid();
      await item.write(']\n}\n');
      await item.handle.close();
      item.handle = null;
      return await run(makeStream(fileName, header, { file:item.file, sha256:item.sha.digest('hex') }));
    } finally { await discard(item); }
  }
  return { transfer, use, cleanInterrupted };
}

// Keep the v2 JSON object and its arrays readable by older clients. New readers
// can verify and parse each batch without building a single giant string.
async function writeStream(handle, input, operations) {
  const body = input[source], full = hash();
  let sizeBytes = 0;
  const write = async bytes => {
    full.update(bytes);
    sizeBytes += Buffer.byteLength(bytes);
    await handle.writeFile(bytes);
  };
  await write('{"backupLayout":"tables-v1",\n' + JSON.stringify(input.payload).slice(1,-1) + ',\n"tables":');
  if (await scan(body.file, operations, write) !== body.sha256) throw invalid();
  const checksum = full.copy().digest('hex');
  await write(',"backupSha256":"' + checksum + '"}');
  return { sizeBytes, sha256:full.digest('hex') };
}

module.exports = { createBackupTransfers, isStream, makeStream, bodyOf: input => input[source], writeStream, fileDigest:scan };
