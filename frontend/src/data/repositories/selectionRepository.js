import { projectProductArchiveRows } from '../../domain/productArchive';
import { selectionSaleFields } from '../../domain/ledgerPageSales';
import { hasPositiveCatalogSale, ledgerListingDefaultCandidates } from '../../domain/ledgerCatalogDraft';
import { readPageSaleChunks } from './ledgerPageSalesRepository';
import {
  assertUniquePlatformSkus,
  canonicalPlatformSkc,
  canonicalPlatformSku,
  canonicalWarehouseSku,
  normalizePlatformSkc,
  normalizePlatformSku,
  normalizeWarehouseSku,
} from "../../domain/identifiers";
import { calculateSupplierLandedUnitCost, validateProductDraft } from "../../domain/productCatalog";
import { normalizeProductTags, productSalePrice, productSaveReadiness, productReadinessIssueLabel } from "../../domain/productSelectionDraft";
import { buildSelectionReferenceRows } from "../../lib/selectionReferences";
import { productPrestorageReadiness, canAutoPromotePrestorage, isPrestorageProduct } from "../../domain/productPrestorage";
import { catalogProductName, prefillErpProductDraft } from "../../domain/erpProductCatalog";
import { productFieldEdits, supplierQuoteEdited } from "../../domain/productMetadata";
import { erpCatalogReferenceCosts } from "../../domain/erpCatalogReference";
import { selectCurrentErpCatalogCoverage } from "../../domain/erpCatalogFields";
import { erpProductCatalogRowsFromEnvelope } from "../../domain/erpProductCatalog";
import { readTrustedErpCatalogRecords, readTrustedErpCostInboxCatalogRecords } from "./erpCatalogRepository";
import { readErpCatalogPublicationGate } from './erpCatalogPublicationRepository';
import { buildProductDataReadiness, normalizeProductPublicationStatus } from "../../domain/productPublication";
import { calculateReferenceProfitLine, DEFAULT_WAREHOUSE_RATE } from "../../domain/profitCalculations";
import {
  activeSelectionStatusDefinitions,
  defaultSelectionStatusDefinitions,
  normalizeSelectionStatusDefinitions,
  resolveSelectionStatusId,
  resolveProductStatus,
  selectionStatusById,
} from "../../domain/selectionStatuses";
import { db } from "../db/clientDatabase";
import Dexie from "dexie";
import { cachedDerived, sourceRevision, tableRevisionReader, observeSourceRevision, retrySourceRead, assertSourceRevision } from "../db/derivedCache";
import { runDerivedComputation } from "./derivedComputationService";
import { unpackSelectionFactIdentities } from "../../domain/selectionSalesFactsCodec";
import { projectSelectionErpCost } from './selectionReadProjection';
import { selectionCostHeads, selectionAdoptedErpCosts } from './selectionAdoptedCosts';
import { selectionCostConflicts } from '../../domain/selectionSalesFacts';
import { prestorageAttemptFingerprint } from '../../lib/prestorageAttemptFingerprint';
const salesFactReaders = ['salesRows', 'importBatches'].map(tableRevisionReader);
const salesFactsRevision = () => {
  const revisions = salesFactReaders.map(read => read());
  return revisions.every(Boolean) ? JSON.stringify(revisions) : null;
};
// Audit payloads do not contribute product/reference facts. All other present
// and future business tables remain conservative dependencies, including the
// active member context and formal finance sources.
function selectionReferenceRevision() {
  const revisions=db.tables.filter(table=>table.name!=='auditEvents').map(table=>tableRevisionReader(table.name)());
  return revisions.every(Boolean)?JSON.stringify(revisions):sourceRevision();
}
import {
  ACTIVE_MEMBER_CONTEXT_KEY,
  DEFAULT_MEMBER_ID,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_NAME,
} from "../db/constants";
import { makeId } from "../db/utils";
import {
  activeSupplierOffer,
  catalogDisplaySupplierProfiles,
  catalogPendingVariants,
  catalogSupplierHasData,
  catalogSupplierIdentity,
  catalogSupplierOfferKey,
  catalogSupplierProfile,
  catalogSupplierProfiles,
  matchingCatalogSupplierProfile,
  catalogText,
  supplierOfferContent,
} from "./selectionCatalogUtils";
export async function getActiveMemberContext() {
  const saved = await db.settings.get(ACTIVE_MEMBER_CONTEXT_KEY);
  const memberId = catalogText(saved?.memberId) || DEFAULT_MEMBER_ID;
  const role = catalogText(saved?.role).toLowerCase() || "admin";
  return {
    memberId,
    role,
    canSeeAllSelection: role === "admin" || role === "operations" || role === "finance",
    workspaceId: saved?.workspaceId ?? DEFAULT_WORKSPACE_ID,
  };
}

