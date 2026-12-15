import Dexie from 'dexie';
import { buildCloudSeedPayload } from "../../domain/cloudSeed";
import { CLOUD_SEED_TABLES } from "../../domain/cloudSeed";
import { REPORT_TABLES } from "../../domain/profitReports";
import { replaySyncRecoveryPayload } from "../../domain/syncRecovery";
import { clearDesktopInboxData } from "../../lib/clearDesktopInboxData";
import { clearAllCostDrafts,captureCostDrafts } from "../../lib/costMatchingDraft";
import {callWorkspaceSafety,prepareDesktopRestore} from '../../lib/workspaceSafety';
import {DESKTOP_RESTORE_COMMIT,WORKSPACE_CLEAR_CONFIRMATION} from '../../../../integrations/contracts/desktop-inbox-backup.mjs';
import applicationPackage from '../../../package.json';
import { withWorkspaceReset, setWorkspaceRecoveryError } from "../../lib/workspaceBackgroundTasks";
import { captureBusinessPreferences, preparePreferenceRestore, applyPreferenceRestore, finishPreferenceRestore,
  readPreferenceRestoreJournal, PREFERENCE_RESTORE_COMMIT, clearBusinessPreferences } from '../../lib/businessPreferencesBackup';
import {
  validateWorkspaceBackupPayload,
  WORKSPACE_BACKUP_FORMAT,
  WORKSPACE_BACKUP_VERSION,
  createWorkspaceBackupManifest,
} from "../../domain/workspaceBackup";
import { buildWorkspaceOperationalSummary } from "../../domain/workspaceSummary";
import { db, CLIENT_DATABASE_BACKUP_SCHEMAS } from "../db/clientDatabase";
import { prepareWorkspaceBackupForRestore } from '../backupMigration';
import { withVerifiedLedgerCostSummaries } from "./profitRepository";
import { inventoryLowestRevision } from '../db/inventoryRevisions';
import { cachedDerived, observeSourceRevision, sourceRevision, observeTableRevision, tableRevisionReader, assertSourceRevision, retrySourceRead } from "../db/derivedCache";
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_NAME,
} from "../db/constants";
import {
  ensureDefaultWorkspace,
  getActiveMemberContext,
  selectionRecordVisible,
} from "./selectionRepository";
let lastNavigationSummary;
export async function getWorkspaceOperationalSummary({ includeRecordCount = true, navigationOnly = false } = {}) {
  return retrySourceRead(async () => {
    const observable = await observeSourceRevision();
    const revision = sourceRevision();
    const context = await getActiveMemberContext();
    assertSourceRevision(revision);
    const scope = [context.workspaceId, context.memberId, context.role];
    const key = JSON.stringify([revision, ...scope]);
    if (navigationOnly) {
      if (observable && lastNavigationSummary?.key === key) return lastNavigationSummary.value;
      const captures = (await summaryProjection('captures')).filter(row => selectionRecordVisible(row, context));
      assertSourceRevision(revision);
      return { ...buildWorkspaceOperationalSummary({ captures }), navigationOnly: true, recordCount: null };
    }
    const compute = () => readWorkspaceOperationalSummary(context, observable, includeRecordCount);
    const summary = observable ? await cachedDerived({
      scope, formula: includeRecordCount ? "workspace-operational-summary@7-ready-months" : "workspace-shell-summary@5-ready-months",
      revision, compute, navigation: !includeRecordCount,
    }) : await compute();
    assertSourceRevision(revision);
    const {pendingCaptureCount, blockedCaptureCount, latestCaptureAt, missingCostCount, latestOpenLedger} = summary;
    lastNavigationSummary = {key, value: {pendingCaptureCount, blockedCaptureCount, latestCaptureAt, missingCostCount,
      latestOpenLedger: latestOpenLedger && {id:latestOpenLedger.id, period:latestOpenLedger.period, status:latestOpenLedger.status, updatedAt:latestOpenLedger.updatedAt}, recordCount:null}};
    return summary;
  });
}

