import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { db, DEFAULT_WORKSPACE_ID, createWorkspaceBackupPayload, deleteMonthlyLedger, previewSalesImports,
  restoreWorkspaceBackupPayload, saveSalesImports, setActiveMemberContext } from './database';
import { attachLedgerOriginal, readLedgerOriginal } from './repositories/ledgerSourceFileRepository';
import { listLedgerSalesSources } from './repositories/salesSourceCoverageRepository';
import { sha256 } from '../domain/profitReports';
import { salesPeriodEvidenceFromValidation, validateSalesRows } from '../lib/salesImport';

beforeEach(async () => { await db.delete(); await db.open(); });
afterEach(async () => { await db.delete(); });
const period = '2026-08';
const mapping = { platformSku: 'SKU', platformSkc: 'SKC', amount: '金额', quantity: '数量' };
async function source(store = '27', amount = 9) {
  const raw = { SKU: 'SKU-' + store, SKC: 'SKC-' + store, '金额': amount, '数量': 3 };
  const file = new Blob(['\uFEFFSKU,SKC,金额,数量,原表备注\r\n' + Object.values(raw).join(',') + ',保留原始列\r\n']);
  const validated = validateSalesRows([raw], mapping, { defaultStore: store, period });
  const item = { itemId: store, fileName: store + ' 店原表.csv', fileHash: await sha256(await file.arrayBuffer()),
    storeName: store, mapping, rows: validated.rows, summary: salesPeriodEvidenceFromValidation(validated, mapping).validationSummary };
  return { file, item };
}
async function commit(sources, archive = true) {
  const items = sources.map(source => source.item);
  const preview = await previewSalesImports({ period, items });
  return saveSalesImports({ period, items, preview, overwriteSignature: preview.targetSignature,
    sourceFiles: archive ? new Map(sources.map(({ item, file }) => [item.itemId, file])) : undefined });
}
it('keeps byte-identical files across duplicates, replacements, JSON backup, restart and monthly deletion', async () => {
  const first = await source(), second = await source('27', 21);
  const initial = await commit([first]);
  const ledgerId = initial.ledgerId, batchId = initial.items[0].batchId;
  expect((await commit([first])).items[0].status).toBe('skipped_duplicate');
  const next = await commit([second]);
  expect(await db.ledgerSourceFiles.count()).toBe(2);
  const sources = await listLedgerSalesSources(ledgerId);
  expect(sources.find(item => item.id === batchId)).toMatchObject({ activeCount: 0, hasOriginal: true });
  expect(sources.find(item => item.id === next.items[0].batchId)).toMatchObject({ activeCount: 1, hasOriginal: true });
  const backup = JSON.parse(JSON.stringify(await createWorkspaceBackupPayload()));
  const corrupted = structuredClone(backup);
  corrupted.tables.ledgerSourceFiles[0].fileBase64 = 'AAAA';
  await expect(restoreWorkspaceBackupPayload(corrupted)).rejects.toThrow('原件内容校验失败');
  await deleteMonthlyLedger(ledgerId);
  expect(await db.ledgerSourceFiles.count()).toBe(0);
  await restoreWorkspaceBackupPayload(backup);
  db.close(); await db.open();
  for (const [id, original] of [[batchId, first], [next.items[0].batchId, second]]) {
    const saved = await readLedgerOriginal(ledgerId, id);
    expect(saved.fileName).toBe(original.item.fileName);
    expect(saved.bytes).toEqual(new Uint8Array(await original.file.arrayBuffer()));
  }
});
it('backfills legacy originals only by digest, preserving financial rows and rejecting foreign ownership', async () => {
  const original = await source();
  const initial = await commit([original], false);
  const ledgerId = initial.ledgerId, batchId = initial.items[0].batchId, rows = await db.salesRows.toArray();
  expect(await listLedgerSalesSources(ledgerId)).toMatchObject([{ hasOriginal: false, canAttach: true }]);
  await expect(attachLedgerOriginal(ledgerId, batchId, new Blob(['同名的另一份文件']))).rejects.toThrow('不一致');
  expect(await db.ledgerSourceFiles.count()).toBe(0);
  await Promise.all([attachLedgerOriginal(ledgerId, batchId, original.file), attachLedgerOriginal(ledgerId, batchId, original.file)]);
  expect(await db.ledgerSourceFiles.count()).toBe(1);
  expect((await db.auditEvents.toArray()).filter(event => event.action === 'attach_ledger_original')).toHaveLength(1);
  expect(await db.salesRows.toArray()).toEqual(rows);
  await setActiveMemberContext({ memberId: 'other-workspace', role: 'finance', workspaceId: DEFAULT_WORKSPACE_ID + '-other' });
  expect(await listLedgerSalesSources(ledgerId)).toEqual([]);
  await expect(readLedgerOriginal(ledgerId, batchId)).rejects.toThrow('无法访问');
  await expect(attachLedgerOriginal(ledgerId, batchId, original.file)).rejects.toThrow('无法访问');
});
it('rolls back all originals and rows if a later file differs, and can repair a legacy duplicate on retry', async () => {
  const first = await source(), second = await source('20');
  await expect(commit([first, { ...second, file: first.file }])).rejects.toThrow('不一致');
  expect(await db.ledgerSourceFiles.count()).toBe(0);
  expect(await db.importBatches.count()).toBe(0);
  expect(await db.salesRows.count()).toBe(0);
  const legacy = await commit([first], false);
  const retry = await commit([first]);
  expect(retry.items[0].status).toBe('skipped_duplicate');
  expect(await db.importBatches.count()).toBe(1);
  expect(await listLedgerSalesSources(legacy.ledgerId)).toMatchObject([{ hasOriginal: true, activeCount: 1 }]);
});