export async function setActiveMemberContext({ memberId = DEFAULT_MEMBER_ID, role = "admin", workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const context = {
    key: ACTIVE_MEMBER_CONTEXT_KEY,
    memberId: catalogText(memberId) || DEFAULT_MEMBER_ID,
    role: catalogText(role).toLowerCase() || "admin",
    workspaceId: catalogText(workspaceId) || DEFAULT_WORKSPACE_ID,
    updatedAt: new Date().toISOString(),
  };
  return db.transaction('rw', db.settings, async () => {
    const saved = await db.settings.get(ACTIVE_MEMBER_CONTEXT_KEY);
    // Startup may initialize the same identity more than once. A no-op write
    // invalidates persisted derived results and makes every restart recompute.
    if (!saved || saved.memberId !== context.memberId || saved.role !== context.role || saved.workspaceId !== context.workspaceId) {
      await db.settings.put(context);
    }
    return getActiveMemberContext();
  });
}

export function selectionRecordVisible(record, context) {
  if (!record || record.status === "deleted") return false;
  if (record.workspaceId && context.workspaceId && record.workspaceId !== context.workspaceId) return false;
  if (context.canSeeAllSelection) return true;
  const visibility = catalogText(record.visibility) || "workspace";
  return visibility !== "private" || catalogText(record.ownerId) === context.memberId;
}

function defaultProductDraft(overrides = {}) {
  return {
    name: "",
    englishTitle: "",
    salesPlatform: "",
    publicationStatus: "unpublished",
    platformSkc: "",
    store: "",
    imageUrl: "",
    supplierCode: "",
    supplierName: "",
    sourceProductId: "",
    sourceUrl: "",
    shippingAmount: 0,
    handlingFee: 0,
    packageWeight: "",
    ownerId: "",
    visibility: "",
    salesStatus: "pending_review",
    tags: [],
    notes: "",
    suppliers: [],
    variants: [],
    ...overrides,
  };
}

export async function ensureDefaultWorkspace() {
  const existing = await db.workspaces.get(DEFAULT_WORKSPACE_ID);
  if (existing) return existing;
  const now = new Date().toISOString();
  const workspace = {
    id: DEFAULT_WORKSPACE_ID,
    name: DEFAULT_WORKSPACE_NAME,
    defaultCurrency: "CNY",
    timezone: "Asia/Shanghai",
    selectionStatusDefinitions: defaultSelectionStatusDefinitions(),
    createdAt: now,
    updatedAt: now,
  };
  await db.workspaces.put(workspace);
  return workspace;
}

async function getSelectionStatusWorkspace() {
  const context = await getActiveMemberContext();
  const existing = await db.workspaces.get(context.workspaceId);
  if (existing) return { workspace: existing, context };
  if (context.workspaceId === DEFAULT_WORKSPACE_ID) return { workspace: await ensureDefaultWorkspace(), context };
  const now = new Date().toISOString();
  const workspace = {
    id: context.workspaceId,
    name: context.workspaceId,
    defaultCurrency: "CNY",
    timezone: "Asia/Shanghai",
    selectionStatusDefinitions: defaultSelectionStatusDefinitions(),
    createdAt: now,
    updatedAt: now,
  };
  await db.workspaces.put(workspace);
  return { workspace, context };
}

export async function getSelectionStatusDefinitions() {
  const context = await getActiveMemberContext();
  const workspace = await db.workspaces.get(context.workspaceId);
  return normalizeSelectionStatusDefinitions(workspace?.selectionStatusDefinitions);
}

export async function saveSelectionStatusDefinitions({ definitions, updatedBy = "local-user" } = {}) {
  const { workspace, context } = await getSelectionStatusWorkspace();
  const normalized = normalizeSelectionStatusDefinitions(definitions);
  const active = activeSelectionStatusDefinitions(normalized);
  if (!active.length) throw new Error("至少需要保留一个可选销售状态。");
  const now = new Date().toISOString();
  const savedWorkspace = {
    ...workspace,
    selectionStatusDefinitions: normalized,
    updatedAt: now,
  };
  await db.transaction("rw", db.workspaces, db.auditEvents, async () => {
    await db.workspaces.put(savedWorkspace);
    await db.auditEvents.add({
      workspaceId: context.workspaceId,
      objectType: "selection_status_definitions",
      objectId: context.workspaceId,
      action: "selection_status_definitions_updated",
      actorId: updatedBy,
      before: { selectionStatusDefinitions: workspace.selectionStatusDefinitions ?? defaultSelectionStatusDefinitions() },
      after: { snapshot: savedWorkspace },
      createdAt: now,
    });
  });
  return normalized;
}

function captureTimestamp(value, fallback) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return new Date(numeric).toISOString();
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

export async function receiveSelectionCaptureEnvelope({ envelope, inboxRecord = null, receivedVia = "local-http", expectedWorkspaceId = null } = {}) {
  if (!envelope || envelope.schemaVersion !== 1 || envelope.source !== "1688") {
    throw new Error("1688 采集包版本或来源不受支持。");
  }
  const memberContext = await getActiveMemberContext();
  const workspaceId = memberContext.workspaceId || DEFAULT_WORKSPACE_ID;
  if ([expectedWorkspaceId, inboxRecord?.workspaceId, envelope.workspaceId].some(scope => scope != null && scope !== workspaceId)) {
    throw new Error('1688 采集不属于当前工作区，已保留原收件待重试。');
  }
  const product = envelope.product ?? {};
  const requestId = catalogText(envelope.requestId);
  if (!requestId) throw new Error("1688 采集包缺少 requestId。");
  const existingCaptures = await db.captures.where("workspaceId").equals(workspaceId).toArray();
  const sourceProductId = catalogText(product.sourceProductId);
  const sourceUrl = catalogText(envelope.sourceUrl);
  const sourceSkuIds = new Set((product.skus ?? []).map((sku) => catalogText(sku?.sourceSkuId).toUpperCase()).filter(Boolean));
  const duplicate = existingCaptures.find((capture) => {
    if (capture.requestId === requestId) return true;
    if (sourceProductId && catalogText(capture.sourceProductId).toUpperCase() === sourceProductId.toUpperCase()) return true;
    if (sourceUrl && catalogText(capture.sourceUrl) === sourceUrl) return true;
    const existingSkuIds = new Set((capture.draft?.variants ?? []).map((variant) => catalogText(variant.sourceSku).toUpperCase()).filter(Boolean));
    return sourceSkuIds.size > 0 && [...sourceSkuIds].some((id) => existingSkuIds.has(id));
  });
  if (duplicate) return { status: "duplicate", capture: duplicate };

  const variants = (Array.isArray(product.skus) ? product.skus : []).map((sku, index) => ({
    id: makeId("VAR"),
    attribute: catalogText(sku.spec) || `规格 ${index + 1}`,
    color: "",
    swatch: "#9ca3af",
    platformSku: "",
    sourceSku: catalogText(sku.sourceSkuId),
    imageUrl: catalogText(sku.imageUrl) || catalogText(product.imageUrl),
    purchaseUnitPrice: sku.purchasePrice ?? product.purchasePrice ?? "",
    salePrice: "",
    purchasePackCount: Math.max(1, Number(sku.purchaseQty ?? product.purchaseQty ?? 1) || 1),
    unitsPerPack: Math.max(1, Number(product.bundleQty ?? 1) || 1),
  }));
  const supplierVariants = variants.map((variant) => ({
    platformSku: variant.platformSku,
    sourceSku: variant.sourceSku,
    purchaseUnitPrice: variant.purchaseUnitPrice,
    purchasePackCount: variant.purchasePackCount,
    unitsPerPack: variant.unitsPerPack,
  }));
  const draft = defaultProductDraft({
    name: catalogText(product.name),
    platformSkc: catalogText(product.platformSkc),
    imageUrl: catalogText(product.imageUrl),
    sourceProductId,
    sourceUrl,
    shippingAmount: Number(product.shippingFee) || 0,
    handlingFee: 0,
    suppliers: [{
      id: makeId("SUP"),
      supplierCode: "",
      supplierName: "1688 采集供应商",
      sourceProductId,
      sourceUrl,
      shippingAmount: Number(product.shippingFee) || 0,
      handlingFee: 0,
      variants: supplierVariants,
    }],
    variants,
    captureWarnings: Array.isArray(envelope.warnings) ? envelope.warnings : [],
  });
  const baseValidation = validateProductDraft(draft);
  const warningIssues = [
    ...baseValidation.warningIssues,
    ...(Array.isArray(envelope.warnings) ? envelope.warnings.map((warning, index) => `capture_warning_${index}_${catalogText(warning.code) || "unknown"}`) : []),
  ];
  const validation = {
    ...baseValidation,
    warningIssues,
    warningCount: warningIssues.length,
  };
  const now = new Date().toISOString();
  const capture = {
    id: catalogText(inboxRecord?.captureId) || makeId("CAP"),
    workspaceId,
    requestId,
    batchId: catalogText(inboxRecord?.deliveryId) || `SEL-BATCH-${requestId}`,
    source: "1688",
    captureMethod: "browser-extension",
    sourceProductId,
    sourceUrl,
    sourceTitle: catalogText(product.name),
    imageUrl: catalogText(product.imageUrl),
    supplierCode: "",
    ownerId: catalogText(inboxRecord?.ownerId) || memberContext.memberId,
    visibility: inboxRecord?.visibility === "private" ? "private" : memberContext.canSeeAllSelection ? "workspace" : "private",
    status: validation.valid ? "pending" : "blocked",
    draft,
    validation,
    warnings: Array.isArray(envelope.warnings) ? envelope.warnings : [],
    rawEnvelope: envelope,
    capturedBy: `1688-extension:${catalogText(envelope.extractorVersion) || "unknown"}`,
    capturedAt: captureTimestamp(envelope.capturedAt, now),
    receivedVia,
    createdAt: now,
    updatedAt: now,
  };

  await db.transaction("rw", db.captures, db.auditEvents, db.settings, async () => {
    if ((await getActiveMemberContext()).workspaceId !== workspaceId) {
      throw new Error('工作区已切换，1688 采集未写入，已保留原收件待重试。');
    }
    const concurrent = await db.captures.where("requestId").equals(requestId).first();
    if (concurrent) return;
    await db.captures.add(capture);
    await db.auditEvents.add({
      workspaceId,
      objectType: "capture",
      objectId: capture.id,
      action: "capture_created",
      actorId: capture.capturedBy,
      createdAt: now,
      after: {
        source: "1688",
        sourceProductId,
        status: capture.status,
        captureMethod: capture.captureMethod,
        snapshot: capture,
      },
    });
  });
  return { status: "accepted", capture };
}

export async function createManualCaptureRecord({
  name,
  sourceUrl,
  sourceProductId = "",
  supplierCode = "",
  supplierName = "",
  imageUrl = "",
  capturedBy = "local-user",
  workspaceId = DEFAULT_WORKSPACE_ID,
}) {
  const normalizedName = catalogText(name);
  const normalizedUrl = catalogText(sourceUrl);
  if (!normalizedName) throw new Error("采集商品名称不能为空。");
  if (!normalizedUrl) throw new Error("1688 来源链接不能为空。");

  await ensureDefaultWorkspace();
  const memberContext = await getActiveMemberContext();
  const capturedAt = new Date().toISOString();
  const id = makeId("CAP");
  const draft = defaultProductDraft({
    name: normalizedName,
    sourceUrl: normalizedUrl,
    sourceProductId: catalogText(sourceProductId),
    supplierCode: catalogText(supplierCode),
    supplierName: catalogText(supplierName),
    imageUrl: catalogText(imageUrl),
  });
  const validation = validateProductDraft(draft);
  const capture = {
    id,
    workspaceId,
    requestId: makeId("CAP-REQ"),
    batchId: makeId("CAP-BATCH"),
    source: "1688",
    captureMethod: "manual",
    sourceProductId: draft.sourceProductId,
    sourceUrl: draft.sourceUrl,
    sourceTitle: normalizedName,
    imageUrl: draft.imageUrl,
    supplierCode: draft.supplierCode,
    ownerId: memberContext.memberId,
    visibility: memberContext.canSeeAllSelection ? "workspace" : "private",
    status: validation.valid ? "pending" : "blocked",
    draft,
    validation,
    capturedBy,
    capturedAt,
    updatedAt: capturedAt,
  };

  await db.transaction("rw", db.captures, db.auditEvents, async () => {
    await db.captures.add(capture);
    await db.auditEvents.add({
      workspaceId,
      objectType: "capture",
      objectId: id,
      action: "capture_created",
      actorId: capturedBy,
      createdAt: capturedAt,
      after: {
        source: "1688",
        sourceProductId: draft.sourceProductId,
        status: capture.status,
        snapshot: capture,
      },
    });
  });

  return capture;
}

export async function updateCaptureDraft({ captureId, draft, updatedBy = "local-user" }) {
  const existing = await db.captures.get(captureId);
  if (!existing) throw new Error("找不到对应的采集记录。");
  if (!selectionRecordVisible(existing, await getActiveMemberContext())) throw new Error("当前账号无权访问该采集记录。");
  if (["confirmed", "ignored"].includes(existing.status)) throw new Error("该采集记录已经结束处理，不能继续修改。");

  const normalizedDraft = defaultProductDraft({ ...existing.draft, ...draft });
  const validation = validateProductDraft(normalizedDraft);
  const updatedAt = new Date().toISOString();
  const savedCapture = {
    ...existing,
    draft: normalizedDraft,
    validation,
    status: validation.valid ? "pending" : "blocked",
    sourceProductId: catalogText(normalizedDraft.sourceProductId),
    sourceUrl: catalogText(normalizedDraft.sourceUrl),
    imageUrl: catalogText(normalizedDraft.imageUrl),
    supplierCode: catalogText(normalizedDraft.supplierCode),
    updatedAt,
  };
  await db.transaction("rw", db.captures, db.auditEvents, async () => {
    await db.captures.put(savedCapture);
    await db.auditEvents.add({
      workspaceId: existing.workspaceId,
      objectType: "capture",
      objectId: captureId,
      action: "capture_draft_saved",
      actorId: updatedBy,
      createdAt: updatedAt,
      after: {
        status: validation.valid ? "pending" : "blocked",
        ...validation,
        snapshot: savedCapture,
      },
    });
  });
  return validation;
}

export async function ignoreCaptureRecord(captureId, ignoredBy = "local-user") {
  const capture = await db.captures.get(captureId);
  if (!capture) throw new Error("找不到对应的采集记录。");
  if (!selectionRecordVisible(capture, await getActiveMemberContext())) throw new Error("当前账号无权访问该采集记录。");
  if (capture.status === "confirmed") throw new Error("已确认入库的采集记录不能忽略。");
  const ignoredAt = new Date().toISOString();
  const savedCapture = {
    ...capture,
    status: "ignored",
    ignoredAt,
    ignoredBy,
    updatedAt: ignoredAt,
  };
  await db.transaction("rw", db.captures, db.auditEvents, async () => {
    await db.captures.put(savedCapture);
    await db.auditEvents.add({
      workspaceId: capture.workspaceId,
      objectType: "capture",
      objectId: captureId,
      action: "capture_ignored",
      actorId: ignoredBy,
      createdAt: ignoredAt,
      before: { status: capture.status },
      after: {
        status: "ignored",
        snapshot: savedCapture,
      },
    });
  });
}

export async function listPendingCaptureRecords() {
  const [captures, context] = await Promise.all([db.captures.toArray(), getActiveMemberContext()]);
  const pending = captures
    .filter((capture) => ["pending", "blocked", "needs_review", "draft"].includes(capture.status) && selectionRecordVisible(capture, context))
    .toSorted((a, b) => String(b.capturedAt ?? b.updatedAt ?? "").localeCompare(String(a.capturedAt ?? a.updatedAt ?? "")));
  if (!pending.length) return pending;
  const definitions = await getSelectionStatusDefinitions();
  const needsReadiness = pending.some(capture => selectionStatusById(definitions, capture.draft?.salesStatus ?? 'pending_review')?.requiresReadiness);
  const historicalRows = needsReadiness ? buildSelectionReferenceRows(await getSelectionReferenceSnapshot({ compact: !Dexie.currentTransaction })) : [];
  return pending.map(capture => {
    const draft = defaultProductDraft(capture.draft);
    const result = productSaveReadiness({ draft, statusDefinition: selectionStatusById(definitions, draft.salesStatus), historicalRows });
    return { ...capture, validation: { ...result.validation, valid: result.valid, blockingCount: result.issues.length, blockingIssues: result.issues }, readinessMessages: result.issues.map(productReadinessIssueLabel) };
  });
}

export async function getProductEditorSnapshot(options = {}) {
  return retrySourceRead(async () => {
    const revision = sourceRevision();
    const snapshot = await readProductEditorSnapshot(options);
    assertSourceRevision(revision);
    return snapshot;
  });
}

function storedProductEditorDraft({ product, skuRows, storedOffers, statusDefinitions }) {
    const offers = storedOffers.filter(activeSupplierOffer);
    const offerBySku = new Map();
    offers.forEach((offer) => {
      const key = offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku);
      if (!offerBySku.has(key)) offerBySku.set(key, offer);
    });
    const savedVariants = [
      ...skuRows.map((sku) => {
        const offer = offerBySku.get(sku.canonicalPlatformSku) ?? {};
        return {
          id: sku.id,
          platformSku: sku.platformSku,
          sourceSku: sku.sourceSku ?? offer.sourceSku ?? "",
          warehouseSku: sku.warehouseSku ?? "",
          attribute: sku.attribute ?? "",
          color: sku.color ?? "",
          swatch: sku.swatch ?? "#9ca3af",
          purchaseUnitPrice: offer.purchaseUnitPrice ?? "",
          purchasePackCount: catalogText(offer.purchaseUnitPrice) ? offer.purchasePackCount ?? 1 : 1,
          unitsPerPack: offer.unitsPerPack ?? 1,
          landedUnitCost: offer.landedUnitCost ?? null,
          salePrice: sku.salePrice ?? sku.price ?? "",
          salePriceSource: sku.salePriceSource ?? null,
          imageUrl: sku.imageUrl ?? "",
        };
      }),
      ...catalogPendingVariants(product.attributes?.pendingVariants),
    ];
    const supplierGroups = new Map();
    const addSupplier = (supplier, fallback) => {
      const profile = catalogSupplierProfile(supplier, fallback);
      const current = supplierGroups.get(profile.supplierId) ?? matchingCatalogSupplierProfile([...new Set(supplierGroups.values())], profile);
      if (current) {
        const protectedFields = product.attributes?.fieldEdits?.suppliers?.[profile.supplierId] ?? {};
        const isPrimary = current === supplierGroups.values().next().value;
        supplierGroups.set(profile.supplierId, current);
        current.supplierCode ||= profile.supplierCode;
        if (!protectedFields.supplierName && !(isPrimary && product.attributes?.fieldEdits?.supplierName)) current.supplierName ||= profile.supplierName;
        current.sourceProductId ||= profile.sourceProductId;
        if (!protectedFields.sourceUrl && !(isPrimary && product.attributes?.fieldEdits?.sourceUrl)) current.sourceUrl ||= profile.sourceUrl;
        current.sourceLinks = [...new Map([...(current.sourceLinks ?? []), ...(profile.sourceLinks ?? [])].map(item => [item.url, item])).values()];
        current.shippingAmount ||= profile.shippingAmount;
        current.handlingFee ||= profile.handlingFee;
        const variants = new Map(current.profileVariants.map((variant, index) => [catalogText(variant.platformSku) ? canonicalPlatformSku(variant.platformSku) : `pending-${index}`, variant]));
        for (const variant of profile.variants) if (catalogText(variant.platformSku) && !variants.has(canonicalPlatformSku(variant.platformSku))) variants.set(canonicalPlatformSku(variant.platformSku), variant);
        current.profileVariants = [...variants.values()];
        return current;
      }
      const next = { ...profile, profileVariants: profile.variants, offerBySku: new Map() };
      supplierGroups.set(profile.supplierId, next);
      return next;
    };
    const storedProfiles = catalogSupplierProfiles(product.attributes?.supplierProfiles ?? []);
    if (!storedProfiles.length && catalogSupplierHasData(product)) storedProfiles.push(catalogSupplierProfile(product));
    storedProfiles.forEach((profile) => addSupplier(profile, profile.id));
    offers.forEach((offer) => {
      const group = addSupplier(offer, offer.id);
      const key = offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku);
      group.offerBySku.set(key, offer);
    });
    const suppliers = [...new Set(supplierGroups.values())].map((supplier) => ({
      id: supplier.id,
      supplierId: supplier.supplierId,
      stableSupplierId: supplier.stableSupplierId,
      supplierCode: supplier.supplierCode,
      supplierName: supplier.supplierName,
      sourceProductId: supplier.sourceProductId,
      sourceUrl: supplier.sourceUrl,
      sourceUrlKind: supplier.sourceUrlKind,
      sourceLinks: supplier.sourceLinks,
      catalogSource: supplier.catalogSource,
      sourceRecords: supplier.sourceRecords,
      shippingAmount: supplier.shippingAmount,
      handlingFee: supplier.handlingFee,
      variants: savedVariants.filter(variant => supplier.catalogSource !== "erp" || supplier.profileVariants.some(item => catalogText(item.platformSku) && canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(variant.platformSku))).map((variant, index) => {
        const platformSku = catalogText(variant.platformSku);
        const profileVariant = platformSku
          ? supplier.profileVariants.find((item) => catalogText(item.platformSku) && canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(platformSku))
          : supplier.profileVariants[index];
        const offer = platformSku ? supplier.offerBySku.get(canonicalPlatformSku(platformSku)) : null;
        return {
          platformSku,
          sourceSku: offer?.sourceSku ?? profileVariant?.sourceSku ?? "",
          purchaseUnitPrice: offer?.purchaseUnitPrice ?? profileVariant?.purchaseUnitPrice ?? "",
          purchasePackCount: offer?.purchasePackCount ?? profileVariant?.purchasePackCount ?? 0,
          unitsPerPack: offer?.unitsPerPack ?? profileVariant?.unitsPerPack ?? 1,
        };
      }),
    }));
    const firstOffer = offers[0] ?? {};
    const firstSupplier = suppliers[0] ?? {};
    // The top-level quote editor belongs to the first supplier. An offer from
    // another sparse ERP supplier must not become its editable default.
    const editorVariants = firstSupplier.catalogSource === "erp" ? savedVariants.map(variant => {
      const primaryVariant = firstSupplier.variants.find(item => item.platformSku && canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(variant.platformSku));
      const primaryOffer = variant.platformSku ? supplierGroups.get(firstSupplier.supplierId)?.offerBySku.get(canonicalPlatformSku(variant.platformSku)) : null;
      return {
        ...variant,
        purchaseUnitPrice: primaryVariant?.purchaseUnitPrice ?? "",
        purchasePackCount: catalogText(primaryVariant?.purchaseUnitPrice) ? primaryVariant.purchasePackCount : 1,
        unitsPerPack: primaryVariant?.unitsPerPack ?? 1,
        landedUnitCost: primaryOffer?.landedUnitCost ?? null,
      };
    }) : savedVariants;
    return defaultProductDraft({
      name: product.name,
      englishTitle: product.englishTitle,
      salesPlatform: product.salesPlatform ?? "",
      publicationStatus: normalizeProductPublicationStatus(product.publicationStatus),
      platformSkc: skuRows[0]?.platformSkc ?? product.platformSkc,
      store: product.store,
      imageUrl: product.imageUrl ?? product.image,
      supplierCode: firstSupplier.supplierCode ?? firstOffer.supplierCode ?? product.supplierCode,
      supplierName: firstSupplier.supplierName ?? firstOffer.supplierName ?? product.supplierName,
      sourceProductId: firstSupplier.sourceProductId ?? firstOffer.sourceProductId ?? product.sourceProductId,
      sourceUrl: firstSupplier.sourceUrl ?? firstOffer.sourceUrl ?? product.sourceUrl,
      sourceUrlKind: firstSupplier.sourceUrlKind ?? null,
      shippingAmount: firstSupplier.shippingAmount ?? firstOffer.shippingAmount ?? 0,
      handlingFee: firstSupplier.handlingFee ?? firstOffer.handlingFee ?? 0,
      packageWeight: product.packageWeight ?? "",
      ownerId: product.ownerId ?? "",
      visibility: product.visibility ?? "workspace",
      salesStatus: resolveSelectionStatusId(product.salesStatus ?? (product.status === "active" ? "on_sale" : "pending_review"), statusDefinitions),
      productStatus: resolveProductStatus(product, statusDefinitions).legacyConflict ? "" : resolveProductStatus(product, statusDefinitions).statusId,
      legacyStatusConflict: resolveProductStatus(product, statusDefinitions).legacyConflict,
      legacyStatuses: resolveProductStatus(product, statusDefinitions).legacyStatuses,
      fieldEdits: product.attributes?.fieldEdits ?? {},
      catalogOrigin: product.attributes?.catalogOrigin ?? null,
      quoteEditIntent: { supplierIds: [] },
      excludedIdentitySkus: product.attributes?.excludedIdentitySkus ?? [],
      variantChoices: product.attributes?.variantChoices ?? {},
      excludedVariants: product.attributes?.excludedVariants ?? [],
      tags: Array.isArray(product.tags) ? product.tags : [],
      notes: product.notes ?? "",
      suppliers,
      variants: editorVariants,
    });
}