// These counters never need images, product drafts or immutable purchase
// evidence. Cache compact projections against the actual table revision so
// unrelated audit/receipt updates do not clone the catalog on every page.
async function summaryProjection(name) {
  const table=db.table(name),revisionReader=tableRevisionReader(name);
  await observeTableRevision(name);
  await table.count(); // Independent live-query dependency if the sidecar fails.
  const compute=async()=>{
    const rows=[];
    await table.each(row=>{
      const fields=['id','workspaceId','status','visibility','ownerId','productId','capturedAt','updatedAt','createdAt'];
      const value=Object.fromEntries(fields.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
      if(name==='captures')value.validation={blockingCount:Number(row.validation?.blockingCount??0),blocking:row.validation?.blocking?.length?[true]:[]};
      if(name==='captures'&&row.blockingIssues?.length)value.blockingIssues=[true];
      rows.push(value);
    });
    return rows;
  };
  const revision=revisionReader();
  return revision?cachedDerived({scope:[],formula:`workspace-summary-projection@1:${name}`,revision,revisionReader,boundedMemory:true,compute}):compute();
}

async function cachedWorkspaceCount(table,context,ledgerIds) {
  const revisionReader=tableRevisionReader(table.name);
  await observeTableRevision(table.name);
  // Counting primary keys observes equal-count value changes without reading
  // large records. Ledger ownership remains part of the legacy cost key.
  await table.count();
  const compute=()=>table.name==='erpCostRows'
    ?table.where('ledgerId').anyOf(ledgerIds).filter(row=>!row.workspaceId||row.workspaceId===context.workspaceId).count()
    :table.where('workspaceId').equals(context.workspaceId).count();
  const revision=revisionReader();
  return revision?cachedDerived({scope:[context.workspaceId,...(table.name==='erpCostRows'?[ledgerIds.toSorted()]:[])],formula:`workspace-summary-count@1:${table.name}`,revision,revisionReader,boundedMemory:true,compute}):compute();
}

// A report export or a change to a deduction does not change cost coverage.
// Retain one compact entry across those actions, including the stores already
// verified during the ownership pass. Never cache uncommitted projections.
const settingsVersion = tableRevisionReader('settings');
const coverageVersion = () => JSON.stringify([inventoryLowestRevision(), settingsVersion() || sourceRevision()]);
async function checkedMonths(workspaceId, ledgers, observable, revision) {
  const compute = async () => {
    const storesByLedger = new Map();
    const salesVersion = tableRevisionReader('salesRows')();
    const verifiedLedgers = await withVerifiedLedgerCostSummaries(ledgers, { storesByLedger });
    const readyMonths = verifiedLedgers
      .filter(ledger => ledger.workspaceId === workspaceId && ledger.status === 'ready' && !ledger.costSummary?.missingCount)
      .map(({ id, period }) => salesVersion && storesByLedger.has(id)
        ? { id, period, salesVersion, stores:storesByLedger.get(id) } : { id, period });
    return {verifiedLedgers,readyMonths};
  };
  if (!observable || Dexie.currentTransaction) return compute();
  return cachedDerived({formula:'workspace-cost-months@1',scope:[workspaceId,ledgers.map(ledger=>ledger.id)],
    revision, revisionReader:coverageVersion, compute, navigation:true});
}

async function readWorkspaceOperationalSummary(context, observable, includeRecordCount) {
  const inWorkspace = (record) => record.workspaceId === context.workspaceId;
  const version = coverageVersion();
  const ledgers = await db.ledgers.where("workspaceId").equals(context.workspaceId).toArray();
  const ledgerIds = ledgers.map((ledger) => ledger.id);
  const [captures, products, platformSkus, latestActivity, tableCountEntries] = await Promise.all([
    summaryProjection('captures'),
    summaryProjection('products'),
    summaryProjection('platformSkus'),
    // The shell displays one timestamp, not the immutable audit payloads.
    db.auditEvents.orderBy("createdAt").reverse().filter(inWorkspace).first(),
    includeRecordCount ? Promise.all(db.tables.map(async (table) => {
      if (table.name === "workspaces") return [table.name, await table.where("id").equals(context.workspaceId).count()];
      // Settings are device metadata. Keep their existing global count semantics.
      if (table.name === "settings") return [table.name, await table.count()];
      if (table.name === "salesRows" && observable) {
        // Indexed workspace counts still walk a million index entries. Catalog
        // saves cannot change this count; all ledger/context writes invalidate
        // the conservative financial-source version before and after commit.
        const count = await cachedWorkspaceCount(table,context,ledgerIds);
        return [table.name, count];
      }
      if (table.schema.idxByName.workspaceId) return [table.name, await table.where("workspaceId").equals(context.workspaceId).count()];
      // Legacy ERP rows have no workspace index; derive ownership through their ledger.
      if (table.name === "erpCostRows") return [table.name, await cachedWorkspaceCount(table,context,ledgerIds)];
      return [table.name, 0];
    })) : [],
  ]);

  const visibleProducts = products.filter((product) => selectionRecordVisible(product, context));
  const visibleProductIds = new Set(visibleProducts.map((product) => product.id));
  const visibleCaptures = captures.filter((capture) => selectionRecordVisible(capture, context));
  const visibleSkus = platformSkus.filter((sku) => (
    (inWorkspace(sku) || (!sku.workspaceId && sku.productId && visibleProductIds.has(sku.productId)))
    && (!sku.productId || visibleProductIds.has(sku.productId))
  ));
  const tableCounts = Object.fromEntries(tableCountEntries);
  tableCounts.products = visibleProducts.length;
  tableCounts.captures = visibleCaptures.length;
  tableCounts.platformSkus = visibleSkus.length;
  const { verifiedLedgers, readyMonths } = await checkedMonths(context.workspaceId, ledgers, observable, version);

  const summary = buildWorkspaceOperationalSummary({
    captures: visibleCaptures,
    products: visibleProducts,
    platformSkus: visibleSkus,
    ledgers: verifiedLedgers.filter(inWorkspace),
    auditEvents: latestActivity ? [{ createdAt: latestActivity.createdAt }] : [],
    tableCounts,
  });
  // Let the dashboard check deductions after the first view. The app shell
  // only needs the compact list and should not scan all months on navigation.
  return { ...summary, readyMonths, recordCount: includeRecordCount ? summary.recordCount : null };
}

const backupBatchSize = name => ['profitReports','ledgerSourceFiles','erpCostInbox','auditEvents'].includes(name) ? 8 : 1000;

async function captureBackupTables(writeRows) {
  if (!writeRows) return Object.fromEntries(await Promise.all(db.tables.map(async table => [table.name,await table.toArray()])));
  const tables = {};
  for (const table of db.tables) {
    const limit = backupBatchSize(table.name);
    let lastKey, length = 0;
    for (;;) {
      const collection = lastKey === undefined ? table.toCollection() : table.where(':id').above(lastKey);
      const rows = await collection.limit(limit).toArray();
      if (!rows.length && length) break;
      // Keep one consistent read transaction across IPC, including compound
      // primary keys and empty tables. Only the workspace ids outlive a page.
      await Dexie.waitFor(writeRows(table.name, rows));
      if (table.name === 'workspaces') (tables.workspaces ??= []).push(...rows.map(({id}) => ({id})));
      length += rows.length;
      if (rows.length < limit) break;
      lastKey = Dexie.getByKeyPath(rows.at(-1), table.schema.primKey.keyPath);
      if (lastKey === undefined) throw new Error('备份表主键缺失，请重试。');
    }
    tables[table.name] ??= {length};
  }
  return tables;
}

export async function createWorkspaceBackupPayload({writeRows} = {}) {
  if (readPreferenceRestoreJournal()) throw new Error('上次业务筛选配置恢复尚未完成，请先重试恢复检查。');
  if(await db.settings.get(DESKTOP_RESTORE_COMMIT))throw new Error('上次完整恢复尚未完成，请先重试恢复检查。');
  await ensureDefaultWorkspace();
  const generatedAt = new Date().toISOString();
  const tables = await db.transaction("r", db.tables, () => captureBackupTables(writeRows));
  const recordCount = Object.values(tables).reduce((sum, rows) => sum + rows.length, 0);

  const payload = {
    format: WORKSPACE_BACKUP_FORMAT,
    formatVersion: WORKSPACE_BACKUP_VERSION,
    applicationVersion: applicationPackage.version,
    databaseName: db.name,
    databaseVersion: db.verno,
    workspaceId: DEFAULT_WORKSPACE_ID,
    currency: "CNY",
    generatedAt,
    recordCount,
    tables,
  };
  const businessPreferences = captureBusinessPreferences((tables.workspaces ?? []).map(workspace => workspace.id));
  if (businessPreferences !== undefined) payload.businessPreferences = businessPreferences;
  payload.localCostDrafts=captureCostDrafts();
  payload.manifest = createWorkspaceBackupManifest(payload);
  if (writeRows) delete payload.tables;
  return payload;
}

export async function createWorkspaceCloudSeedPayload() {
  const backupPayload = await createWorkspaceBackupPayload();
  if (backupPayload.tables.ledgerSourceFiles?.length || REPORT_TABLES.some(name => backupPayload.tables[name]?.length)) throw new Error("本机报告及补充来源、台账原件请使用完整本机备份。");
  return buildCloudSeedPayload(backupPayload);
}

export async function recordWorkspaceBackupExport({
  fileName,
  sizeBytes,
  recordCount,
  generatedAt,
  exportedBy = "local-user",
  exportKind = "local_backup",
}) {
  const createdAt = generatedAt ?? new Date().toISOString();
  const metadata = {
    fileName,
    sizeBytes: Number(sizeBytes ?? 0),
    recordCount: Number(recordCount ?? 0),
    generatedAt: createdAt,
    exportKind,
  };
  const settingKey = exportKind === "cloud_seed" ? "lastCloudSeedExport" : "lastBackupExport";
  await db.transaction("rw", db.settings, db.auditEvents, async () => {
    if (exportKind === "cloud_seed") {
      const legacyBackupSetting = await db.settings.get("lastBackupExport");
      if (legacyBackupSetting?.value?.exportKind === "cloud_seed") await db.settings.delete("lastBackupExport");
    }
    await db.settings.put({ key: settingKey, value: metadata, updatedAt: createdAt });
    await db.auditEvents.add({
      workspaceId: DEFAULT_WORKSPACE_ID,
      objectType: "backup",
      objectId: fileName,
      action: exportKind === "cloud_seed" ? "cloud_seed_exported" : "backup_exported",
      actorId: exportedBy,
      createdAt,
      after: metadata,
    });
  });
  return metadata;
}

export async function recordCloudSeedImportReceipt({
  fileName,
  preflight,
  receipt,
  importedBy = "local-user",
}) {
  const importedAt = new Date().toISOString();
  const metadata = {
    fileName,
    workspaceId: receipt.workspaceId,
    seedFingerprint: receipt.seedFingerprint,
    importVersion: receipt.importVersion,
    insertedCount: Number(receipt.insertedCount ?? 0),
    unchangedCount: Number(receipt.unchangedCount ?? 0),
    conflictCount: Number(preflight?.conflictCount ?? 0),
    idempotent: Boolean(receipt.idempotent),
    importedAt,
  };
  await db.transaction("rw", db.settings, db.auditEvents, async () => {
    await db.settings.put({ key: "lastCloudSeedImport", value: metadata, updatedAt: importedAt });
    await db.auditEvents.add({
      workspaceId: receipt.workspaceId ?? DEFAULT_WORKSPACE_ID,
      objectType: "cloud_migration",
      objectId: receipt.seedFingerprint ?? fileName,
      action: "cloud_seed_imported",
      actorId: importedBy,
      createdAt: importedAt,
      after: metadata,
    });
  });
  return metadata;
}

export async function getDataSecuritySnapshot() {
  // This panel reports the local database that the backup and clear commands
  // operate on. Counting object stores needs neither ledger coverage nor evidence.
  const [lastBackupSetting, lastCloudSeedSetting, lastCloudImportSetting, lastSyncRecoverySetting, tableCountEntries, auditEvents] = await Promise.all([
    db.settings.get("lastBackupExport"),
    db.settings.get("lastCloudSeedExport"),
    db.settings.get("lastCloudSeedImport"),
    db.settings.get("lastSyncRecovery"),
    Promise.all(db.tables.map(async (table) => [table.name, await table.count()])),
    recentSecurityEvents(),
  ]);
  const tableCounts = Object.fromEntries(tableCountEntries);
  return {
    summary: { recordCount: Object.values(tableCounts).reduce((sum, count) => sum + count, 0) },
    lastBackup: lastBackupSetting?.value ?? null,
    lastCloudSeed: lastCloudSeedSetting?.value ?? null,
    lastCloudImport: lastCloudImportSetting?.value ?? null,
    lastSyncRecovery: lastSyncRecoverySetting?.value ?? null,
    backupEvents: auditEvents.filter((event) => event.objectType === "backup"),
    securityEvents: auditEvents,
    tableCounts,
  };
}

async function recentSecurityEvents() {
  const events = [];
  await db.auditEvents.where('objectType').anyOf(['backup','cloud_migration','cloud_recovery','workspace']).each(event => {
    if (event.objectType === 'workspace' && event.action !== 'workspace_reset') return;
    const { id, createdAt, action, objectId, objectType, after = {} } = event;
    const { fileName, recordCount, sourceGeneratedAt, importVersion, insertedCount, sourceCursor } = after ?? {};
    events.push({id, createdAt, action, objectId, objectType, after: {fileName, recordCount, sourceGeneratedAt, importVersion, insertedCount, sourceCursor}});
    events.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
    if (events.length > 20) events.pop();
  });
  return events;
}
export function inspectWorkspaceBackupPayload(payload) {
  return validateWorkspaceBackupPayload(payload, {
    tableNames: db.tables.map(table => table.name), schemas: CLIENT_DATABASE_BACKUP_SCHEMAS,
  });
}

async function resolvePreferenceJournal() {
  try {
    const desktopMarker=await db.settings.get(DESKTOP_RESTORE_COMMIT);
    const desktopRecovery=await callWorkspaceSafety('recoverInboxRestore',{committedId:desktopMarker?.value},{optional:!desktopMarker});
    if(desktopMarker)await db.settings.delete(DESKTOP_RESTORE_COMMIT);
    if(desktopRecovery?.id)await callWorkspaceSafety('finishInboxRestore',{id:desktopRecovery.id});
    const journal = readPreferenceRestoreJournal();
    if (journal) {
      const marker = await db.settings.get(PREFERENCE_RESTORE_COMMIT);
      applyPreferenceRestore(journal, marker?.value === journal.id);
      finishPreferenceRestore();
    }
    setWorkspaceRecoveryError();
  } catch (error) {
    setWorkspaceRecoveryError(`业务筛选配置恢复未完成：${error.message} 请重试恢复检查。`);
    throw error;
  }
}
let preferenceRecovery;
export function recoverWorkspacePreferenceRestore() {
  preferenceRecovery ??= withWorkspaceReset(resolvePreferenceJournal).finally(() => { preferenceRecovery = null; });
  return preferenceRecovery;
}

export async function restoreWorkspaceBackupPayload(payload, restoredBy = "local-user", { beforeRestore, onProgress } = {}) {
  const sourceDatabaseVersion = Number(payload?.databaseVersion);
  const progress = message => {
    try { onProgress?.(message); } catch { /* a closed view cannot interrupt a restore */ }
  };
  return withWorkspaceReset(async () => {
    progress('正在校验台账原件与历史报告…');
    payload = await prepareWorkspaceBackupForRestore(payload);
    const inspection = inspectWorkspaceBackupPayload(payload);
    await resolvePreferenceJournal();
    progress('正在准备恢复保护…');
    await beforeRestore?.();
    const restoredAt = new Date().toISOString();
    let journal, committed = false;
    try {
      if (payload.desktopInbox) progress('正在保存回滚备份并校验恢复副本…');
      const desktop=payload.desktopInbox?await prepareDesktopRestore(payload.desktopInbox,createWorkspaceBackupPayload,payload):null;
      journal = preparePreferenceRestore(payload.businessPreferences,globalThis.localStorage,{costDrafts:payload.localCostDrafts});
      let processed=0, percent=-1;
      progress('正在写入本机记录…');
      await db.transaction("rw", db.tables, async () => {
        for (const table of db.tables) await table.clear();
        for (const table of db.tables) {
          const rows = payload.tables[table.name] ?? [], limit = backupBatchSize(table.name);
          for (let start=0; start<rows.length; start+=limit) {
            const batch = rows.slice(start,start+limit);
            await table.bulkAdd(table.name==='settings' ? batch.filter(row=>row.key!==DESKTOP_RESTORE_COMMIT) : batch);
            processed += batch.length;
            const next = Math.floor(100 * processed / inspection.recordCount);
            if (next !== percent) {
              progress('正在写入本机记录 ' + processed.toLocaleString('zh-CN') + ' / ' + inspection.recordCount.toLocaleString('zh-CN'));
              percent = next;
            }
          }
        }
        if (await db.workspaces.count() === 0) {
          await db.workspaces.put({
            id: DEFAULT_WORKSPACE_ID,
            name: DEFAULT_WORKSPACE_NAME,
            defaultCurrency: "CNY",
            timezone: "Asia/Shanghai",
            createdAt: restoredAt,
            updatedAt: restoredAt,
          });
        }
        await db.auditEvents.add({
          workspaceId: payload.workspaceId ?? DEFAULT_WORKSPACE_ID,
          objectType: "backup",
          objectId: `RESTORE-${restoredAt}`,
          action: "backup_restored",
          actorId: restoredBy,
          createdAt: restoredAt,
          after: {
            sourceGeneratedAt: payload.generatedAt ?? null,
            recordCount: inspection.recordCount,
            databaseVersion: payload.databaseVersion ?? null,
            sourceDatabaseVersion,
          },
        });
        if (journal) {
          await db.settings.put({ key: PREFERENCE_RESTORE_COMMIT, value: journal.id, updatedAt: restoredAt });
          applyPreferenceRestore(journal, true);
        }
        if(desktop)await db.settings.put({key:DESKTOP_RESTORE_COMMIT,value:desktop.id,updatedAt:restoredAt});
      });
      committed = true;
      progress(desktop ? '正在恢复本机收件与采集任务…' : '正在核对恢复结果…');
      if(desktop)await resolvePreferenceJournal();
      if (journal) finishPreferenceRestore();
    } catch (error) {
      // IndexedDB is atomic. The durable marker selects rollback or completion
      // after a failed write, failed commit, or an interrupted process.
      await resolvePreferenceJournal();
      if (!committed) throw error;
    }
    return inspection;
  });
}

export async function restoreWorkspaceSyncRecoveryPayload(payload, restoredBy = "local-user", { beforeRestore } = {}) {
  const recovery = replaySyncRecoveryPayload(payload);
  return withWorkspaceReset(async () => {
    await resolvePreferenceJournal();
    await beforeRestore?.();
    const restoredAt = new Date().toISOString();
    const restorableTables = CLOUD_SEED_TABLES.filter((name) => db.tables.some((table) => table.name === name));

    await db.transaction("rw", db.tables, async () => {
      if ((await Promise.all([...REPORT_TABLES, 'ledgerSourceFiles'].map(name => db.table(name).count()))).some(Boolean)) throw new Error("已有本机报告、补充来源或台账原件，请恢复完整本机备份。");
      for (const tableName of restorableTables) await db.table(tableName).clear();
      for (const tableName of restorableTables) {
        const rows = recovery.tables[tableName] ?? [];
        if (rows.length > 0) await db.table(tableName).bulkAdd(rows);
      }
      await db.settings.put({
        key: "lastSyncRecovery",
        value: {
          workspaceId: recovery.workspaceId,
          sourceGeneratedAt: recovery.generatedAt,
          sourceCursor: recovery.cursor,
          recordCount: recovery.recordCount,
          restoredAt,
        },
        updatedAt: restoredAt,
      });
      await db.auditEvents.add({
        workspaceId: recovery.workspaceId,
        objectType: "cloud_recovery",
        objectId: `RECOVERY-${restoredAt}`,
        action: "sync_recovery_restored",
        actorId: restoredBy,
        createdAt: restoredAt,
        after: {
          sourceGeneratedAt: recovery.generatedAt,
          sourceCursor: recovery.cursor,
          recordCount: recovery.recordCount,
        },
      });
    });

    return {
      workspaceId: recovery.workspaceId,
      recordCount: recovery.recordCount,
      eventCount: recovery.tables.auditEvents.length,
      cursor: recovery.cursor,
      restoredAt,
    };
  });
}

export async function clearLocalWorkspaceData(clearedBy = "local-user",{onProgress}={}) {
  onProgress?.('正在等待后台完成当前写入…');
  return withWorkspaceReset(async () => {
    if(readPreferenceRestoreJournal()||await db.settings.get(DESKTOP_RESTORE_COMMIT))throw new Error('上次恢复尚未完成，请先重试恢复检查。');
    let desktopCleared=false;
    try {
      onProgress?.('正在清空桌面收件和采集任务…');
      await clearDesktopInboxData(undefined,{confirmation:WORKSPACE_CLEAR_CONFIRMATION});
      desktopCleared=true;
      clearAllCostDrafts();
      clearBusinessPreferences();
      onProgress?.('正在清空本机账本和业务记录…');
      await clearWorkspaceTables(clearedBy);
      return {ok:true};
    }catch(error){error.clearStarted=desktopCleared||error.clearStarted===true;throw error;}
  });
}

async function clearWorkspaceTables(clearedBy) {
  const clearedAt = new Date().toISOString();
  await db.transaction("rw", db.tables, async () => {
    for (const table of db.tables) await table.clear();
    await db.workspaces.put({
      id: DEFAULT_WORKSPACE_ID,
      name: DEFAULT_WORKSPACE_NAME,
      defaultCurrency: "CNY",
      timezone: "Asia/Shanghai",
      createdAt: clearedAt,
      updatedAt: clearedAt,
    });
    await db.auditEvents.add({
      workspaceId: DEFAULT_WORKSPACE_ID,
      objectType: "workspace",
      objectId: DEFAULT_WORKSPACE_ID,
      action: "workspace_reset",
      actorId: clearedBy,
      createdAt: clearedAt,
      after: { status: "empty", currency: "CNY", automaticBackup: false },
    });
  });
}

