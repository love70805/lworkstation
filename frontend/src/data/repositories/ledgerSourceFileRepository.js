import { db } from '../db/clientDatabase';
import { getActiveMemberContext } from './selectionRepository';
import { sha256 } from '../../domain/profitReports';
import { base64ToBytes, bytesToBase64 } from '../../lib/profitReportWorkbook';

export const hasSourceDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

export async function encodeLedgerOriginal(file, expectedHash) {
  if (!hasSourceDigest(expectedHash) || !file?.arrayBuffer) throw new Error('缺少可核对的原始台账或文件指纹。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const fileHash = await sha256(bytes);
  if (fileHash !== expectedHash.toLowerCase()) throw new Error('所选文件与导入时的原件内容不一致，请选择当时使用的文件。');
  return { fileHash, size: bytes.length, fileBase64: bytes.toBase64?.() ?? bytesToBase64(bytes) };
}

async function verifiedBytes(record) {
  let bytes;
  try { bytes = base64ToBytes(record.fileBase64); } catch { /* Report the source-specific error below. */ }
  if (!bytes || bytes.length !== record.size || await sha256(bytes) !== record.fileHash) {
    throw new Error('台账原件内容校验失败，请核对原始文件或完整备份。');
  }
  return bytes;
}

async function ownedSource(ledgerId, batchId, write) {
  const [member, ledger, batch] = await Promise.all([getActiveMemberContext(), db.ledgers.get(ledgerId), db.importBatches.get(batchId)]);
  if (!ledger || ledger.workspaceId !== member.workspaceId || !batch || batch.ledgerId !== ledgerId ||
      (batch.workspaceId && batch.workspaceId !== ledger.workspaceId) || (batch.period && batch.period !== ledger.period) ||
      batch.status !== 'completed' || (write && !['admin','finance'].includes(member.role))) {
    throw new Error('当前成员无法访问此账本来源。');
  }
  if (!hasSourceDigest(batch.fileHash)) throw new Error('此旧批次缺少原文件指纹，无法核验原件。');
  return { workspaceId: ledger.workspaceId, batch, fileHash: batch.fileHash.toLowerCase() };
}

export async function readLedgerOriginal(ledgerId, batchId) {
  const { record, fileName } = await db.transaction('r', db.settings, db.ledgers, db.importBatches, db.ledgerSourceFiles, async () => {
    const { workspaceId, batch, fileHash } = await ownedSource(ledgerId, batchId, false);
    const record = await db.ledgerSourceFiles.get([ledgerId, fileHash]);
    if (!record || record.workspaceId !== workspaceId) throw new Error('这次导入尚未留存原件。');
    return { record, fileName: batch.fileName };
  });
  return { fileName, bytes: await verifiedBytes(record) };
}

export async function attachLedgerOriginal(ledgerId, batchId, file) {
  const initial = await ownedSource(ledgerId, batchId, true);
  const encoded = await encodeLedgerOriginal(file, initial.fileHash);
  return db.transaction('rw', db.settings, db.ledgers, db.importBatches, db.ledgerSourceFiles, db.auditEvents, async () => {
    const { workspaceId, fileHash } = await ownedSource(ledgerId, batchId, true);
    if (workspaceId !== initial.workspaceId || fileHash !== encoded.fileHash) throw new Error('台账来源已变化，请重新选择。');
    if (await db.ledgerSourceFiles.where(':id').equals([ledgerId, fileHash]).count()) return;
    await db.ledgerSourceFiles.add({ workspaceId, ledgerId, ...encoded });
    const member = await getActiveMemberContext();
    await db.auditEvents.add({ workspaceId, objectType: 'sales_import_batch', objectId: batchId, action: 'attach_ledger_original',
      actorId: member.memberId, createdAt: new Date().toISOString(), after: { ledgerId, fileHash } });
  });
}

export async function validateLedgerOriginalBackup(tables) {
  const files = tables.ledgerSourceFiles ?? [];
  if (!files.length) return;
  const owners = new Map(tables.ledgers.map(ledger => [ledger.id, ledger.workspaceId]));
  const sources = new Set(tables.importBatches.filter(batch => batch.status === 'completed' && hasSourceDigest(batch.fileHash) &&
    (!batch.workspaceId || batch.workspaceId === owners.get(batch.ledgerId))).map(batch => JSON.stringify([batch.ledgerId, batch.fileHash.toLowerCase()])));
  for (const record of files) {
    if (!record?.workspaceId || owners.get(record.ledgerId) !== record.workspaceId ||
        !sources.delete(JSON.stringify([record.ledgerId, record.fileHash]))) throw new Error('备份中的台账原件缺少有效来源或出现重复。');
    await verifiedBytes(record);
  }
}