async function readProductEditorSnapshot({ captureId = null, productId = null, platformSkc = "", platformSku = "", productName = "", onStoredProduct } = {}) {
  const memberContext = await getActiveMemberContext();
  const statusDefinitions = await getSelectionStatusDefinitions();
  if (captureId) {
    const capture = await db.captures.get(captureId);
    if (!capture || !selectionRecordVisible(capture, memberContext)) return null;
    return {
      context: memberContext,
      mode: "capture",
      capture,
      product: null,
      draft: defaultProductDraft({
        ...capture.draft,
        salesStatus: resolveSelectionStatusId(capture.draft?.salesStatus ?? "pending_review", statusDefinitions),
      }),
      validation: capture.validation ?? validateProductDraft(capture.draft),
    };
  }

  if (productId) {
    const product = await db.products.get(productId);
    if (!product || !selectionRecordVisible(product, memberContext)) {
      onStoredProduct?.(null);
      return null;
    }
    const [skuRows, storedOffers] = await Promise.all([
      db.platformSkus.where("productId").equals(productId).filter(row => (row.workspaceId ?? product.workspaceId) === memberContext.workspaceId).toArray(),
      db.supplierOffers.where("productId").equals(productId).filter(row => (row.workspaceId ?? product.workspaceId) === memberContext.workspaceId).toArray(),
    ]);
    const draft = storedProductEditorDraft({ product, skuRows, storedOffers, statusDefinitions });
    onStoredProduct?.({ context: memberContext, mode: "product", product, capture: null, draft });
    const projection = await productEditorErpPrefill({ draft, productId });
    return { context: memberContext, mode: "product", product, capture: null, ...projection, validation: validateProductDraft(projection.draft) };
  }

  const draft = defaultProductDraft({
    name: "",
    platformSkc: "",
    ownerId: memberContext.memberId,
    visibility: memberContext.canSeeAllSelection ? "workspace" : "private",
    variants: [],
  });
  if (!platformSkc && !platformSku) {
    const projection = prefillErpProductDraft({ draft, rows: [], ownership: [] });
    if (productName) projection.draft.name = catalogProductName(productName);
    return { context: memberContext, mode: "new", product: null, capture: null, ...projection, validation: validateProductDraft(projection.draft) };
  }
  const [snapshot, ownership] = await Promise.all([getSelectionReferenceSnapshot({ compact: true, platformSkc, platformSkus: [platformSku] }), db.platformSkus.where("workspaceId").equals(memberContext.workspaceId).toArray()]);
  const rows = buildSelectionReferenceRows(snapshot);
  const anchor = platformSku ? ownership.find(item => canonicalPlatformSku(item.platformSku) === canonicalPlatformSku(platformSku)) : null;
  if (anchor?.productId) {
    const product = await db.products.get(anchor.productId);
    if (!selectionRecordVisible(product, memberContext)) return null;
    return getProductEditorSnapshot({ productId: anchor.productId });
  }
  const referenceAnchor = platformSku ? rows.find(item => item.canonicalPlatformSku === canonicalPlatformSku(platformSku)) : null;
  const targetSkc = referenceAnchor?.platformSkcConflict ? "" : referenceAnchor?.platformSkc || platformSkc;
  const linkedIds = new Set(ownership.filter(item => targetSkc && item.platformSkc && canonicalPlatformSkc(item.platformSkc) === canonicalPlatformSkc(targetSkc)).map(item => item.productId).filter(Boolean));
  if (linkedIds.size === 1) {
    const linkedProductId = [...linkedIds][0];
    const product = await db.products.get(linkedProductId);
    if (!selectionRecordVisible(product, memberContext)) return null;
    return getProductEditorSnapshot({ productId: linkedProductId });
  }
  const projection = prefillErpProductDraft({ draft, rows, platformSku, platformSkc, ownership });
  const relatedRows = rows.filter(row => projection.draft.platformSkc && row.platformSkc && canonicalPlatformSkc(row.platformSkc) === canonicalPlatformSkc(projection.draft.platformSkc));
  projection.draft.automaticSalesTag = relatedRows.find(row => row.automaticSalesTag)?.automaticSalesTag ?? null;
  const coverage = selectCurrentErpCatalogCoverage(snapshot.catalogCoverage?.filter(item => item.platformSkcs?.some(value => canonicalPlatformSkc(value) === canonicalPlatformSkc(projection.draft.platformSkc))));
  projection.prefill.referencePeriod = coverage?.period ?? relatedRows.map(row => row.referencePeriod).filter(Boolean).sort().at(-1) ?? null;
  projection.prefill.catalogCoverage = coverage?.groups ?? null;
  if (!projection.draft.name && !projection.prefill.sources.length) projection.draft.name = catalogProductName(productName);
  if (!projection.draft.variants.length && platformSku && !anchor?.productId && projection.draft.variantChoices?.[canonicalPlatformSku(platformSku)]?.state !== "excluded") projection.draft.variants = [{ platformSku: normalizePlatformSku(platformSku), attribute: "", sourceSku: "", purchaseUnitPrice: "", purchasePackCount: 1, unitsPerPack: 1 }];
  return { context: memberContext, mode: "new", product: null, capture: null, ...projection, referenceIdentities: rows.map(row => ({ platformSku: row.platformSku, platformSkc: row.platformSkc })), validation: validateProductDraft(projection.draft) };
}

async function productEditorErpPrefill({ draft, productId }) {
  const context = await getActiveMemberContext();
  const [snapshot, ownership] = await Promise.all([getSelectionReferenceSnapshot({ compact: true, platformSkc: draft.platformSkc, platformSkus: draft.variants.map(row => row.platformSku) }), db.platformSkus.where("workspaceId").equals(context.workspaceId).toArray()]);
  const rows = buildSelectionReferenceRows(snapshot);
  const effectiveDraft = snapshot.ledgerListedProductIds?.includes(productId) ? { ...draft, productStatus: 'on_sale' } : draft;
  const projection = prefillErpProductDraft({ draft: effectiveDraft, productId, rows, ownership });
  const related = rows.filter(row => row.platformSkc && draft.platformSkc && canonicalPlatformSkc(row.platformSkc) === canonicalPlatformSkc(draft.platformSkc));
  projection.draft.automaticSalesTag = related.find(row => row.automaticSalesTag)?.automaticSalesTag ?? null;
  const coverage = selectCurrentErpCatalogCoverage(snapshot.catalogCoverage?.filter(item => item.platformSkcs?.some(value => canonicalPlatformSkc(value) === canonicalPlatformSkc(draft.platformSkc))));
  projection.prefill.referencePeriod = coverage?.period ?? related.map(row => row.referencePeriod).filter(Boolean).sort().at(-1) ?? null;
  projection.prefill.catalogCoverage = coverage?.groups ?? null;
  return projection;
}

export async function readSalesCatalogLinks(workspaceId, { withDetails = false } = {}) {
  return db.transaction('r', db.settings, db.products, db.platformSkus, async () => {
    const context = await getActiveMemberContext();
    if (workspaceId !== context.workspaceId) return new Map();
    const products = workspaceId === DEFAULT_WORKSPACE_ID ? await db.products.toArray() : await db.products.where('workspaceId').equals(workspaceId).toArray();
    const links = new Map(), legacyParents = [];
    const labels = withDetails ? new Map() : null;
    const add = (skc, id) => {
      const key = canonicalPlatformSkc(skc);
      if (labels && !labels.has(key)) labels.set(key, skc);
      links.set(key, links.has(key) && links.get(key) !== id ? null : id);
    };
    for (const product of products) {
      if ((product.workspaceId ?? DEFAULT_WORKSPACE_ID) !== workspaceId || !selectionRecordVisible(product, context)) continue;
      const skc = catalogText(product.platformSkc) || catalogText(product.canonicalPlatformSkc);
      if (skc) add(skc, product.id);
      else legacyParents.push(product.id);
    }
    if (legacyParents.length) {
      const variants = await db.platformSkus.where('productId').anyOf(legacyParents).toArray();
      for (const sku of variants) {
        if (withDetails && !selectionRecordVisible(sku, context)) continue;
        if ((!sku.workspaceId || sku.workspaceId === workspaceId) && catalogText(sku.platformSkc)) add(sku.platformSkc, sku.productId);
      }
    }
    if (!withDetails) return links;
    // Use the exact same ownership, visibility and ambiguity checks as the
    // original drilldown. Never resolve a name by matching free text.
    const visible = new Map(products.map(product => [product.id, product]));
    const catalog = new Map(), byProduct = new Map();
    for (const [key, id] of links) {
      if (!id) continue;
      const entry = { id, skc: labels.get(key), name: catalogText(visible.get(id)?.name), variants: new Map() };
      catalog.set(key, entry);
      // Legacy archives can have several parents. A variant without its own
      // parent may only be attached if that choice is unique.
      byProduct.set(id, byProduct.has(id) ? null : entry);
    }
    if (byProduct.size) {
      const variants = await db.platformSkus.where('productId').anyOf([...byProduct.keys()]).toArray();
      for (const variant of variants) {
        if (!selectionRecordVisible(variant, context)) continue;
        const sku = catalogText(variant.platformSku) || catalogText(variant.canonicalPlatformSku);
        const skc = catalogText(variant.platformSkc);
        const product = skc ? catalog.get(canonicalPlatformSkc(skc)) : byProduct.get(variant.productId);
        if (sku && product?.id === variant.productId) product.variants.set(canonicalPlatformSku(sku), catalogText(variant.attribute));
      }
    }
    return catalog;
  });
}

export async function listProductCatalogRecords({ includeDrafts = true, onProducts } = {}) {
  const [storedProducts, context] = await Promise.all([db.products.toArray(), getActiveMemberContext()]);
  const products = storedProducts.filter(product => (includeDrafts || product.status !== 'draft') && selectionRecordVisible(product, context));
  onProducts?.(products);
  if (!products.length) return [];
  const ids = products.map(product => product.id);
  const [platformSkus, supplierOffers, catalogManualCosts, statusDefinitions, snapshot] = await Promise.all([
    db.platformSkus.where('productId').anyOf(ids).toArray(),
    db.supplierOffers.where('productId').anyOf(ids).toArray(),
    db.catalogManualCosts.where('workspaceId').equals(context.workspaceId).toArray(),
    getSelectionStatusDefinitions(),
    getSelectionReferenceSnapshot({ compact: !Dexie.currentTransaction }),
  ]);
  const skusByProduct = new Map();
  platformSkus.filter(sku => (sku.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId).forEach((sku) => {
    if (!skusByProduct.has(sku.productId)) skusByProduct.set(sku.productId, []);
    skusByProduct.get(sku.productId).push(sku);
  });
  const offersByProduct = new Map();
  supplierOffers.filter(offer => activeSupplierOffer(offer) && (offer.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId).forEach((offer) => {
    if (!offersByProduct.has(offer.productId)) offersByProduct.set(offer.productId, []);
    offersByProduct.get(offer.productId).push(offer);
  });
  if (snapshot.workspaceId !== context.workspaceId) throw new Error('工作区已变化，请重新读取商品档案。');
  const projectedReferences = buildSelectionReferenceRows(snapshot);
  const ledgerListed = new Set(snapshot.ledgerListedProductIds);
  const projectedReferenceBySku = new Map(projectedReferences.map(row => [row.canonicalPlatformSku, row]));
  const automaticTagBySkc = new Map(projectedReferences.filter(row => row.platformSkc && row.automaticSalesTag).map(row => [canonicalPlatformSkc(row.platformSkc), row.automaticSalesTag]));
  const latestManualCostBySku = new Map();
  catalogManualCosts
    .filter((cost) => cost.workspaceId === context.workspaceId && cost.status === "active")
    .forEach((cost) => {
      const key = cost.canonicalPlatformSku ?? canonicalPlatformSku(cost.platformSku);
      const amount = Number(cost.amount ?? cost.unitCost);
      if (!key || !Number.isFinite(amount) || amount <= 0) return;
      const current = latestManualCostBySku.get(key);
      const currentTime = Date.parse(current?.confirmedAt ?? current?.updatedAt ?? "") || 0;
      const nextTime = Date.parse(cost.confirmedAt ?? cost.updatedAt ?? "") || 0;
      if (!current || nextTime >= currentTime) latestManualCostBySku.set(key, cost);
    });
  return products
    .map((product) => {
      const skus = skusByProduct.get(product.id) ?? [];
      const offers = offersByProduct.get(product.id) ?? [];
      const supplierProfiles = catalogDisplaySupplierProfiles(product, offers);
      const pendingVariantCount = catalogPendingVariants(product.attributes?.pendingVariants).length;
      const suppliersBySku = new Map();
      offers.forEach((offer) => {
        const key = offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku);
        if (!suppliersBySku.has(key)) suppliersBySku.set(key, new Set());
        suppliersBySku.get(key).add(`${offer.supplierCode ?? ""}\u001f${offer.supplierName ?? ""}\u001f${offer.sourceUrl ?? ""}`);
      });
      const skuReferences = skus.map((sku) => {
        const key = sku.canonicalPlatformSku ?? canonicalPlatformSku(sku.platformSku);
        const projectedReference = projectedReferenceBySku.get(key);
        const salePrice = projectedReference ? projectedReference.catalogSalePrice : productSalePrice(sku.salePrice ?? sku.price);
        const manualCost = latestManualCostBySku.get(key);
        const unitCost = projectedReference?.referenceUnitCost ?? null;
        const source = projectedReference?.referenceKind === "erp_history" ? "erp"
          : projectedReference?.referenceKind === "erp_catalog_reference" ? "erp_reference" : projectedReference?.referenceKind ?? null;
        const referenceProfit = source === 'adopted_erp' ? {profit:projectedReference.referenceUnitProfit, profitRate:projectedReference.referenceProfitRate}
          : source && salePrice != null
          ? calculateReferenceProfitLine({
            revenue: salePrice,
            quantity: 1,
            referenceCost: { unitCost, currency: "CNY", referenceKind: source },
            warehouseRate: DEFAULT_WAREHOUSE_RATE,
          })
          : null;
        return {
          id: sku.id,
          platformSku: sku.platformSku,
          canonicalPlatformSku: key,
          warehouseSku: sku.warehouseSku ?? "",
          canonicalWarehouseSku: sku.canonicalWarehouseSku ?? (sku.warehouseSku ? canonicalWarehouseSku(sku.warehouseSku) : ""),
          attribute: sku.attribute ?? "",
          ...(projectedReference?.attributeOrderEquivalent ? {
            attributeAlternatives: projectedReference.attributeEvidence.map(item => item.value),
          } : {}),
          ...(projectedReference?.attributeConflict ? { attributeConflict: true } : {}),
          ...(projectedReference?.platformSkcConflict ? { platformSkcConflict: true } : {}),
          salePrice,
          unitCost: source ? unitCost : null,
          ...(source === 'adopted_erp' ? {unitCostExact:projectedReference.referenceUnitCostExact, unitCostFraction:projectedReference.referenceUnitCostFraction} : {}),
          source,
          referencePeriod: projectedReference?.referencePeriod ?? null,
          referenceEvidence: projectedReference?.referenceEvidence ?? null,
          manualCostId: manualCost?.id ?? null,
          supplierCount: suppliersBySku.get(key)?.size ?? 0,
          referenceUnitProfit: referenceProfit?.profit ?? null,
          referenceProfitRate: referenceProfit?.profitRate ?? null,
        };
      });
      const referenceCosts = skuReferences.map((item) => item.unitCost).filter((amount) => amount != null);
      const erpCoveredSkuCount = skuReferences.filter((item) => item.source === "erp" || item.source === "adopted_erp").length;
      const erpReferenceCoveredSkuCount = skuReferences.filter((item) => item.source === "erp_reference").length;
      const manualCoveredSkuCount = skuReferences.filter((item) => item.source === "manual_confirmed").length;
      const finalizedCoveredSkuCount = skuReferences.filter((item) => item.source === "finalized_profit_history").length;
      const supplierCoveredSkuCount = skuReferences.filter((item) => item.source === "supplier_landed").length;
      const referenceCoveredSkuCount = skuReferences.filter((item) => item.source != null).length;
      const profitHistorySkuCount = skuReferences.filter(item => projectedReferenceBySku.get(item.canonicalPlatformSku)?.hasPositiveProfitCost).length;
      const warehouseMappedSkuCount = skuReferences.filter((item) => item.canonicalWarehouseSku).length;
      const dataReadiness = buildProductDataReadiness({
        skuCount: skus.length,
        supplierNumbers: [...new Set(skus.flatMap(sku => projectedReferenceBySku.get(sku.canonicalPlatformSku ?? canonicalPlatformSku(sku.platformSku))?.supplierNumbers ?? []))],
        erpCoveredSkuCount: erpCoveredSkuCount + erpReferenceCoveredSkuCount,
        profitHistorySkuCount,
        referenceProfitSkuCount: skuReferences.filter(item => item.referenceUnitProfit != null).length,
        warehouseMappedSkuCount,
      });
      const lowestReferenceCost = referenceCosts.length > 0 ? Math.min(...referenceCosts) : null;
      const highestReferenceCost = referenceCosts.length > 0 ? Math.max(...referenceCosts) : null;
      return {
        ...product,
        productStatus: ledgerListed.has(product.id) ? 'on_sale' : resolveProductStatus(product, statusDefinitions).statusId,
        legacyStatusConflict: resolveProductStatus(product, statusDefinitions).legacyConflict,
        automaticSalesTag: product.platformSkc ? automaticTagBySkc.get(canonicalPlatformSkc(product.platformSkc)) ?? null : null,
        image: product.imageUrl ?? product.image ?? null,
        skuCount: skus.length,
        supplierNumbers: [...new Set(skus.flatMap(sku => projectedReferenceBySku.get(sku.canonicalPlatformSku ?? canonicalPlatformSku(sku.platformSku))?.supplierNumbers ?? []))],
        pendingVariantCount,
        skus,
        offers,
        supplierProfiles,
        supplierCount: supplierProfiles.length,
        supplier: supplierProfiles[0]?.supplierCode || supplierProfiles[0]?.supplierName || product.supplierCode || "未填写",
        salesPlatform: product.salesPlatform ?? "",
        publicationStatus: normalizeProductPublicationStatus(product.publicationStatus),
        salesStatus: resolveSelectionStatusId(product.salesStatus ?? (product.status === "active" ? "on_sale" : "pending_review"), statusDefinitions),
        salePrice: skuReferences.find((item) => item.salePrice != null)?.salePrice ?? null,
        lowestReferenceCost,
        highestReferenceCost,
        referenceCostCoverage: {
          totalSkuCount: skus.length,
          coveredSkuCount: referenceCoveredSkuCount,
          missingSkuCount: Math.max(0, skus.length - referenceCoveredSkuCount),
          erpCoveredSkuCount,
          erpReferenceCoveredSkuCount,
          manualCoveredSkuCount,
          finalizedCoveredSkuCount,
          supplierCoveredSkuCount,
        },
        costSource: erpCoveredSkuCount === skus.length && skus.length > 0
          ? "erp"
          : erpReferenceCoveredSkuCount === referenceCoveredSkuCount && referenceCoveredSkuCount > 0
            ? "erp_reference"
          : referenceCoveredSkuCount === 0
            ? null
            : manualCoveredSkuCount === referenceCoveredSkuCount
              ? "manual_confirmed"
              : finalizedCoveredSkuCount === referenceCoveredSkuCount
                ? "finalized_profit_history"
              : supplierCoveredSkuCount === referenceCoveredSkuCount
                ? "supplier_landed"
                : "mixed",
        erpCoveredSkuCount,
        erpReferenceCoveredSkuCount,
        referenceCoveredSkuCount,
        profitHistorySkuCount,
        warehouseMappedSkuCount,
        dataReadiness,
        skuReferences,
        skuReferenceCosts: skuReferences.filter((item) => item.source != null),
        store: product.store || "未分配",
      };
    })
    .toSorted((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
}

function normalizedProductIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map((id) => catalogText(id)).filter(Boolean))];
}

async function readSkcMergeParticipants({ primaryProductId, sourceProductIds, context }) {
  const primaryId = catalogText(primaryProductId);
  const sourceIds = normalizedProductIds(sourceProductIds).filter((id) => id !== primaryId);
  if (!primaryId || !sourceIds.length) throw new Error("请选择一个主商品档案和至少一个待合并档案。");
  const allIds = [primaryId, ...sourceIds];
  const products = await db.products.bulkGet(allIds);
  if (products.some((product) => !product)) throw new Error("存在已不存在的商品档案，请刷新后重试。");
  if (products.some((product) => !selectionRecordVisible(product, context))) throw new Error("当前账号无权合并其中的商品档案。");
  if (products.some((product) => product.workspaceId !== context.workspaceId)) throw new Error("只能合并当前工作区内的商品档案。");
  const canonicalSkc = canonicalPlatformSkc(products[0].platformSkc);
  if (!canonicalSkc || products.some((product) => canonicalPlatformSkc(product.platformSkc) !== canonicalSkc)) {
    throw new Error("只能合并平台 SKC 完全相同的商品档案。");
  }
  return { primary: products[0], sources: products.slice(1), canonicalSkc };
}

export async function previewProductSkcMerge({ primaryProductId, sourceProductIds } = {}) {
  const context = await getActiveMemberContext();
  const { primary, sources, canonicalSkc } = await readSkcMergeParticipants({ primaryProductId, sourceProductIds, context });
  const sourceIds = new Set(sources.map((product) => product.id));
  const [platformSkus, supplierOffers, manualCosts] = await Promise.all([
    db.platformSkus.toArray(),
    db.supplierOffers.toArray(),
    db.catalogManualCosts.toArray(),
  ]);
  const movedSkus = platformSkus.filter((sku) => sourceIds.has(sku.productId));
  const movedOffers = supplierOffers.filter((offer) => sourceIds.has(offer.productId));
  const movedManualCosts = manualCosts.filter((cost) => sourceIds.has(cost.productId));
  return {
    primaryProductId: primary.id,
    primaryName: primary.name,
    canonicalSkc,
    sourceProducts: sources.map((product) => ({ id: product.id, name: product.name, updatedAt: product.updatedAt })),
    movedSkuCount: movedSkus.length,
    movedSupplierOfferCount: movedOffers.filter(activeSupplierOffer).length,
    retainedSupplierOfferHistoryCount: movedOffers.filter((offer) => !activeSupplierOffer(offer)).length,
    movedManualCostCount: movedManualCosts.length,
    mergedTags: [...new Set(productsTags([primary, ...sources]))],
  };
}

function productsTags(products) {
  return products.flatMap((product) => Array.isArray(product.tags) ? product.tags.map(catalogText).filter(Boolean) : []);
}

export async function mergeProductSkcRecords({ primaryProductId, sourceProductIds, mergedBy = "local-user" } = {}) {
  const context = await getActiveMemberContext();
  const { primary, sources } = await readSkcMergeParticipants({ primaryProductId, sourceProductIds, context });
  const now = new Date().toISOString();
  const sourceIds = new Set(sources.map((product) => product.id));
  let mergedProduct = null;

  await db.transaction("rw", db.products, db.platformSkus, db.supplierOffers, db.catalogManualCosts, db.captures, db.auditEvents, async () => {
    const sourceNotes = sources.map((product) => catalogText(product.notes)).filter(Boolean);
    const mergedNotes = [catalogText(primary.notes), ...sourceNotes.filter((note) => note !== catalogText(primary.notes))].filter(Boolean).join("\n\n");
    const mergedSupplierProfiles = catalogSupplierProfiles([
      ...catalogDisplaySupplierProfiles(primary),
      ...sources.flatMap((product) => catalogDisplaySupplierProfiles(product)),
    ]);
    const mergedPendingVariants = [
      ...catalogPendingVariants(primary.attributes?.pendingVariants),
      ...sources.flatMap((product) => catalogPendingVariants(product.attributes?.pendingVariants)),
    ];
    mergedProduct = {
      ...primary,
      tags: [...new Set(productsTags([primary, ...sources]))],
      notes: mergedNotes,
      attributes: {
        ...(primary.attributes ?? {}),
        supplierProfiles: mergedSupplierProfiles,
        pendingVariants: mergedPendingVariants,
      },
      updatedAt: now,
    };
    await db.products.put(mergedProduct);

    const [sourceSkus, sourceOffers, sourceCosts, captures] = await Promise.all([
      db.platformSkus.toArray(), db.supplierOffers.toArray(), db.catalogManualCosts.toArray(), db.captures.toArray(),
    ]);
    const movedSkus = sourceSkus.filter((sku) => sourceIds.has(sku.productId)).map((sku) => ({
      ...sku,
      productId: primary.id,
      platformSkc: primary.platformSkc,
      canonicalPlatformSkc: primary.canonicalPlatformSkc,
      updatedAt: now,
    }));
    const movedOffers = sourceOffers.filter((offer) => sourceIds.has(offer.productId)).map((offer) => {
      const supplierId = catalogSupplierIdentity(offer, offer.id);
      return {
        ...offer,
        productId: primary.id,
        supplierId,
        offerKey: catalogSupplierOfferKey({
          productId: primary.id,
          supplierId,
          canonicalPlatformSku: offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku),
        }),
        updatedAt: now,
      };
    });
    const movedCosts = sourceCosts.filter((cost) => sourceIds.has(cost.productId)).map((cost) => ({ ...cost, productId: primary.id, updatedAt: now }));
    const relinkedCaptures = captures.filter((capture) => sourceIds.has(capture.confirmedProductId)).map((capture) => ({
      ...capture,
      confirmedProductId: primary.id,
      updatedAt: now,
    }));

    if (movedSkus.length) await db.platformSkus.bulkPut(movedSkus);
    if (movedOffers.length) await db.supplierOffers.bulkPut(movedOffers);
    if (movedCosts.length) await db.catalogManualCosts.bulkPut(movedCosts);
    if (relinkedCaptures.length) await db.captures.bulkPut(relinkedCaptures);
    await db.products.bulkDelete([...sourceIds]);

    for (const source of sources) {
      await db.auditEvents.add({
        workspaceId: context.workspaceId,
        objectType: "product",
        objectId: source.id,
        action: "product_deleted",
        actorId: mergedBy,
        createdAt: now,
        before: { snapshot: source },
        after: null,
      });
    }
    const [mergedSkus, mergedOffers] = await Promise.all([
      db.platformSkus.where("productId").equals(primary.id).toArray(),
      db.supplierOffers.where("productId").equals(primary.id).toArray(),
    ]);
    await db.auditEvents.add({
      workspaceId: context.workspaceId,
      objectType: "product",
      objectId: primary.id,
      action: "product_merged",
      actorId: mergedBy,
      createdAt: now,
      after: { snapshot: { product: mergedProduct, platformSkus: mergedSkus, supplierOffers: mergedOffers } },
    });
    for (const cost of movedCosts) {
      await db.auditEvents.add({
        workspaceId: context.workspaceId,
        objectType: "catalog_manual_cost",
        objectId: cost.id,
        action: "catalog_manual_cost_relinked",
        actorId: mergedBy,
        createdAt: now,
        after: { snapshot: { catalogManualCost: cost } },
      });
    }
    for (const capture of relinkedCaptures) {
      await db.auditEvents.add({
        workspaceId: context.workspaceId,
        objectType: "capture",
        objectId: capture.id,
        action: "capture_product_relinked",
        actorId: mergedBy,
        createdAt: now,
        after: { snapshot: capture },
      });
    }
  });

  return {
    product: mergedProduct,
    mergedSourceCount: sources.length,
  };
}

export async function bulkUpdateProductCatalogSalesStatus({ productIds, salesStatus, updatedBy = "local-user" }) {
  const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) throw new Error("请先选择至少一条商品记录。");
  const context = await getActiveMemberContext();
  const updatedAt = new Date().toISOString();
  const updatedProducts = [];

  await db.transaction("rw", db.products, db.auditEvents, db.platformSkus, db.supplierOffers, db.catalogManualCosts, db.costApprovals, db.erpCostRows, db.erpCostBatches, db.erpCostRequests, db.erpCostInbox, db.profitLines, db.salesRows, db.ledgers, db.importBatches, db.settings, db.workspaces, async () => {
    const currentContext = await getActiveMemberContext();
    if (currentContext.workspaceId !== context.workspaceId || currentContext.memberId !== context.memberId) throw new Error("工作区或账号已变化，请重新选择商品。");
    const definitions = await getSelectionStatusDefinitions();
    const statusDefinition = definitions.find(status => status.id === salesStatus && !status.archivedAt);
    if (!statusDefinition) throw new Error("不支持的选品状态。");
    const products = await db.products.bulkGet(ids);
    for (const product of products) {
      if (!product) throw new Error("部分商品记录不存在，页面已刷新。");
      if (!selectionRecordVisible(product, currentContext)) throw new Error("当前账号无权修改选中的商品。");
    }

    if (statusDefinition.requiresReadiness || statusDefinition.id === "on_sale") {
      const [skus, offers] = await Promise.all([
        db.platformSkus.where('productId').anyOf(ids).toArray(),
        db.supplierOffers.where('productId').anyOf(ids).toArray(),
      ]);
      const byProduct = rows => {
        const groups = new Map();
        for (const row of rows) {
          if ((row.workspaceId ?? DEFAULT_WORKSPACE_ID) !== context.workspaceId) continue;
          if (!groups.has(row.productId)) groups.set(row.productId, []);
          groups.get(row.productId).push(row);
        }
        return groups;
      };
      const skuGroups = byProduct(skus), offerGroups = byProduct(offers);
      let history, ownership;
      for (const product of products) {
        let draft = storedProductEditorDraft({ product, skuRows: skuGroups.get(product.id) ?? [], storedOffers: offerGroups.get(product.id) ?? [], statusDefinitions: definitions });
        // Status changes need persisted identity, not a full cost/sales rebuild per
        // product. Legacy incomplete drafts may still use one shared ERP prefill.
        if (!draft.name || !draft.platformSkc || !draft.variants.some(row => row.platformSku)) {
          history ??= buildSelectionReferenceRows(await getSelectionReferenceSnapshot());
          ownership ??= await db.platformSkus.where('workspaceId').equals(context.workspaceId).toArray();
          draft = prefillErpProductDraft({ draft, productId: product.id, rows: history, ownership }).draft;
        }
        assertProductSaveReadiness({ ...draft, salesStatus, productStatus: salesStatus }, statusDefinition, []);
      }
    }

    const events = [];
    for (const product of products) {
      const savedProduct = { ...product, productStatus: statusDefinition.id, updatedAt,
        attributes: { ...product.attributes, fieldEdits: { ...product.attributes?.fieldEdits, productStatus: true } } };
      updatedProducts.push(savedProduct);
      events.push({
        workspaceId: product.workspaceId,
        objectType: "product",
        objectId: product.id,
        action: "product_sales_status_bulk_updated",
        actorId: updatedBy,
        createdAt: updatedAt,
        before: { salesStatus: resolveProductStatus(product, definitions).statusId },
        after: { salesStatus: statusDefinition.id, batchSize: ids.length, snapshot: savedProduct },
      });
    }
    await db.products.bulkPut(updatedProducts);
    await db.auditEvents.bulkAdd(events);
  });

  return updatedProducts;
}

function assertProductSaveReadiness(draft, statusDefinition, historicalRows) {
  const result = productSaveReadiness({ draft, statusDefinition, historicalRows });
  if (!result.valid) throw new Error(`${draft.name || "未命名商品"}：${result.issues.map(productReadinessIssueLabel).join("；")}。`);
}

// Called inside the importer's transaction; no form save, quotations or status
// promotion is involved. Audit snapshots remain compatible with sync recovery.
export async function ensureLedgerCatalogDrafts({ workspaceId, ledgerId, period, candidates, issues = [], actorId, now }) {
  const context = await getActiveMemberContext();
  const result = { createdProductCount: 0, addedSkuCount: 0, linkedSkuCount: 0, issues: [...issues] };
  if (context.workspaceId !== workspaceId) {
    result.issues.push(...candidates.map(row => ({ platformSku: row.platformSku, reason: 'workspace_mismatch' })));
    return result;
  }
  const [products, skus] = await Promise.all([
    db.products.where('workspaceId').equals(workspaceId).toArray(),
    db.platformSkus.where('workspaceId').equals(workspaceId).toArray(),
  ]);
  const bySku = new Map();
  for (const sku of skus) {
    const key = sku.canonicalPlatformSku || canonicalPlatformSku(sku.platformSku);
    if (!bySku.has(key)) bySku.set(key, []);
    bySku.get(key).push(sku);
  }
  const bySkc = new Map();
  for (const product of products) {
    if (!product.platformSkc) continue;
    const key = product.canonicalPlatformSkc ?? canonicalPlatformSkc(product.platformSkc);
    if (!bySkc.has(key)) bySkc.set(key, []);
    bySkc.get(key).push(product);
  }
  const byProduct = new Map(products.map(product => [product.id, product]));
  const changed = new Map();
  const conflict = (row, reason) => result.issues.push({ platformSku: row.platformSku, reason });
  for (const row of candidates) {
    const owners = bySku.get(row.canonicalPlatformSku) ?? [];
    if (owners.length > 1) { conflict(row, 'duplicate_sku'); continue; }
    const owned = owners[0];
    if (owned) {
      const parent = byProduct.get(owned.productId);
      const ownerSkc = parent?.platformSkc || owned.platformSkc;
      if (!parent || !selectionRecordVisible(parent, context) || parent.status === 'inactive'
        || (parent.store && parent.store.normalize('NFKC').trim().toUpperCase() !== row.store.toUpperCase())) conflict(row, 'unavailable_owner');
      else if (!ownerSkc || canonicalPlatformSkc(ownerSkc) !== row.canonicalPlatformSkc) conflict(row, 'owned_other_skc');
      else result.linkedSkuCount += 1;
      continue;
    }
    const parents = bySkc.get(row.canonicalPlatformSkc) ?? [];
    if (parents.length > 1) { conflict(row, 'duplicate_skc'); continue; }
    let product = parents[0];
    if (product && (!selectionRecordVisible(product, context) || product.status === 'inactive'
      || (product.store && product.store.normalize('NFKC').trim().toUpperCase() !== row.store.toUpperCase()))) {
      conflict(row, 'unavailable_parent'); continue;
    }
    if (!product) {
      product = {
        id: makeId('PROD'), workspaceId, platformSkc: row.platformSkc,
        canonicalPlatformSkc: row.canonicalPlatformSkc, store: row.store,
        name: '未命名商品', status: 'draft', productStatus: row.hasLedgerSale ? 'on_sale' : 'pending_review',
        ownerId: context.memberId, visibility: context.canSeeAllSelection ? 'workspace' : 'private',
        currency: 'CNY', skuCount: 0, referenceCost: null,
        attributes: { catalogOrigin: 'ledger_import', ledgerImport: { ledgerId, period, batchIds: row.batchIds } },
        createdAt: now, updatedAt: now,
      };
      byProduct.set(product.id, product); bySkc.set(row.canonicalPlatformSkc, [product]);
      result.createdProductCount += 1;
      changed.set(product.id, { product, created: true });
    } else if (!changed.has(product.id)) changed.set(product.id, { product, created: false });
    if (changed.get(product.id).created && row.hasLedgerSale) product.productStatus = 'on_sale';
    const sku = {
      id: makeId('SKU'), workspaceId, productId: product.id,
      platformSku: row.platformSku, canonicalPlatformSku: row.canonicalPlatformSku,
      platformSkc: product.platformSkc, canonicalPlatformSkc: row.canonicalPlatformSkc,
      attribute: row.attribute, warehouseSku: '', canonicalWarehouseSku: '',
      salePrice: null, status: product.status === 'active' ? 'active' : 'draft',
      createdAt: now, updatedAt: now,
    };
    await db.platformSkus.add(sku);
    bySku.set(row.canonicalPlatformSku, [sku]);
    result.addedSkuCount += 1;
  }
  for (const { product, created } of changed.values()) {
    const platformSkus = await db.platformSkus.where('productId').equals(product.id).toArray();
    const saved = { ...product, skuCount: platformSkus.length, updatedAt: now };
    await db.products.put(saved);
    const supplierOffers = await db.supplierOffers.where('productId').equals(product.id).toArray();
    await db.auditEvents.add({
      workspaceId, objectType: 'product', objectId: saved.id,
      action: created ? 'product_created' : 'product_updated', actorId, createdAt: now,
      after: { systemSource: 'ledger-import-catalog', ledgerId, period,
        snapshot: { product: saved, platformSkus, supplierOffers } },
    });
  }
  return result;
}

const AUTO_PRESTORAGE_SAVE = Symbol("prestorage-auto-save");

export async function saveProductCatalogRecord({
  productId = null,
  captureId = null,
  draft,
  status = "active",
  savedBy = "local-user",
  workspaceId = null,
  expectedWorkspaceId = null,
  quoteEditIntent = draft?.quoteEditIntent ?? null,
  automaticPrestorage = false,
}) {
  automaticPrestorage = automaticPrestorage === AUTO_PRESTORAGE_SAVE && Boolean(Dexie.currentTransaction);
  await ensureDefaultWorkspace();
  const memberContext = await getActiveMemberContext();
  workspaceId = workspaceId || memberContext.workspaceId;
  if (expectedWorkspaceId && expectedWorkspaceId !== memberContext.workspaceId) throw new Error("工作区已变化，请返回列表重新打开商品。");
  if (workspaceId !== memberContext.workspaceId) throw new Error("只能在当前工作区保存商品，请先切换工作区。");
  const statusDefinitions = await getSelectionStatusDefinitions();
  const normalizedDraft = defaultProductDraft(draft);
  const validation = validateProductDraft(normalizedDraft);
  if (!catalogProductName(normalizedDraft.name) && !(status === "draft" && normalizedDraft.prestorage)) throw new Error("商品名称不能为空，也不能使用未建立商品档案等占位文字。");

  const normalizedVariants = normalizedDraft.variants
    .filter((variant) => catalogText(variant.platformSku))
    .map((variant) => ({
      ...variant,
      platformSku: normalizePlatformSku(variant.platformSku),
      canonicalPlatformSku: canonicalPlatformSku(variant.platformSku),
      warehouseSku: catalogText(variant.warehouseSku) ? normalizeWarehouseSku(variant.warehouseSku) : "",
      canonicalWarehouseSku: catalogText(variant.warehouseSku) ? canonicalWarehouseSku(variant.warehouseSku) : "",
    }));
  assertUniquePlatformSkus(normalizedVariants.map((variant) => ({ workspaceId, platformSku: variant.platformSku })));

  const normalizedSkc = catalogText(normalizedDraft.platformSkc)
    ? normalizePlatformSkc(normalizedDraft.platformSkc)
    : "";
  const canonicalSkc = normalizedSkc ? canonicalPlatformSkc(normalizedSkc) : "";
  const legacySupplier = {
    supplierCode: normalizedDraft.supplierCode,
    supplierName: normalizedDraft.supplierName,
    sourceProductId: normalizedDraft.sourceProductId,
    sourceUrl: normalizedDraft.sourceUrl,
    shippingAmount: normalizedDraft.shippingAmount,
    handlingFee: normalizedDraft.handlingFee,
    variants: normalizedDraft.variants,
  };
  const normalizedSuppliers = (Array.isArray(normalizedDraft.suppliers) && normalizedDraft.suppliers.length > 0
    ? normalizedDraft.suppliers
    : [legacySupplier])
    .map((supplier) => ({
      ...supplier,
      supplierId: catalogSupplierIdentity(supplier),
      supplierCode: catalogText(supplier.supplierCode),
      supplierName: catalogText(supplier.supplierName),
      sourceProductId: catalogText(supplier.sourceProductId),
      sourceUrl: catalogText(supplier.sourceUrl),
      shippingAmount: Number(supplier.shippingAmount) || 0,
      handlingFee: Number(supplier.handlingFee) || 0,
      variants: Array.isArray(supplier.variants) ? supplier.variants : [],
    }))
    .filter(catalogSupplierHasData);
  let supplierProfiles = catalogSupplierProfiles(normalizedSuppliers);
  const pendingVariants = catalogPendingVariants(normalizedDraft.variants);
  const primarySupplier = supplierProfiles[0] ?? {};
  const now = new Date().toISOString();
  const resolvedProductId = productId || makeId("PROD");
  let savedProduct = null;

  await db.transaction(
    "rw",
    db.products,
    db.platformSkus,
    db.supplierOffers,
    db.captures,
    db.auditEvents,
    db.catalogManualCosts,
    db.costApprovals,
    db.erpCostRows,
    db.erpCostBatches,
    db.erpCostRequests,
    db.erpCostInbox,
    db.profitLines,
    db.salesRows,
    db.ledgers,
    db.importBatches,
    db.settings,
    db.workspaces,
    async () => {
      const currentContext = await getActiveMemberContext();
      if (currentContext.workspaceId !== workspaceId || currentContext.memberId !== memberContext.memberId || currentContext.role !== memberContext.role) throw new Error("工作区或成员已变化，请返回列表重新打开商品。");
      const existingProduct = await db.products.get(resolvedProductId);
      if (existingProduct?.attributes?.catalogOrigin === 'ledger_import' && existingProduct.attributes.fieldEdits?.productStatus
        && !normalizedDraft.statusEdited && !normalizedDraft.fieldEdits?.productStatus) {
        normalizedDraft.productStatus = existingProduct.productStatus;
      }
      if (productId && !existingProduct) throw new Error("找不到对应的商品档案。");
      const capture = captureId ? await db.captures.get(captureId) : null;
      if (captureId && !capture) throw new Error("找不到对应的采集记录。");
      if (existingProduct && !selectionRecordVisible(existingProduct, memberContext)) throw new Error("当前账号无权访问该商品。");
      if (capture && !selectionRecordVisible(capture, memberContext)) throw new Error("当前账号无权访问该采集记录。");
      if (capture && ["confirmed", "ignored"].includes(capture.status)) throw new Error("该采集记录已经结束处理。");
      const excluded = new Set((normalizedDraft.excludedIdentitySkus ?? []).map(canonicalPlatformSku));
      const unresolved = (normalizedDraft.identityConflicts ?? []).filter(item => !excluded.has(canonicalPlatformSku(item.platformSku)));
      if (unresolved.length) throw new Error(`平台 SKU ${unresolved.map(item => item.platformSku).join("、")} 的归属有冲突，请定位并明确排除冲突分支后保存。`);
      if (normalizedDraft.legacyStatusConflict && !normalizedDraft.statusEdited) throw new Error("旧状态含有矛盾信息，请选择本次商品状态后保存。");
      // A draft-save call must not silently downgrade an existing formal record.
      if (existingProduct?.status === "active") status = "active";
      if (automaticPrestorage && !canAutoPromotePrestorage(existingProduct)) throw new Error("预存资料状态已变化，请重新读取。");
      const prestorageFlow = Boolean(normalizedDraft.prestorage || isPrestorageProduct(existingProduct));
      if (status === "active" && prestorageFlow && existingProduct?.status !== "active" && !automaticPrestorage) {
        const historicalRows = buildSelectionReferenceRows(await getSelectionReferenceSnapshot());
        const readiness = productPrestorageReadiness({ draft: normalizedDraft, historicalRows });
        if (!readiness.ready) throw new Error(`预存资料尚未齐全：${readiness.labels.join("、")}。`);
      }
      if (status === "active") {
        const statusDefinition = selectionStatusById(statusDefinitions, normalizedDraft.productStatus ?? normalizedDraft.salesStatus);
        const historicalRows = statusDefinition?.requiresReadiness ? buildSelectionReferenceRows(await getSelectionReferenceSnapshot({ compact: !Dexie.currentTransaction })) : [];
        assertProductSaveReadiness(normalizedDraft, statusDefinition, historicalRows);
      }

      for (const variant of normalizedVariants) {
        const duplicate = await db.platformSkus
          .where("[workspaceId+canonicalPlatformSku]")
          .equals([workspaceId, variant.canonicalPlatformSku])
          .first();
        if (duplicate && duplicate.productId !== resolvedProductId) {
          throw new Error(`平台 SKU ${variant.platformSku} 已属于其他商品，工作区内不能重复。`);
        }
      }

      const existingSkus = await db.platformSkus.where("productId").equals(resolvedProductId).filter(row => (row.workspaceId ?? workspaceId) === workspaceId).toArray();
      const existingOffers = await db.supplierOffers.where("productId").equals(resolvedProductId).filter(row => (row.workspaceId ?? workspaceId) === workspaceId).toArray();
      const oldProfiles = catalogDisplaySupplierProfiles(existingProduct, existingOffers);
      normalizedSuppliers.forEach((supplier, index) => {
        const original = (draft.suppliers?.length ? draft.suppliers[index] : draft) ?? {};
        const old = oldProfiles.find(profile => profile.supplierId === supplier.supplierId)
          ?? (!original.supplierId && !original.id ? oldProfiles[index] : null);
        if (!old) return;
        supplier.supplierId = old.supplierId;
        if (!Object.hasOwn(original, "supplierCode")) supplier.supplierCode = old.supplierCode;
        if (!Object.hasOwn(original, "sourceProductId")) supplier.sourceProductId = old.sourceProductId;
        if (!Object.hasOwn(original, "shippingAmount") || quoteEditIntent != null && !(quoteEditIntent.supplierIds ?? []).includes(supplier.supplierId)) supplier.shippingAmount = old.shippingAmount;
        if (!Object.hasOwn(original, "handlingFee") || quoteEditIntent != null && !(quoteEditIntent.supplierIds ?? []).includes(supplier.supplierId)) supplier.handlingFee = old.handlingFee;
      });
      supplierProfiles = catalogSupplierProfiles(normalizedSuppliers);
      const fieldEdits = automaticPrestorage ? existingProduct?.attributes?.fieldEdits ?? {} : productFieldEdits({ draft, existingProduct, existingSkus });
      if (!catalogProductName(existingProduct?.name) && !catalogProductName(normalizedDraft.name) && !normalizedDraft.fieldEdits?.name) delete fieldEdits.name;
      if (existingProduct && normalizedSkc && existingSkus.some(sku => sku.platformSkc && canonicalPlatformSkc(sku.platformSkc) !== canonicalSkc && normalizedVariants.some(variant => variant.canonicalPlatformSku === sku.canonicalPlatformSku))) throw new Error("已有平台 SKU 的 SKC 关系发生冲突，不能静默改绑，请定位对应分支。");
      const skuByCanonical = new Map(existingSkus.map((sku) => [sku.canonicalPlatformSku, sku]));
      const skuRows = normalizedVariants.map((variant) => ({
        id: skuByCanonical.get(variant.canonicalPlatformSku)?.id ?? makeId("SKU"),
        workspaceId,
        productId: resolvedProductId,
        platformSku: variant.platformSku,
        canonicalPlatformSku: variant.canonicalPlatformSku,
        warehouseSku: variant.warehouseSku,
        canonicalWarehouseSku: variant.canonicalWarehouseSku,
        platformSkc: normalizedSkc,
        canonicalPlatformSkc: canonicalSkc,
        sourceSku: catalogText(variant.sourceSku),
        attribute: catalogText(variant.attribute),
        color: catalogText(variant.color),
        swatch: catalogText(variant.swatch) || "#9ca3af",
        imageUrl: catalogText(variant.imageUrl),
        status: status === "active" ? "active" : "draft",
        salePrice: productSalePrice(variant.salePrice),
        salePriceSource: fieldEdits.variants?.[variant.canonicalPlatformSku]?.salePrice ? { kind: "manual" } : variant.salePriceSource ?? null,
        createdAt: skuByCanonical.get(variant.canonicalPlatformSku)?.createdAt ?? now,
        updatedAt: now,
      }));
      const savedSkuByCanonical = new Map(skuRows.map((sku) => [sku.canonicalPlatformSku, sku]));
      const activeOfferByKey = new Map(existingOffers
        .filter(activeSupplierOffer)
        .map((offer) => [offer.offerKey ?? catalogSupplierOfferKey({
          productId: resolvedProductId,
          supplierId: catalogSupplierIdentity(offer, offer.id),
          canonicalPlatformSku: offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku),
        }), offer]));
      const activeOfferKeys = new Set(activeOfferByKey.keys());
      const replacementRows = [];
      const nextActiveOffers = normalizedSuppliers.flatMap((supplier, supplierIndex) => {
        const legacyPrimaryQuote = supplierIndex === 0 && supplier.catalogSource !== "erp";
        const supplierVariants = normalizedVariants.map((variant) => {
          const supplierVariant = supplier.variants.find((item) => {
            const platformSku = catalogText(item.platformSku);
            return platformSku && canonicalPlatformSku(platformSku) === variant.canonicalPlatformSku;
          }) ?? {};
          return {
            ...variant,
            sourceSku: supplierVariant.sourceSku ?? variant.sourceSku,
            purchaseUnitPrice: supplierVariant.purchaseUnitPrice ?? (legacyPrimaryQuote ? variant.purchaseUnitPrice : ""),
            purchasePackCount: supplierVariant.purchasePackCount ?? (legacyPrimaryQuote ? variant.purchasePackCount : 0),
            unitsPerPack: supplierVariant.unitsPerPack ?? (legacyPrimaryQuote ? variant.unitsPerPack : 1),
          };
        });
        const pendingProfile = oldProfiles.find(profile => profile.supplierId === supplier.supplierId);
        const pendingQuotes = pendingProfile?.variants?.filter(item => !catalogText(item.platformSku) && catalogText(item.purchaseUnitPrice)) ?? [];
        const pricedVariants = supplierVariants.filter(item => catalogText(item.purchaseUnitPrice));
        // First assigning platform identities materializes an already saved pending
        // quotation. Only unchanged quote values qualify; metadata cannot create one.
        const pendingBinding = Boolean(existingProduct && existingSkus.length === 0 && existingOffers.length === 0
          && pricedVariants.length > 0 && pricedVariants.length === pendingQuotes.length
          && pricedVariants.every((variant, index) => {
            const pending = pendingQuotes.find(item => catalogText(item.sourceSku) && catalogText(item.sourceSku) === catalogText(variant.sourceSku)) ?? pendingQuotes[index];
            return ["purchaseUnitPrice", "purchasePackCount", "unitsPerPack"].every(field => Number(variant[field]) === Number(pending?.[field]));
          }));
        const editQuote = supplierQuoteEdited({ supplier, supplierIndex, variants: supplierVariants, existingOffers, isNew: !existingProduct, intent: quoteEditIntent, pendingBinding });
        if (!editQuote) return existingOffers.filter(offer => activeSupplierOffer(offer) && catalogSupplierIdentity(offer, offer.id) === supplier.supplierId);
        for (const offer of existingOffers.filter(offer => activeSupplierOffer(offer) && catalogSupplierIdentity(offer, offer.id) === supplier.supplierId)) activeOfferKeys.delete(offer.offerKey ?? catalogSupplierOfferKey({ productId: resolvedProductId, supplierId: supplier.supplierId, canonicalPlatformSku: offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku) }));
        const totalPurchasePacks = supplierVariants.reduce((sum, variant) => sum + Number(variant.purchasePackCount ?? 0), 0);
        return supplierVariants.filter(variant => catalogText(variant.purchaseUnitPrice)).map((variant) => {
          const landedUnitCost = calculateSupplierLandedUnitCost({
            purchaseUnitPrice: variant.purchaseUnitPrice,
            shippingAmount: supplier.shippingAmount,
            totalPurchasePacks,
            handlingFee: supplier.handlingFee,
            unitsPerPack: variant.unitsPerPack,
          });
          const platformSkuId = savedSkuByCanonical.get(variant.canonicalPlatformSku)?.id ?? null;
          const offerKey = catalogSupplierOfferKey({
            productId: resolvedProductId,
            supplierId: supplier.supplierId,
            canonicalPlatformSku: variant.canonicalPlatformSku,
          });
          activeOfferKeys.add(offerKey);
          const current = activeOfferByKey.get(offerKey);
          const candidate = {
            id: current?.id ?? makeId("OFFER"),
            workspaceId,
            productId: resolvedProductId,
            platformSkuId,
            platformSku: variant.platformSku,
            canonicalPlatformSku: variant.canonicalPlatformSku,
            supplierId: supplier.supplierId,
            offerKey,
            source: "1688",
            sourceProductId: supplier.sourceProductId,
            sourceUrl: supplier.sourceUrl,
            supplierCode: supplier.supplierCode,
            supplierName: supplier.supplierName,
            sourceSku: catalogText(variant.sourceSku),
            purchaseUnitPrice: Number(variant.purchaseUnitPrice),
            shippingAmount: supplier.shippingAmount,
            handlingFee: supplier.handlingFee,
            purchasePackCount: Number(variant.purchasePackCount) || 0,
            totalPurchasePacks,
            unitsPerPack: Number(variant.unitsPerPack) || 1,
            landedUnitCost,
            referenceUnitCost: landedUnitCost,
            currency: "CNY",
            calculatedAt: now,
            status: "active",
            supersededAt: null,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
          };
          if (current && supplierOfferContent(current) !== supplierOfferContent(candidate)) {
            replacementRows.push({ ...current, status: "superseded", supersededAt: now, updatedAt: now });
            return { ...candidate, id: makeId("OFFER"), createdAt: now };
          }
          return current ? { ...current, ...candidate, calculatedAt: current.calculatedAt ?? now, updatedAt: current.updatedAt ?? now } : candidate;
        });
      });
      const retiredRows = existingOffers
        .filter((offer) => activeSupplierOffer(offer))
        .filter((offer) => !activeOfferKeys.has(offer.offerKey ?? catalogSupplierOfferKey({
          productId: resolvedProductId,
          supplierId: catalogSupplierIdentity(offer, offer.id),
          canonicalPlatformSku: offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku),
        })))
        .map((offer) => ({ ...offer, status: "superseded", supersededAt: now, updatedAt: now }));
      const unchangedHistory = existingOffers.filter((offer) => !activeSupplierOffer(offer));
      const untouchedOffers = existingOffers.filter(offer => activeSupplierOffer(offer) && activeOfferKeys.has(offer.offerKey ?? catalogSupplierOfferKey({ productId: resolvedProductId, supplierId: catalogSupplierIdentity(offer, offer.id), canonicalPlatformSku: offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku) })) && !nextActiveOffers.some(item => item.offerKey === (offer.offerKey ?? catalogSupplierOfferKey({ productId: resolvedProductId, supplierId: catalogSupplierIdentity(offer, offer.id), canonicalPlatformSku: offer.canonicalPlatformSku ?? canonicalPlatformSku(offer.platformSku) }))));
      nextActiveOffers.push(...untouchedOffers);
      const offerRows = [...unchangedHistory, ...replacementRows, ...retiredRows, ...nextActiveOffers];
      const referenceCosts = nextActiveOffers.map((offer) => offer.landedUnitCost).filter((cost) => Number.isFinite(cost) && cost > 0);
      savedProduct = {
        ...(existingProduct ?? {}),
        id: resolvedProductId,
        workspaceId,
        name: catalogText(normalizedDraft.name),
        englishTitle: existingProduct?.englishTitle ?? catalogText(normalizedDraft.englishTitle),
        salesPlatform: existingProduct?.salesPlatform ?? catalogText(normalizedDraft.salesPlatform),
        publicationStatus: existingProduct?.publicationStatus ?? normalizeProductPublicationStatus(normalizedDraft.publicationStatus),
        productStatus: resolveProductStatus({ ...normalizedDraft, productStatus: normalizedDraft.productStatus ?? normalizedDraft.salesStatus }, statusDefinitions).statusId,
        platformSkc: normalizedSkc,
        canonicalPlatformSkc: canonicalSkc,
        store: catalogText(normalizedDraft.store),
        imageUrl: catalogText(normalizedDraft.imageUrl),
        packageWeight: existingProduct?.packageWeight ?? (Number(normalizedDraft.packageWeight) || null),
        supplierCode: primarySupplier.supplierCode ?? catalogText(normalizedDraft.supplierCode),
        supplierName: primarySupplier.supplierName ?? catalogText(normalizedDraft.supplierName),
        sourceProductId: primarySupplier.sourceProductId ?? catalogText(normalizedDraft.sourceProductId),
        sourceUrl: primarySupplier.sourceUrl ?? catalogText(normalizedDraft.sourceUrl),
        ownerId: existingProduct?.ownerId ?? capture?.ownerId ?? (catalogText(normalizedDraft.ownerId) || memberContext.memberId),
        visibility: catalogText(normalizedDraft.visibility) || existingProduct?.visibility || (memberContext.canSeeAllSelection ? "workspace" : "private"),
        salesStatus: existingProduct ? existingProduct.salesStatus : resolveSelectionStatusId(catalogText(normalizedDraft.salesStatus) || (status === "active" ? "on_sale" : "pending_review"), statusDefinitions),
        tags: normalizeProductTags(normalizedDraft.tags),
        notes: catalogText(normalizedDraft.notes),
        sourceCaptureId: captureId ?? existingProduct?.sourceCaptureId ?? null,
        status,
        skuCount: skuRows.length,
        referenceCost: referenceCosts.length > 0 ? Math.min(...referenceCosts) : null,
        currency: "CNY",
        attributes: {
          ...(existingProduct?.attributes ?? {}),
          supplierProfiles,
          pendingVariants,
          fieldEdits,
          ...(prestorageFlow ? { prestorage: { ...(existingProduct?.attributes?.prestorage ?? {}), autoPromote: true, ...(status === "active" ? { promotedAt: now } : {}) } } : {}),
          catalogOrigin: existingProduct?.attributes?.catalogOrigin ?? normalizedDraft.catalogOrigin ?? null,
          excludedIdentitySkus: normalizedDraft.excludedIdentitySkus ?? existingProduct?.attributes?.excludedIdentitySkus ?? [],
          variantChoices: normalizedDraft.variantChoices ?? existingProduct?.attributes?.variantChoices ?? {},
          excludedVariants: normalizedDraft.excludedVariants ?? existingProduct?.attributes?.excludedVariants ?? [],
        },
        createdAt: existingProduct?.createdAt ?? now,
        updatedAt: now,
      };

      await db.products.put(savedProduct);
      await db.platformSkus.bulkDelete(existingSkus.map(sku => sku.id));
      if (skuRows.length > 0) await db.platformSkus.bulkAdd(skuRows);
      if (offerRows.length > 0) await db.supplierOffers.bulkPut(offerRows);

      let savedCapture = capture;
      if (capture) {
        savedCapture = {
          ...capture,
          draft: normalizedDraft,
          validation,
          status: status === "active" ? "confirmed" : capture.status,
          confirmedProductId: status === "active" ? resolvedProductId : null,
          confirmedAt: status === "active" ? now : null,
          confirmedBy: status === "active" ? savedBy : null,
          updatedAt: now,
        };
        await db.captures.put(savedCapture);
      }

      await db.auditEvents.add({
        workspaceId,
        objectType: "product",
        objectId: resolvedProductId,
        action: existingProduct ? "product_updated" : "product_created",
      actorId: savedBy,
      createdAt: now,
      after: {
        status,
        platformSkc: normalizedSkc,
        platformSkuCount: skuRows.length,
        captureId,
        ...(automaticPrestorage ? { systemSource: "prestorage-auto-promotion", completenessVersion: 1 } : {}),
        snapshot: {
          product: savedProduct,
          platformSkus: skuRows,
          supplierOffers: offerRows,
        },
      },
      });
      if (capture && status === "active") {
        await db.auditEvents.add({
          workspaceId,
          objectType: "capture",
          objectId: captureId,
          action: "capture_confirmed",
          actorId: savedBy,
          createdAt: now,
          after: {
            productId: resolvedProductId,
            platformSkuCount: skuRows.length,
            snapshot: savedCapture,
          },
        });
      }
    },
  );

  if (status === "draft" && canAutoPromotePrestorage(savedProduct)) {
    try {
      const promoted = await promoteSelectionPrestorageRecord({ productId: savedProduct.id, expectedWorkspaceId: workspaceId });
      if (promoted.product) savedProduct = promoted.product;
    } catch (error) { return { product: savedProduct, validation, promotionError: error.message }; }
  }
  return { product: savedProduct, validation };
}

// Global automation does not need finance/history when there is no candidate.
export async function getSelectionPrestorageAutomationSnapshot({ signal } = {}) {
  const context = await getActiveMemberContext();
  const productIds = [];
  await db.products.each(product => {
    signal?.throwIfAborted();
    if (selectionRecordVisible(product, context) && canAutoPromotePrestorage(product)) productIds.push(product.id);
  });
  if (!productIds.length) return { workspaceId: context.workspaceId, products: [] };
  signal?.throwIfAborted();
  const snapshot = await getSelectionPrestorageSnapshot({ productIds, signal });
  const candidates = [];
  for (const product of snapshot.products) candidates.push({ id: product.id, autoPromote: product.autoPromote,
    readiness: { ready: product.readiness.ready },
    ...(product.autoPromote && product.readiness.ready ? { fingerprint: await prestorageAttemptFingerprint(product) } : {}) });
  // The automation re-reads full source evidence in its atomic promotion. Its
  // live subscription only needs candidate IDs/readiness, never catalog rows,
  // complete drafts, supplier histories or the source snapshot.
  return { workspaceId: snapshot.workspaceId, products: candidates };
}

// A single source projection supplies both the staging UI and the automation.
// Group once so a large import does not rebuild the reference index per product.
export async function getSelectionPrestorageSnapshot({ store = "all", productIds = null, signal } = {}) {
  const [snapshot, context, statusDefinitions, storedProducts, storedSkus, storedOffers] = await Promise.all([
    getSelectionReferenceSnapshot({ compact: !Dexie.currentTransaction, currentAdoptionsOnly: true, store, signal }), getActiveMemberContext(), getSelectionStatusDefinitions(),
    db.products.toArray(), db.platformSkus.toArray(), db.supplierOffers.toArray(),
  ]);
  const visibleProducts = storedProducts.filter(product => selectionRecordVisible(product, context));
  const visibleIds = new Set(visibleProducts.map(product => product.id));
  const platformSkus = storedSkus.filter(row => (row.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId && visibleIds.has(row.productId));
  const supplierOffers = storedOffers.filter(row => (row.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId && visibleIds.has(row.productId));
  if (snapshot.workspaceId !== context.workspaceId) throw new Error("工作区已变化，请重新读取预存资料。");
  const rows = buildSelectionReferenceRows(snapshot);
  const byProduct = new Map(), offersByProduct = new Map(), bySkc = new Map(), bySku = new Map();
  const append = (map, key, row) => { const items = map.get(key) ?? []; items.push(row); map.set(key, items); };
  platformSkus.forEach(row => append(byProduct, row.productId, row));
  supplierOffers.forEach(row => append(offersByProduct, row.productId, row));
  rows.forEach(row => { bySku.set(row.canonicalPlatformSku, row); if (row.platformSkc) append(bySkc, canonicalPlatformSkc(row.platformSkc), row); });
  const ownershipBySku = new Map(platformSkus.map(row => [row.canonicalPlatformSku ?? canonicalPlatformSku(row.platformSku), row]));
  const allWorkspaceProducts = storedProducts.filter(product => (product.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId && product.status !== "deleted");
  const fullOwnership = storedSkus.filter(row => (row.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId);
  const ownerCounts = new Map(), parentCounts = new Map();
  fullOwnership.forEach(row => { const key = row.canonicalPlatformSku ?? canonicalPlatformSku(row.platformSku); ownerCounts.set(key, (ownerCounts.get(key) ?? 0) + 1); });
  allWorkspaceProducts.filter(product => product.platformSkc).forEach(product => { const key = canonicalPlatformSkc(product.platformSkc); parentCounts.set(key, (parentCounts.get(key) ?? 0) + 1); });
  const targetIds = productIds ? new Set(productIds) : null;
  const ledgerListed = new Set(snapshot.ledgerListedProductIds);
  const products = visibleProducts.filter(product => isPrestorageProduct(product) && (!targetIds || targetIds.has(product.id))).map(product => {
    if (ledgerListed.has(product.id)) product = { ...product, productStatus: 'on_sale' };
    const skuRows = byProduct.get(product.id) ?? [];
    const draft = storedProductEditorDraft({ product, skuRows, storedOffers: offersByProduct.get(product.id) ?? [], statusDefinitions });
    const related = [...new Map([...(product.platformSkc ? bySkc.get(canonicalPlatformSkc(product.platformSkc)) ?? [] : []), ...skuRows.map(sku => bySku.get(sku.canonicalPlatformSku ?? canonicalPlatformSku(sku.platformSku))).filter(Boolean)].map(row => [row.canonicalPlatformSku, row])).values()];
    const projection = prefillErpProductDraft({ draft, productId: product.id, rows: related, ownership: related.map(row => ownershipBySku.get(row.canonicalPlatformSku)).filter(Boolean) });
    const readiness = productPrestorageReadiness({ ...projection, historicalRows: related });
    if (skuRows.some(row => ownerCounts.get(row.canonicalPlatformSku ?? canonicalPlatformSku(row.platformSku)) > 1) || product.platformSkc && parentCounts.get(canonicalPlatformSkc(product.platformSkc)) > 1) {
      readiness.ready = false; readiness.labels.push("商品归属待核对"); readiness.missing.push({ key: "ownership_conflict", label: "商品归属待核对" });
    }
    return { ...product, name: projection.draft.name, imageUrl: projection.draft.imageUrl, draft: projection.draft, prefill: projection.prefill, readiness, autoPromote: canAutoPromotePrestorage(product) };
  });
  const unlinkedReadiness = new Map();
  for (const row of (targetIds ? [] : rows.filter(row => !row.productId))) {
    const key = row.platformSkc ? canonicalPlatformSkc(row.platformSkc) : `SKU:${row.canonicalPlatformSku}`;
    if (unlinkedReadiness.has(key)) continue;
    const related = row.platformSkc ? bySkc.get(key) ?? [row] : [row];
    const projection = prefillErpProductDraft({ draft: defaultProductDraft({ platformSkc: row.platformSkc, variants: [] }), rows: related, platformSku: row.platformSku, ownership: related.map(row => ownershipBySku.get(row.canonicalPlatformSku)).filter(Boolean) });
    unlinkedReadiness.set(key, {
      ...productPrestorageReadiness({ ...projection, historicalRows: related }),
      productName: projection.draft.name,
    });
  }
  return { workspaceId: context.workspaceId, revision: sourceRevision(), products, rows, unlinkedReadiness: Object.fromEntries(unlinkedReadiness), sourceSnapshot: snapshot };
}

export async function promoteSelectionPrestorageRecord({ productId, expectedWorkspaceId } = {}) {
  const results = await promoteSelectionPrestorageRecords({ productIds: [productId], expectedWorkspaceId });
  return results[0];
}

// Bounded atomic groups keep a large ERP return from rebuilding the entire
// source projection for every SKU. All candidates are re-read under this lock.
export async function promoteSelectionPrestorageRecords({ productIds = [], expectedWorkspaceId } = {}) {
  const ids = [...new Set(productIds.filter(Boolean))].slice(0, 20);
  if (!ids.length) return [];
  return db.transaction('rw', db.products, db.platformSkus, db.supplierOffers, db.captures, db.auditEvents,
    db.catalogManualCosts, db.costApprovals, db.erpCostRows, db.erpCostBatches, db.erpCostRequests, db.erpCostInbox,
    db.profitLines, db.salesRows, db.ledgers, db.importBatches, db.settings, db.workspaces, async () => {
      const context = await getActiveMemberContext();
      if (context.workspaceId !== expectedWorkspaceId) return ids.map(() => ({ skipped: 'workspace_changed' }));
      const snapshot = await getSelectionPrestorageSnapshot({ productIds: ids });
      const byId = new Map(snapshot.products.map(product => [product.id, product]));
      const results = [];
      for (const id of ids) {
        const product = byId.get(id);
        if (!product?.autoPromote) { results.push({ skipped: 'unavailable' }); continue; }
        if (!product.readiness.ready) { results.push({ skipped: product.readiness.missing.some(item => item.key === 'ownership_conflict') ? 'identity_conflict' : 'incomplete', readiness: product.readiness }); continue; }
        results.push(await saveProductCatalogRecord({ productId: id, draft: { ...product.draft, prestorage: true }, status: 'active',
          savedBy: context.memberId, expectedWorkspaceId, automaticPrestorage: AUTO_PRESTORAGE_SAVE }));
      }
      return results;
    });
}

export async function saveCatalogManualCost({
  productId,
  platformSku,
  amount,
  note = "",
  confirmedBy = "local-user",
} = {}) {
  await ensureDefaultWorkspace();
  const context = await getActiveMemberContext();
  const normalizedSku = normalizePlatformSku(platformSku);
  const canonicalSku = canonicalPlatformSku(normalizedSku);
  const confirmedAmount = Number(amount);
  if (!productId) throw new Error("请选择需要确认成本的商品 SKU。");
  if (!canonicalSku) throw new Error("平台 SKU 不能为空。");
  if (!Number.isFinite(confirmedAmount) || confirmedAmount <= 0) throw new Error("人工确认成本必须大于 0。");

  const [product, sku] = await Promise.all([
    db.products.get(productId),
    db.platformSkus.where("[workspaceId+canonicalPlatformSku]").equals([context.workspaceId, canonicalSku]).first(),
  ]);
  if (!product || !selectionRecordVisible(product, context)) throw new Error("找不到可编辑的商品档案。");
  if (!sku || sku.productId !== productId) throw new Error("该平台 SKU 不属于当前商品档案。");

  const now = new Date().toISOString();
  const saved = {
    id: makeId("CATCOST"),
    workspaceId: context.workspaceId,
    productId,
    platformSkuId: sku.id,
    platformSku: normalizedSku,
    canonicalPlatformSku: canonicalSku,
    amount: confirmedAmount,
    currency: "CNY",
    kind: "manual_confirmed",
    status: "active",
    note: catalogText(note),
    confirmedBy,
    confirmedAt: now,
    createdAt: now,
    updatedAt: now,
  };

  await db.transaction("rw", db.catalogManualCosts, db.auditEvents, async () => {
    const existing = (await db.catalogManualCosts.toArray())
      .filter((item) => item.workspaceId === context.workspaceId && item.productId === productId && item.canonicalPlatformSku === canonicalSku && item.status === "active");
    for (const current of existing) {
      await db.catalogManualCosts.put({ ...current, status: "superseded", supersededAt: now, updatedAt: now });
    }
    await db.catalogManualCosts.add(saved);
    await db.auditEvents.add({
      workspaceId: context.workspaceId,
      objectType: "catalog_manual_cost",
      objectId: saved.id,
      action: "catalog_manual_cost_confirmed",
      actorId: confirmedBy,
      createdAt: now,
      before: existing.map((item) => ({ id: item.id, amount: item.amount, status: item.status })),
      after: { snapshot: { catalogManualCost: saved } },
    });
  });

  return saved;
}

// The compact path is an explicitly derived UI contract. Source records remain
// intact in the business database and the legacy snapshot remains available.
export async function getSelectionReferenceSnapshot(options = {}) {
  options.signal?.throwIfAborted();
  if (options.compact && !Dexie.currentTransaction) {
    const read = () => retrySourceRead(() => readCompactSelectionSnapshot(options));
    try { return await read(); }
    catch (error) {
      // A foreground reader may have joined an in-flight catalog job just as
      // its background owner navigated away. Let the remaining reader finish.
      if (error.name !== 'AbortError' || options.signal?.aborted) throw error;
      return read();
    }
  }
  const context = await getActiveMemberContext();
  const batchRead = options.projectedCatalogCosts ? Promise.resolve(options.projectedCatalogCosts.batches) : readSelectionBatches(options.signal);
  const ledgerRead = db.ledgers.where('workspaceId').equals(context.workspaceId).toArray();
  const costRead = options.projectedCatalogCosts ?? (options.projectCostEvidence
    ? Promise.all([batchRead, ledgerRead]).then(([batches, ledgers]) => readSelectionCostProjection(batches, ledgers, options.signal))
    : db.erpCostRows.toArray().then(costs => ({ costs })));
  const [platformSkus, products, supplierOffers, catalogManualCosts, costData, profitLines, allSales, ledgers, importBatches, erpBatches, erpRequests] = await Promise.all([
    db.platformSkus.toArray(),
    db.products.toArray(),
    db.supplierOffers.toArray(),
    db.catalogManualCosts.toArray(),
    costRead,
    db.profitLines.toArray(),
    options.selectionSalesFacts ? [] : ledgerRead.then(owned => {
      const query = db.salesRows.where('ledgerId').anyOf(owned.map(ledger => ledger.id));
      return options.projectSales ? readSelectionSalesProjection(query, options.signal) : query.toArray();
    }),
    ledgerRead,
    db.importBatches.toArray(),
    batchRead,
    db.erpCostRequests.toArray(),
  ]);
  const erpCosts = costData.costs;
  const salesRows = allSales.filter(row => row.workspaceId === context.workspaceId).sort((a, b) => Dexie.cmp(a.id, b.id));
  options.signal?.throwIfAborted();
  if (options.selectionSalesFacts && options.selectionSalesFacts.workspaceId !== context.workspaceId) throw new Error("工作区已变化，请重新读取商品资料。");
  const sourceSnapshot = { platformSkus, products, salesRows: options.selectionSalesFacts?.ledgerIdentityRows ?? salesRows, ledgers, importBatches };
  const visibleProducts = products.filter((product) => selectionRecordVisible(product, context));
  const visibleProductIds = new Set(visibleProducts.map((product) => product.id));
  const workspaceMatch = (record) => (record.workspaceId ?? DEFAULT_WORKSPACE_ID) === context.workspaceId;
  const ledgerById = new Map(ledgers.filter(ledger => ledger.workspaceId === context.workspaceId).map(ledger => [ledger.id, ledger]));
  const requestById = new Map(erpRequests.filter(workspaceMatch).map(request => [request.id, request]));
  const catalogAllowed = await readErpCatalogPublicationGate(context.workspaceId);
  const publishedSourceBatches = erpBatches.filter(batch => {
    const request = requestById.get(batch.requestId);
    return workspaceMatch(batch) && batch.status === "published" && ledgerById.has(batch.ledgerId)
      && request?.workspaceId === batch.workspaceId && request?.ledgerId === batch.ledgerId
      && batch.sourceContract?.requestId === request?.id;
  });
  const publishedCatalogBatches = new Map(publishedSourceBatches.filter(batch => catalogAllowed({ ...batch.sourceContract, workspaceId: batch.workspaceId, ledgerId: batch.ledgerId })).map(batch => [batch.id, batch]));
  const publishedSourceBatchIds = new Set(publishedSourceBatches.map(batch => batch.sourceContract.batchId).filter(id => typeof id === 'string' && id));
  const [independentCatalogRecords, receivedCatalogRecords] = await Promise.all([
    readTrustedErpCatalogRecords(context, sourceSnapshot),
    readTrustedErpCostInboxCatalogRecords(context, sourceSnapshot, { excludedBatchIds: publishedSourceBatchIds, requests: erpRequests }),
  ]);
  options.signal?.throwIfAborted();
  const pendingCatalogRecords = receivedCatalogRecords.filter(record => !publishedSourceBatchIds.has(record.batchId));
  const catalogScopes = new Map(), catalogScopeKeys = new Map();
  const catalogScope = batch => {
    if (catalogScopes.has(batch.id)) return catalogScopes.get(batch.id);
    const requested = new Set((requestById.get(batch.requestId)?.platformSkcs ?? []).map(item => item?.platformSkc ?? item).filter(Boolean).map(canonicalPlatformSkc));
    const scope = (batch.sourceContract?.query?.platformSkcs ?? []).map(item => item?.platformSkc ?? item).filter(value => value && requested.has(canonicalPlatformSkc(value)));
    catalogScopes.set(batch.id, scope); catalogScopeKeys.set(batch.id, new Set(scope.map(canonicalPlatformSkc)));
    return scope;
  };
  const catalogRowMatches = (row, batch) => Boolean(batch && row.workspaceId === batch.workspaceId && row.ledgerId === batch.ledgerId && row.batchId === batch.id
    && row.platformSkc && (catalogScope(batch), catalogScopeKeys.get(batch.id).has(canonicalPlatformSkc(row.platformSkc)))
    && (!row.sourceEnvelopeBatchId || row.sourceEnvelopeBatchId === batch.sourceContract.batchId));
  const batchById = new Map(importBatches.filter(batch => batch.workspaceId === context.workspaceId && batch.status === "completed" && ledgerById.has(batch.ledgerId)).map(batch => [batch.id, batch]));
  const ledgerIdentityRows = options.selectionSalesFacts?.ledgerIdentityRows ?? salesRows.filter(row => {
    const batch = batchById.get(row.batchId);
    return workspaceMatch(row) && ledgerById.has(row.ledgerId) && batch?.ledgerId === row.ledgerId;
  }).map(row => ({
    platformSku: row.platformSku ?? row.sku, platformSkc: row.platformSkc, attribute: row.attribute,
    ledgerId: row.ledgerId, period: ledgerById.get(row.ledgerId).period, batchId: row.batchId,
    store: row.store, supplierNumber: row.supplierNumber, sourceSheet: row.sourceSheet, sourceRow: row.sourceRow,
    hasLedgerSale: hasPositiveCatalogSale(row, batchById.get(row.batchId).store ?? ''),
  }));
  const ledgerListed = ledgerListingDefaultCandidates(visibleProducts, platformSkus.filter(workspaceMatch), ledgerIdentityRows);
  if (ledgerListed.size) {
    // Older bulk status choices have an audit entry but no field-level edit marker.
    await db.auditEvents.where('objectId').anyOf([...ledgerListed]).each(event => {
      if (event.workspaceId === context.workspaceId && event.objectType === 'product'
        && event.action === 'product_sales_status_bulk_updated') ledgerListed.delete(event.objectId);
    });
  }
  const catalogEnvelopes = [
    ...[...publishedCatalogBatches.values()].map(batch => ({ envelope: { workspaceId: batch.workspaceId, ledgerId: batch.ledgerId, query: { unit: "platform_skc", platformSkcs: catalogScope(batch) }, rows: (batch.sourceContract.catalogRows ?? []).filter(row => catalogRowMatches(row, batch)), warehouseEvidence: batch.sourceContract.warehouseEvidence ?? [] }, batchId: batch.id, publishedAt: batch.publishedAt, period: ledgerById.get(batch.ledgerId)?.period, coverage: batch.sourceContract.catalogCoverage })),
    ...independentCatalogRecords.map(record => ({ envelope: record.catalog, batchId: record.catalog.batchId, publishedAt: record.receivedAt, period: record.catalog.ledgerPeriod, coverage: record.catalog.coverage })),
    ...pendingCatalogRecords,
  ];
  const baseCatalogRows = [...[...publishedCatalogBatches.values()].flatMap(batch => Array.isArray(batch.sourceContract?.catalogRows)
      ? batch.sourceContract.catalogRows.filter(row => catalogRowMatches(row, batch)).map(row => ({ ...row, catalogQuerySkcs: catalogScope(batch) })) : []),
      ...independentCatalogRecords.flatMap(record => erpProductCatalogRowsFromEnvelope(record.catalog, { batchId: record.catalog.batchId, publishedAt: record.receivedAt })),
      ...pendingCatalogRecords.flatMap(record => erpProductCatalogRowsFromEnvelope(record.envelope, record))];
  const archives = await db.settings.where('key').startsWith('product-archive:' + context.workspaceId + ':').toArray();
  const privateSkus = new Set(platformSkus.filter(sku => !visibleProductIds.has(sku.productId)).map(sku => canonicalPlatformSku(sku.platformSku)));
  let heads = costData.heads;
  if (!heads) {
    const collector = selectionCostHeads(ledgers, erpBatches, true);
    erpCosts.forEach(collector.add);
    heads = collector.heads;
  }
  const costConflicts = new Set(options.selectionSalesFacts?.packedParts?.flatMap(part => part.costConflicts) ?? selectionCostConflicts(allSales, context.workspaceId));
  const adoptedErpCosts = await selectionAdoptedErpCosts({heads, ledgerById, costConflicts, identities:ledgerIdentityRows,
    platformSkus:platformSkus.filter(workspaceMatch), visibleProducts, currentOnly:options.currentAdoptionsOnly});
  const archiveRows = archives.length ? projectProductArchiveRows({
    archives,
    platformSkus: platformSkus.filter(row => visibleProductIds.has(row.productId)), products: visibleProducts,
    erpCosts: erpCosts.filter(row => row.platformSku && !privateSkus.has(canonicalPlatformSku(row.platformSku))),
    erpBatches, workspaceId: context.workspaceId,
  }).rows : [];
  const existingMetadata = new Map();
  for (const row of [...erpCosts.filter(row => row.catalogEligible !== false && publishedCatalogBatches.has(row.batchId)), ...baseCatalogRows]) {
    if (!row.platformSku) continue;
    const key = canonicalPlatformSku(row.platformSku), fields = existingMetadata.get(key) ?? new Set();
    for (const field of ['productName', 'imageUrl', 'attribute']) if (row[field]) fields.add(field);
    existingMetadata.set(key, fields);
  }
  const importedCatalogRows = archiveRows.map(row => ({ ...row, ...Object.fromEntries(
    [...(existingMetadata.get(canonicalPlatformSku(row.platformSku)) ?? [])].map(field => [field, ''])) }));
  return {
    workspaceId: context.workspaceId,
    adoptedErpCosts,
    ...(options.selectionSalesFacts ? { selectionSalesFacts: options.selectionSalesFacts } : {}),
    salesRows: salesRows.filter(row => workspaceMatch(row) && batchById.get(row.batchId)?.ledgerId === row.ledgerId),
    importBatches: [...batchById.values()],
    ledgers: [...ledgerById.values()],
    platformSkus: platformSkus.filter((sku) => workspaceMatch(sku) && (!sku.productId || visibleProductIds.has(sku.productId))),
    products: visibleProducts.map(product => ledgerListed.has(product.id) ? { ...product, productStatus: 'on_sale' } : product),
    ledgerListedProductIds: [...ledgerListed],
    supplierOffers: supplierOffers.filter((offer) => activeSupplierOffer(offer) && workspaceMatch(offer) && (!offer.productId || visibleProductIds.has(offer.productId))),
    catalogManualCosts: catalogManualCosts.filter((item) => workspaceMatch(item) && (!item.productId || visibleProductIds.has(item.productId))),
    // Keep financial history intact. Its catalog projection must observe the
    // same published-batch scope as auxiliary metadata; unbound legacy rows
    // retain their existing compatibility behavior.
    erpCosts: erpCosts.filter(workspaceMatch).map(row => {
      if (!row.batchId) return row;
      const batch = publishedCatalogBatches.get(row.batchId);
      return { ...row, catalogEligible: catalogRowMatches(row, batch), ...(batch ? { catalogQuerySkcs: catalogScope(batch) } : {}) };
    }),
    erpCatalogRows: [...baseCatalogRows, ...importedCatalogRows],
    ...(options.projectedCatalogCosts
      ? { catalogEnvelopes }
      : { erpCatalogReferences: catalogEnvelopes.flatMap(source => erpCatalogReferenceCosts(source.envelope, source)) }),
    catalogCoverage: catalogEnvelopes.map(source => ({ batchId: source.batchId, period: source.period, publishedAt: source.publishedAt, platformSkcs: (source.envelope.query.platformSkcs ?? []).map(item => item.platformSkc ?? item), groups: source.coverage ?? null })),
    profitLines: profitLines.filter(workspaceMatch),
    ledgerIdentityRows,
  };
}


async function readSelectionBatches(signal) {
  const rows = [];
  await db.erpCostBatches.each(batch => {
    signal?.throwIfAborted();
    const source = batch.sourceContract;
    rows.push({ id:batch.id, workspaceId:batch.workspaceId, ledgerId:batch.ledgerId, requestId:batch.requestId,
      status:batch.status, publishedAt:batch.publishedAt, sourceContract: source && {
        requestId:source.requestId, batchId:source.batchId, query:source.query, sourceMeta:{catalogPublication:source.sourceMeta?.catalogPublication},
        ...(source.sourceMeta?.catalogPublication?.mode === 'on_demand' ? {} : {
          catalogRows:source.catalogRows, catalogCoverage:source.catalogCoverage, warehouseEvidence:source.warehouseEvidence,
        }),
      } });
  });
  return rows;
}

async function readSelectionCostProjection(batches, ledgers, signal) {
  const keys = await db.erpCostRows.toCollection().primaryKeys(), rows = [];
  const collector = selectionCostHeads(ledgers, batches);
  const costOnly = new Set(batches.filter(batch => batch.sourceContract?.sourceMeta?.catalogPublication?.mode === 'on_demand').map(batch => batch.id));
  // Drop repeated raw/financial evidence after each bounded read, before the
  // next chunk or Worker clone. Original rows are never modified.
  for (let offset = 0; offset < keys.length; offset += 32) {
    signal?.throwIfAborted();
    const ids = keys.slice(offset, offset + 32), first = ids[0], last = ids.at(-1);
    const chunk = Number.isSafeInteger(first) && Number.isSafeInteger(last) && last - first === ids.length - 1
      ? await db.erpCostRows.where(':id').between(first, last, true, true).toArray()
      : await db.erpCostRows.bulkGet(ids);
    for (const row of chunk) if (row) {
      collector.add(row);
      rows.push(projectSelectionErpCost(row, { costOnly: costOnly.has(row.batchId) }));
    }
  }
  return { costs:rows, heads:collector.heads };
}
async function readSelectionSalesProjection(query, signal) {
  const keys = await query.primaryKeys();
  const rows = [];
  for (let offset = 0; offset < keys.length; offset += 4000) {
    signal?.throwIfAborted();
    const chunk = await db.salesRows.bulkGet(keys.slice(offset, offset + 4000));
    for (const row of chunk) if (row) {
      const projected = {};
      for (const field of selectionSaleFields) if (row[field] !== undefined) projected[field] = row[field];
      rows.push(projected);
    }
  }
  return rows;
}

// A list can already be displaying a result too large for the bounded cache.
// Its rows keep that snapshot available to the editor only while in use.
const selectionSnapshotsByRows = new WeakMap();
let lastSelectionRead;
async function readCompactSelectionSnapshot({ platformSkc = "", platformSkus = [], store = "all", signal } = {}) {
  const observable = await observeSourceRevision();
  const revision = selectionReferenceRevision();
  const context = await getActiveMemberContext();
  assertSourceRevision(revision, selectionReferenceRevision);
  const compute = async () => {
    const factsRevision = salesFactsRevision();
    const [ledgers, importBatches] = await Promise.all([db.ledgers.where("workspaceId").equals(context.workspaceId).toArray(), db.importBatches.where("workspaceId").equals(context.workspaceId).toArray()]);
    async function readLedgerFacts(ledger) {
      const computeFacts = async () => {
        signal?.throwIfAborted();
        const pageChunks = await readPageSaleChunks(context.workspaceId, ledger.id, {parent: ledger, cache: observable});
        if (factsRevision) assertSourceRevision(factsRevision, salesFactsRevision);
        // Facts consume identity/period, sales and import coverage only. Formal
        // cost/status changes still invalidate the final reference projection.
        const factsLedger = { id: ledger.id, workspaceId: ledger.workspaceId, period: ledger.period };
        const facts = await runDerivedComputation("selection-facts", { pageChunks, preserveMissingOwner:true, ledgers: [factsLedger], importBatches: importBatches.filter(batch => batch.ledgerId === ledger.id), workspaceId: context.workspaceId }, { signal });
        if (factsRevision) assertSourceRevision(factsRevision, salesFactsRevision);
        return facts;
      };
      return observable && factsRevision ? cachedDerived({ scope: [context.workspaceId, ledger.id, ledger.period], formula: "selection-ledger-facts@8-settlement-hints", revision: factsRevision, revisionReader: salesFactsRevision, boundedMemory: true, compute: computeFacts }) : computeFacts();
    }
    // Cost rows are projected in bounded chunks while the sales worker builds
    // monthly facts. Keep sales reads sequential across ledgers.
    async function readAllFacts() {
      const parts = [];
      for (const ledger of ledgers) parts.push(await readLedgerFacts(ledger));
      return parts;
    }
    const [parts, projectedCatalogCosts] = await Promise.all([readAllFacts(), readSelectionBatches(signal).then(async batches =>
      ({ batches, ...await readSelectionCostProjection(batches, ledgers, signal) }))]);
    if (factsRevision) assertSourceRevision(factsRevision, salesFactsRevision);
    const selectionSalesFacts = { workspaceId: context.workspaceId, packedParts: parts, ledgerIdentityRows: parts.flatMap(unpackSelectionFactIdentities).sort((a, b) => Number(a.sourceOrder) - Number(b.sourceOrder)) };
    assertSourceRevision(revision, selectionReferenceRevision);
    signal?.throwIfAborted();
    const snapshot = await getSelectionReferenceSnapshot({ selectionSalesFacts, projectedCatalogCosts, currentAdoptionsOnly: true, signal });
    assertSourceRevision(revision, selectionReferenceRevision);
    if (snapshot.workspaceId !== context.workspaceId) throw new Error("工作区已变化，请重新读取商品资料。");
    const rows = await runDerivedComputation("selection", { ...snapshot, store }, { signal });
    return { workspaceId: context.workspaceId, dataVersion: revision, catalogCoverage: snapshot.catalogCoverage, ledgerListedProductIds: snapshot.ledgerListedProductIds, computedReferenceRows: rows };
  };
  const scope = [context.workspaceId, context.memberId, context.role, context.canSeeAllSelection, store];
  const key = observable && revision && JSON.stringify([scope, revision]);
  const displayed = key && lastSelectionRead?.key === key ? lastSelectionRead.snapshot.deref() : null;
  const result = displayed || (observable ? await cachedDerived({
    scope, formula: "selection-reference@12-prestorage-coverage", revision, revisionReader:selectionReferenceRevision, compute,
  }) : await compute());
  assertSourceRevision(revision, selectionReferenceRevision);
  if (key && !displayed && typeof WeakRef !== 'undefined') {
    selectionSnapshotsByRows.set(result.computedReferenceRows, result);
    lastSelectionRead = { key, snapshot: new WeakRef(result) };
  }
  const skus = new Set(platformSkus.filter(Boolean).map(canonicalPlatformSku));
  const skcs = new Set(platformSkc ? [canonicalPlatformSkc(platformSkc)] : []);
  for (const row of result.computedReferenceRows) if (skus.has(row.canonicalPlatformSku) && row.platformSkc) skcs.add(canonicalPlatformSkc(row.platformSkc));
  if (!skus.size && !skcs.size) return {...result,dataVersion:sourceRevision()};
  return { ...result, dataVersion:sourceRevision(), computedReferenceRows: result.computedReferenceRows.filter(row => skus.has(row.canonicalPlatformSku)
    || row.platformSkc && skcs.has(canonicalPlatformSkc(row.platformSkc))
    || row.erpCatalogSources?.some(source => source.platformSkc && skcs.has(canonicalPlatformSkc(source.platformSkc)))
    || row.platformSkcEvidence?.some(source => skcs.has(canonicalPlatformSkc(source.value)))) };
}
