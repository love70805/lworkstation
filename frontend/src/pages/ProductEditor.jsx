import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, Box, ChartLine, CheckCircle2, ChevronRight, ExternalLink, Image, Layers, Pencil, Plus, Store, Trash2 } from "lucide-react";
import AppShell from "../components/AppShell";
import TableScrollArea from "../components/TableScrollArea";
import SelectionSalesTag from "../components/SelectionSalesTag";
import SelectionReadState, { useSelectionRead } from "../components/SelectionReadState";
import VariantDiscovery from '../components/VariantDiscovery';
import ProductEditorLeaveGuard from "../components/ProductEditorLeaveGuard";
import ErpCatalogEvidence from "../components/ErpCatalogEvidence";
import { OriginalAttribute } from "../components/ReferenceIdentityEvidence";
import { catalogVariantLabels } from "../domain/catalogAttributes";
import ProductTitleChoices from "../components/ProductTitleChoices";
import { useProductSkuAccounting, accountingForVariant, AccountingCosts, CurrentSkuPrice, SkuUnitProfit } from "./ProductSkuAccounting";
import ErpSupplierLinks from "../components/ErpSupplierLinks";
import { productProfitHref, readTrendOrigin } from "../lib/trendNavigation";
import { productLibraryReturnPath } from "../components/productLibraryViewState";
import { Badge, Button, Modal, Panel, useToast } from "../components/UI";
import { getActiveMemberContext, getProductEditorSnapshot, getSelectionReferenceSnapshot, getSelectionStatusDefinitions, saveCatalogManualCost, saveProductCatalogRecord, updateCaptureDraft } from "../data/database";
import { productPrestorageReadiness } from "../domain/productPrestorage";
import { normalizeProductTags, productSaveReadiness, productReadinessIssueLabel } from "../domain/productSelectionDraft";
import { ERP_CATALOG_GROUPS } from "../domain/erpCatalogRequest";
import { erpSupplierLinks } from "../domain/erpCatalogPresentation";
import { mergeErpCatalogSuppliers } from "../domain/erpProductCatalog";
import { buildSelectionReferenceRows } from "../lib/selectionReferences";
import { normalizeSelectionStatusDefinitions, resolveProductStatus, selectionStatusById } from "../domain/selectionStatuses";
import { canonicalPlatformSkc, canonicalPlatformSku } from "../domain/identifiers";
import { readContinuousCatalogQueue, continuousCatalogPath, checkContinuousCatalogIdentity } from "../domain/continuousCatalogQueue";

function createVariant() {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
    attribute: "",
    color: "",
    swatch: "#9ca3af",
    platformSku: "",
    warehouseSku: "",
    sourceSku: "",
    imageUrl: "",
    purchaseUnitPrice: "",
    salePrice: "",
    purchasePackCount: 1,
    unitsPerPack: 1,
  };
}

// Local reference for newly added rows in suppliers that cover only some
// SKUs. Symbol keys never become part of the saved or exported record.
const draftRow = Symbol('draftRow');
const editedAttribute = Symbol('editedAttribute');

// A user can type the attribute before the SKU. Project that explicit edit
// onto the current key without saving every prefix typed into the SKU field.
function withAttributeEdits(form) {
  let marks;
  for (const row of form?.variants ?? []) {
    if (!row[editedAttribute]) continue;
    const key = variantKey(row.platformSku);
    if (!key || form.fieldEdits?.variants?.[key]?.attribute) continue;
    marks ??= { ...form.fieldEdits?.variants };
    marks[key] = { ...marks[key], attribute: true };
  }
  return marks ? { ...form, fieldEdits: { ...form.fieldEdits, variants: marks } } : form;
}

function createSupplier(variants = []) {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
    supplierCode: "",
    supplierName: "",
    sourceProductId: "",
    sourceUrl: "",
    shippingAmount: 0,
    handlingFee: 0,
    variants: variants.map((variant) => ({
      [draftRow]: variant.id,
      platformSku: variant.platformSku,
      sourceSku: "",
      purchaseUnitPrice: "",
      purchasePackCount: 0,
      unitsPerPack: 1,
    })),
  };
}

function supplierVariantFor(platformSku, variant = {}) {
  return {
    platformSku,
    sourceSku: variant.sourceSku ?? "",
    purchaseUnitPrice: variant.purchaseUnitPrice ?? "",
    purchasePackCount: variant.purchasePackCount ?? 0,
    unitsPerPack: variant.unitsPerPack ?? 1,
  };
}

function syncSupplierVariantAdded(suppliers, variant) {
  if (!Array.isArray(suppliers) || suppliers.length === 0) return suppliers;
  return suppliers.map((supplier) => ({
    ...supplier,
    variants: [
      ...(Array.isArray(supplier.variants) ? supplier.variants : []),
      { ...supplierVariantFor(variant.platformSku, supplier === suppliers[0] ? variant : {}), [draftRow]:variant.id },
    ],
  }));
}

// A newly added row starts blank and an intermediate input can be a prefix
// of another SKU. Always target just one supplier row during an edit.
const variantKey = sku => String(sku ?? "").trim() ? canonicalPlatformSku(sku) : "";
function supplierRow(offers, variant, index) {
  const key = variantKey(variant.platformSku);
  const matches = item => item[draftRow] ? item[draftRow] === variant.id : variantKey(item.platformSku) === key;
  if (offers[index] && matches(offers[index])) return index;
  const identified = variant.id ? offers.findIndex(item => item[draftRow] === variant.id) : -1;
  return identified >= 0 || !key ? identified : offers.findIndex(matches);
}

function syncSupplierVariantRemoved(suppliers, removed, variantIndex) {
  if (!Array.isArray(suppliers) || suppliers.length === 0) return suppliers;
  return suppliers.map(supplier => {
    const offers = supplier.variants ?? [];
    const row = supplierRow(offers, removed, variantIndex);
    return { ...supplier, variants:offers.filter((_, index) => index !== row) };
  });
}

function syncSupplierVariantRenamed(suppliers, previous, nextSku, variantIndex) {
  if (!Array.isArray(suppliers) || suppliers.length === 0) return suppliers;
  return suppliers.map(supplier => {
    const offers = supplier.variants ?? [];
    const row = supplierRow(offers, previous, variantIndex);
    return { ...supplier, variants:offers.map((variant, index) => index === row ? { ...variant, platformSku:nextSku, [draftRow]:previous.id } : variant) };
  });
}

function primarySource(supplierName, sourceUrl) {
  return { id: "primary", supplierName, sourceUrl };
}

function editableSuppliers(draft) {
  return draft.suppliers?.length ? draft.suppliers : [{
    ...primarySource(draft.supplierName, draft.sourceUrl), supplierCode: draft.supplierCode,
    sourceProductId: draft.sourceProductId,
    shippingAmount: draft.shippingAmount, handlingFee: draft.handlingFee,
    variants: draft.variants.map(variant => ({ ...variant })),
  }];
}

const visibilityOptions = [
  ["private", "仅自己可见"],
  ["workspace", "工作区共享"],
];

function modeLabel(snapshot) {
  if (snapshot?.mode === "capture") return "待确认采集";
  if (snapshot?.mode === "product") return snapshot.product?.status === "draft" ? "预存资料" : "正式商品";
  return "新建商品";
}

export default function ProductEditorRoute() {
  const location = useLocation();
  return <ProductEditor key={location.search} />;
}

function ProductEditor() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { notify } = useToast();
  const captureId = searchParams.get("capture");
  const returnTo = productLibraryReturnPath(location.state?.productLibraryReturnTo, captureId ? "/products?view=pending" : "/products?view=official");
  const productId = searchParams.get("product");
  const referenceSkc = searchParams.get("skc") ?? "";
  const referenceSku = searchParams.get("sku") ?? "";
  const referenceName = searchParams.get("name") ?? "";
  const queueId = searchParams.get("queue");
  const existingRecord = Boolean(productId && !captureId && !queueId);
  const [editing, setEditing] = useState(() => searchParams.get('edit') === '1');
  const [discardEdit, setDiscardEdit] = useState(false);
  const viewOnly = existingRecord && !editing;
  const trendOrigin = readTrendOrigin(location.state);
  const profitLinkState = {trendOrigin, productOrigin:location.pathname + location.search};
  const catalogQueue = readContinuousCatalogQueue(queueId);
  const queuePosition = Number(searchParams.get("position"));
  const queueItem = catalogQueue?.items[queuePosition];
  const [storedProduct, setStoredProduct] = useState(null);
  const readSnapshot = useCallback(
    () => getProductEditorSnapshot({ captureId, productId, platformSkc: referenceSkc, platformSku: referenceSku, productName: referenceName,
      onStoredProduct: productId && !queueId ? setStoredProduct : undefined }),
    [captureId, productId, referenceName, referenceSkc, referenceSku, queueId],
  );
  const snapshotRead = useSelectionRead(readSnapshot);
  const readingReferences = snapshotRead.status === 'loading' && storedProduct?.product.id === productId && Boolean(productId);
  const snapshot = readingReferences ? storedProduct : snapshotRead.data;
  const statusRead = useSelectionRead(getSelectionStatusDefinitions);
  const salesStatusDefinitions = useMemo(() => statusRead.data ?? [], [statusRead.data]);
  const loadedKeyRef = useRef("");
  const skuTable = useRef(null);
  const submittedSnapshot = useRef(null);
  const provisionalFields = useRef(null);
  const [appliedSnapshot, setAppliedSnapshot] = useState(null);
  const [saveAfterRead, setSaveAfterRead] = useState(false);
  const submitAfterRead = useRef(null);
  const [form, setDraft] = useState(null);
  const draft = useMemo(() => withAttributeEdits(form), [form]);
  const { suppliers, supplierName, sourceUrl } = draft ?? {};
  const erpSuppliers = snapshot?.prefill?.suppliers;
  const supplierLinks = useMemo(() => {
    const rows = suppliers?.length ? suppliers : [primarySource(supplierName, sourceUrl)];
    return rows.map(row => erpSupplierLinks(row, erpSuppliers));
  }, [suppliers, supplierName, sourceUrl, erpSuppliers]);
  const referenceScopeSkc = draft?.platformSkc ?? snapshot?.draft?.platformSkc ?? referenceSkc;
  const referenceScopeSkus = JSON.stringify((draft?.variants ?? snapshot?.draft?.variants ?? []).map(row => row.platformSku).filter(Boolean));
  const readReferenceSnapshot = useCallback(() => {
    const platformSkus = referenceSku ? [...JSON.parse(referenceScopeSkus), referenceSku] : JSON.parse(referenceScopeSkus);
    if (!referenceScopeSkc && !platformSkus.length) return null;
    return getSelectionReferenceSnapshot({ compact: true, platformSkc: referenceScopeSkc, platformSkus });
  }, [referenceScopeSkc, referenceScopeSkus, referenceSku]);
  const referenceRead = useSelectionRead(readReferenceSnapshot);
  const referenceSnapshot = referenceRead.data;
  const [tagsText, setTagsText] = useState("");
  const [savedFingerprint, setSavedFingerprint] = useState(null);
  const [persistedProduct, setPersistedProduct] = useState(null);
  const allowNavigationRef = useRef(false);
  const currentDraftRef = useRef(null);
  const fingerprint = JSON.stringify({ draft, tagsText });
  currentDraftRef.current = { draft, tagsText, fingerprint };
  const dirty = draft != null && savedFingerprint != null && fingerprint !== savedFingerprint;
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState(false);
  const [manualCostTarget, setManualCostTarget] = useState(null);
  const [manualCostAmount, setManualCostAmount] = useState("");
  const [manualCostNote, setManualCostNote] = useState("");
  const [savingManualCost, setSavingManualCost] = useState(false);
  const [saveFieldErrors, setSaveFieldErrors] = useState({});
  const [queueError, setQueueError] = useState("");
  const [advancing, setAdvancing] = useState(false);
  const queueOwnedProductRef = useRef(queueItem?.productId ?? null);
  const queueAdvanceRef = useRef(false);
  const queueScopeError = queueId && (!queueItem ? "连续建档队列已失效，请返回参考列表重新开始。" : snapshot?.context?.workspaceId && snapshot.context.workspaceId !== catalogQueue.workspaceId ? "工作区已改变，请返回参考列表重新开始。" : "");

  const advanceCatalog = async ({ saved = false, submittedFingerprint } = {}) => {
    if (!catalogQueue || queueAdvanceRef.current) return;
    queueAdvanceRef.current = true;
    setAdvancing(true);
    try {
      const context = await getActiveMemberContext();
      if (context.workspaceId !== catalogQueue.workspaceId) throw new Error("工作区已改变，请返回参考列表重新开始。");
      let next = queuePosition + 1;
      for (; next < catalogQueue.items.length; next += 1) {
        const candidate = catalogQueue.items[next];
        const fresh = await getProductEditorSnapshot(candidate);
        if (fresh?.context?.workspaceId && fresh.context.workspaceId !== catalogQueue.workspaceId) throw new Error("工作区已改变，请返回参考列表重新开始。");
        if (!fresh?.product || fresh.product.status === "draft" && fresh.product.id === candidate.productId || checkContinuousCatalogIdentity(candidate, fresh)) break;
      }
      const target = next < catalogQueue.items.length ? continuousCatalogPath(catalogQueue, next) : returnTo;
      if (saved && currentDraftRef.current.fingerprint !== submittedFingerprint) {
        notify("已提交的内容已保存；新修改仍保留在当前商品。", "info");
        return;
      }
      // A skip uses the normal router blocker. Only a verified save may bypass it.
      if (saved) allowNavigationRef.current = true;
      navigate(target, { replace: true, state: { productLibraryReturnTo: returnTo } });
      window.setTimeout(() => { allowNavigationRef.current = false; }, 0);
    } catch (error) {
      setQueueError(error.message); notify(error.message, "error");
    } finally {
      queueAdvanceRef.current = false; setAdvancing(false);
    }
  };

  useEffect(() => {
    if (!queueItem || !snapshot || queueScopeError || saving) return;
    const issue = checkContinuousCatalogIdentity(queueItem, snapshot);
    if (issue) { setQueueError(issue); return; }
    if (snapshot.product && snapshot.product.id !== queueOwnedProductRef.current) {
      if (!dirty) void advanceCatalog();
      else setQueueError("此商品已由其他操作建档，请跳过或返回列表查看；当前输入仍保留。");
      return;
    }
    setQueueError("");
  }, [snapshot, queueScopeError, saving]);

  useEffect(() => {
    if (queueItem && draft) document.getElementById("product-name")?.focus({ preventScroll: true });
  }, [Boolean(draft)]);

  useEffect(() => {
    if (!snapshot) return;
    // A write invalidates live queries. Do not merge its own reread into the
    // submitted fingerprint before deciding whether the user's edits changed.
    if (queueScopeError || saving || submittedSnapshot.current === snapshot) return;
    const key = queueItem ? `${queueId}:${queuePosition}` : `${snapshot.mode}:${snapshot.capture?.id ?? snapshot.product?.id ?? `${referenceSkc}:${referenceSku}:${referenceName}`}`;
    const sameRecord = loadedKeyRef.current === key;
    setAppliedSnapshot(snapshot);
    if (readingReferences && !provisionalFields.current) provisionalFields.current = { basic: new Set(), variants: new Map() };
    if (!readingReferences && provisionalFields.current) {
      const edited = provisionalFields.current;
      provisionalFields.current = null;
      if (sameRecord && (edited.basic.size || edited.variants.size)) {
        // Rebase the user's edits onto the complete draft, including newly
        // discovered SKU relationships, supplier evidence and identity conflicts.
        const incoming = snapshot.draft;
        setDraft(current => {
          const next = { ...incoming, fieldEdits: { ...incoming.fieldEdits } };
          for (const field of edited.basic) {
            if (field !== "tags") next[field] = current[field];
            next.fieldEdits[field] = true;
          }
          if (edited.variants.size) {
            next.fieldEdits.variants = { ...incoming.fieldEdits?.variants };
            const applyVariantEdits = variant => {
              if (!variant.platformSku?.trim()) return variant;
              const sku = canonicalPlatformSku(variant.platformSku);
              const changes = edited.variants.get(sku);
              if (!changes) return variant;
              const marks = Object.fromEntries(Object.keys(changes).map(field => [field, true]));
              next.fieldEdits.variants[sku] = { ...next.fieldEdits.variants[sku], ...marks };
              return { ...variant, ...changes };
            };
            next.variants = incoming.variants.map(applyVariantEdits);
            next.excludedVariants = incoming.excludedVariants?.map(applyVariantEdits);
          }
          return next;
        });
        return;
      }
    }
    if (sameRecord && currentDraftRef.current?.fingerprint !== savedFingerprint) {
      setDraft(current => {
        const incoming = snapshot.draft;
        const next = { ...current, automaticSalesTag: incoming.automaticSalesTag };
        if (current.catalogOrigin === 'ledger_import' && current.productStatus === 'pending_review'
          && !current.fieldEdits?.productStatus && !current.statusEdited && incoming.productStatus === 'on_sale') next.productStatus = 'on_sale';
        for (const field of ["name", "imageUrl", "store", "supplierName", "sourceUrl"]) {
          if (!current.fieldEdits?.[field] && !current[field] && incoming[field]) next[field] = incoming[field];
        }
        next.variants = (current.variants ?? []).map(variant => {
          if (!variant.platformSku?.trim()) return variant;
          const key = canonicalPlatformSku(variant.platformSku);
          const source = [...(incoming.variants ?? []), ...(incoming.excludedVariants ?? [])].find(item => item.platformSku?.trim() && canonicalPlatformSku(item.platformSku) === key);
          if (!source) return variant;
          const merged = { ...variant };
          for (const field of ["attribute", "warehouseSku", "imageUrl", "referenceUnitCost", "referenceKind", "referenceCostId", "referencePeriod"]) {
            if (!current.fieldEdits?.variants?.[key]?.[field] && (merged[field] == null || merged[field] === "") && source[field] != null && source[field] !== "") merged[field] = source[field];
          }
          if (!current.fieldEdits?.variants?.[key]?.salePrice && (variant.salePriceSource?.kind === "ledger" || variant.salePrice == null || variant.salePrice === "")) {
            merged.salePrice = source.salePrice;
            merged.salePriceSource = source.salePriceSource;
          }
          return merged;
        });
        // Apply the final choices to both collections. A late automatic marker
        // cannot leave one SKU active and excluded; explicit user restoration wins.
        next.variantChoices = { ...incoming.variantChoices, ...current.variantChoices };
        const excludedSkus = new Set([...(current.excludedIdentitySkus ?? []).map(canonicalPlatformSku), ...Object.entries(next.variantChoices).filter(([, choice]) => choice.state === "excluded").map(([key]) => key)]);
        const newlyExcluded = next.variants.filter(item => item.platformSku?.trim() && excludedSkus.has(canonicalPlatformSku(item.platformSku)));
        next.variants = next.variants.filter(item => !item.platformSku?.trim() || !excludedSkus.has(canonicalPlatformSku(item.platformSku)));
        const existingSkus = new Set(next.variants.map(item => variantKey(item.platformSku)).filter(Boolean));
        for (const item of [...(incoming.variants ?? []), ...(incoming.excludedVariants ?? []).filter(item => next.variantChoices[canonicalPlatformSku(item.platformSku)]?.state === "included")]) {
          if (!item.platformSku?.trim()) continue;
          const key = canonicalPlatformSku(item.platformSku);
          if (!existingSkus.has(key) && !excludedSkus.has(key)) { next.variants.push(item); existingSkus.add(key); }
        }
        next.excludedVariants = [...new Map([...(incoming.excludedVariants ?? []), ...(current.excludedVariants ?? []), ...newlyExcluded].map(item => [canonicalPlatformSku(item.platformSku), item])).values()].filter(item => excludedSkus.has(canonicalPlatformSku(item.platformSku)));
        const supplierIds = new Set((current.suppliers ?? []).map(item => item.supplierId || item.id));
        next.suppliers = mergeErpCatalogSuppliers([...(current.suppliers ?? []), ...(incoming.suppliers ?? []).filter(item => !supplierIds.has(item.supplierId || item.id))], snapshot.prefill?.suppliers ?? [], current.fieldEdits);
        return JSON.stringify(next) === JSON.stringify(current) ? current : next;
      });
      return;
    }
    loadedKeyRef.current = key;
    const nextDraft = {
      ...snapshot.draft,
      variants: Array.isArray(snapshot.draft.variants) ? snapshot.draft.variants : [],
      suppliers: Array.isArray(snapshot.draft.suppliers) ? snapshot.draft.suppliers : [],
      tags: Array.isArray(snapshot.draft.tags) ? snapshot.draft.tags : [],
      productStatus: snapshot.draft.legacyStatusConflict ? undefined : snapshot.draft.productStatus ?? (resolveProductStatus(snapshot.draft).legacyConflict ? undefined : resolveProductStatus(snapshot.draft).statusId),
    };
    const nextTags = nextDraft.tags.join(", ");
    if (sameRecord && JSON.stringify({ draft: nextDraft, tagsText: nextTags }) === currentDraftRef.current?.fingerprint) return;
    setDraft(nextDraft);
    setTagsText(nextTags);
    setSavedFingerprint(JSON.stringify({ draft: nextDraft, tagsText: nextTags }));
    setPersistedProduct(snapshot.product ?? null);
    setSaved(false);
  }, [snapshot, saving]);

  const historicalRows = useMemo(() => referenceSnapshot ? buildSelectionReferenceRows(referenceSnapshot) : [], [referenceSnapshot]);
  const accounting = useProductSkuAccounting(referenceSnapshot?.workspaceId ?? snapshot?.context?.workspaceId, historicalRows, searchParams);
  const userStatus = useMemo(() => resolveProductStatus(draft ?? {}, salesStatusDefinitions), [draft, salesStatusDefinitions]);
  const selectedStatusDefinition = useMemo(() => selectionStatusById(salesStatusDefinitions, userStatus.statusId), [userStatus.statusId, salesStatusDefinitions]);
  const statusOptions = useMemo(() => {
    const definitions = normalizeSelectionStatusDefinitions(salesStatusDefinitions);
    if (!definitions.some(status => status.id === userStatus.statusId)) definitions.push(selectedStatusDefinition);
    return definitions.filter(status => !status.archivedAt || status.id === userStatus.statusId);
  }, [salesStatusDefinitions, userStatus.statusId, selectedStatusDefinition]);
  const saveReadiness = useMemo(() => productSaveReadiness({ draft: { ...(draft ?? {}), ...(snapshot?.prefill?.source === "erp" ? { catalogOrigin: "accounting" } : {}) }, statusDefinition: selectedStatusDefinition, historicalRows }), [draft, selectedStatusDefinition, historicalRows]);
  const validation = saveReadiness.validation;
  const unresolvedConflicts = (snapshot?.prefill?.identityConflicts ?? []).filter(conflict => !(draft?.excludedIdentitySkus ?? []).some(sku => canonicalPlatformSku(sku) === canonicalPlatformSku(conflict.platformSku)));
  const statusChoiceRequired = Boolean(draft?.legacyStatusConflict || userStatus.legacyConflict) && !draft?.statusEdited;
  const isPrestorageFlow = snapshot?.mode !== "capture" && (persistedProduct ?? snapshot?.product)?.status !== "active"
    && Boolean(snapshot?.product?.status === "draft" || referenceSkc || referenceSku || returnTo === "/products?view=reference");
  const prestorageReadiness = useMemo(() => productPrestorageReadiness({ draft: draft ?? {}, prefill: snapshot?.prefill, historicalRows }), [draft, snapshot?.prefill, historicalRows]);
  const draftReferences = prestorageReadiness.references;
  const identityBySku = useMemo(() => new Map(historicalRows.map(row => [row.canonicalPlatformSku, row])), [historicalRows]);
  const attributeConflictsBySku = useMemo(() => {
    const conflicts = new Map();
    for (const item of snapshot?.prefill?.conflicts ?? []) {
      if (item.field !== "attribute") continue;
      const sku = variantKey(item.platformSku);
      if (!conflicts.has(sku)) conflicts.set(sku, []);
      conflicts.get(sku).push(item);
    }
    return conflicts;
  }, [snapshot?.prefill?.conflicts]);
  const skuLabels = useMemo(() => catalogVariantLabels((draft?.variants ?? []).map(variant => {
    const key = variantKey(variant.platformSku);
    const source = identityBySku.get(key);
    return {
      attribute: variant.attribute, canonicalPlatformSku: key,
      attributeConflict: attributeConflictsBySku.has(key) || source?.attributeConflict,
      platformSkcConflict: source?.platformSkcConflict,
      manualAttribute: !key || (!source && !snapshot?.prefill?.source && !snapshot?.product),
    };
  }), draft?.fieldEdits?.variants), [draft?.variants, draft?.fieldEdits?.variants, identityBySku, attributeConflictsBySku, snapshot?.prefill?.source, snapshot?.product]);
  const coreReadReady = snapshotRead.status === "ready" && statusRead.status === "ready";
  const canSavePrestorage = coreReadReady && !saveReadiness.validation.blockingIssues.some(issue => issue !== "product_name_required") && !statusChoiceRequired && !unresolvedConflicts.length;
  const canSave = coreReadReady && saveReadiness.valid && !statusChoiceRequired && !unresolvedConflicts.length && (!isPrestorageFlow || prestorageReadiness.ready);

  useEffect(() => {
    if (!saveAfterRead) return;
    if (snapshotRead.status === 'error' || statusRead.status === 'error' || (coreReadReady && !snapshot)) {
      setSaveAfterRead(false);
    } else if (coreReadReady && appliedSnapshot === snapshot) {
      setSaveAfterRead(false);
      submitAfterRead.current?.();
    }
  }, [saveAfterRead, coreReadReady, snapshot, appliedSnapshot, snapshotRead.status, statusRead.status]);

  if (!coreReadReady && !(readingReferences && statusRead.status === 'ready')) {
    const read = snapshotRead.status !== 'ready' ? snapshotRead : statusRead;
    return <AppShell pageClass="editor-page">
      <ProductEditorLeaveGuard dirty={dirty} saving={saving || advancing} canSave={false} allowNavigationRef={allowNavigationRef} onSave={async () => false} />
      <SelectionReadState read={read} label="商品资料" />
      {dirty ? <p role="status">已输入的内容仍保留，重新读取后可以继续编辑。</p> : null}
      <Button variant="ghost" onClick={() => navigate(returnTo)}>返回列表</Button></AppShell>;
  }

  if (snapshot === null) {
    return <AppShell pageClass="editor-page"><Panel className="route-loader">找不到对应的商品或采集记录。<Button onClick={() => navigate(returnTo)}>返回列表</Button></Panel></AppShell>;
  }

  if (draft === null) {
    return <AppShell pageClass="editor-page"><Panel className="route-loader">{queueScopeError || "正在准备商品编辑器..."}{queueScopeError ? <Button onClick={() => navigate(returnTo)}>返回列表</Button> : null}</Panel></AppShell>;
  }
  const currentProductId = persistedProduct?.id ?? snapshot?.product?.id;

  const updateDraft = (field, value) => {
    setSaved(false);
    setSaveAfterRead(false);
    provisionalFields.current?.basic.add(field);
    setDraft((current) => {
      const next = { ...current, [field]: value, fieldEdits: { ...current.fieldEdits, [field]: true } };
      if (field === "productStatus") next.statusEdited = true;
      const primarySupplierFields = new Set(["supplierCode", "supplierName", "sourceProductId", "sourceUrl", "shippingAmount", "handlingFee"]);
      if (primarySupplierFields.has(field) && current.suppliers?.length) {
        next.suppliers = current.suppliers.map((supplier, index) => index === 0 ? { ...supplier, [field]: value } : supplier);
        const supplierId = current.suppliers[0].id ?? "primary";
        next.fieldEdits.suppliers = { ...current.fieldEdits?.suppliers, [supplierId]: { ...current.fieldEdits?.suppliers?.[supplierId], [field]: true } };
      }
      return next;
    });
  };

  const updateVariant = (index, field, value) => {
    setSaved(false); setSaveFieldErrors({});
    setSaveAfterRead(false);
    if (provisionalFields.current && draft.variants[index]?.platformSku?.trim()) {
      const sku = canonicalPlatformSku(draft.variants[index].platformSku);
      const edits = provisionalFields.current.variants;
      edits.set(sku, { ...edits.get(sku), [field]: value });
    }
    setDraft((current) => {
      const previousVariant = current.variants[index];
      const variants = current.variants.map((variant, rowIndex) => rowIndex === index ? { ...variant, [field]: value } : variant);
      if (field === "attribute") variants[index][editedAttribute] = true;
      const skuKey = variantKey(variants[index].platformSku);
      const next = { ...current, variants };
      if (skuKey && field !== "platformSku") {
        next.fieldEdits = { ...current.fieldEdits, variants: { ...current.fieldEdits?.variants, [skuKey]: { ...current.fieldEdits?.variants?.[skuKey], [field]: true } } };
      }
      if (["purchaseUnitPrice", "purchasePackCount", "unitsPerPack"].includes(field)) {
        next.quoteEditIntent = { supplierIds: [...new Set([...(current.quoteEditIntent?.supplierIds ?? []), current.suppliers?.[0]?.id ?? "primary"])] };
      }
      if (field === "platformSku") {
        next.suppliers = syncSupplierVariantRenamed(current.suppliers, previousVariant, value, index);
      } else if (current.suppliers?.length && current.suppliers[0]?.variants?.length) {
        const row = supplierRow(current.suppliers[0].variants, previousVariant, index);
        next.suppliers = current.suppliers.map((supplier, supplierIndex) => supplierIndex === 0
          ? { ...supplier, variants: supplier.variants.map((variant,i) => i === row ? { ...variant, [field]: value } : variant) }
          : supplier);
      }
      return next;
    });
  };

  const openManualCostDialog = (variant, referenceCost) => {
    if (!currentProductId || !variant.platformSku) return;
    setManualCostTarget({ platformSku: variant.platformSku, attribute: variant.attribute || "未填写属性" });
    setManualCostAmount(referenceCost == null ? "" : String(referenceCost));
    setManualCostNote("");
  };

  const confirmManualCost = async () => {
    if (!manualCostTarget || !currentProductId) return;
    setSavingManualCost(true);
    try {
      await saveCatalogManualCost({
        productId: currentProductId,
        platformSku: manualCostTarget.platformSku,
        amount: manualCostAmount,
        note: manualCostNote,
      });
      setManualCostTarget(null);
      notify("人工确认成本已保存到商品档案。ERP 成本存在时仍会优先显示 ERP 成本。", "success");
    } catch (error) {
      notify(`保存人工确认成本失败：${error.message}`, "error");
    } finally {
      setSavingManualCost(false);
    }
  };

  const updateSupplier = (supplierIndex, field, value) => {
    setSaved(false);
    setDraft((current) => ({
      ...current,
      suppliers: editableSuppliers(current).map((supplier, index) => index === supplierIndex ? { ...supplier, [field]: value } : supplier),
      fieldEdits: { ...current.fieldEdits, suppliers: { ...current.fieldEdits?.suppliers, [editableSuppliers(current)[supplierIndex].id ?? `supplier-${supplierIndex}`]: { ...current.fieldEdits?.suppliers?.[editableSuppliers(current)[supplierIndex].id ?? `supplier-${supplierIndex}`], [field]: true } } },
    }));
  };

  const updateSupplierVariant = (supplierIndex, variantIndex, field, value) => {
    setSaved(false);
    setDraft((current) => ({
      ...current,
      quoteEditIntent: { supplierIds: [...new Set([...(current.quoteEditIntent?.supplierIds ?? []), editableSuppliers(current)[supplierIndex].id ?? (supplierIndex === 0 ? "primary" : `supplier-${supplierIndex}`)])] },
      suppliers: editableSuppliers(current).map((supplier, index) => {
        if (index !== supplierIndex) return supplier;
        const variant = current.variants[variantIndex];
        const existing = supplier.variants[supplierRow(supplier.variants, variant, variantIndex)];
        return { ...supplier, variants: existing
          ? supplier.variants.map(variant => variant === existing ? { ...variant, [field]: value } : variant)
          : [...supplier.variants, { ...supplierVariantFor(variant.platformSku), [field]:value, [draftRow]:variant.id }] };
      }),
    }));
  };

  const addSupplier = () => {
    setSaved(false);
    setDraft((current) => {
      const suppliers = current.suppliers?.length ? current.suppliers : [{
        id: "primary",
        supplierCode: current.supplierCode,
        supplierName: current.supplierName,
        sourceProductId: current.sourceProductId,
        sourceUrl: current.sourceUrl,
        shippingAmount: current.shippingAmount,
        handlingFee: current.handlingFee,
        variants: current.variants.map((variant) => ({ ...variant })),
      }];
      return { ...current, suppliers: [...suppliers, createSupplier(current.variants)] };
    });
  };

  const removeSupplier = (supplierIndex) => {
    setSaved(false);
    setDraft((current) => ({ ...current, suppliers: current.suppliers.filter((_, index) => index !== supplierIndex) }));
  };

  const removeVariant = (index) => {
    setSaved(false);
    setDraft((current) => {
      const removed = current.variants[index];
      const key = variantKey(removed.platformSku);
      const variants = current.variants.filter((_, rowIndex) => rowIndex !== index);
      return {
        ...current,
        variants,
        suppliers: syncSupplierVariantRemoved(current.suppliers, removed, index),
        ...(key && !variants.some(item => variantKey(item.platformSku) === key) ? {
          variantChoices: { ...current.variantChoices, [canonicalPlatformSku(removed.platformSku)]: { state: "excluded", reason: "手动排除", source: "manual" } },
          excludedVariants: [...(current.excludedVariants ?? []).filter(item => canonicalPlatformSku(item.platformSku) !== canonicalPlatformSku(removed.platformSku)), removed],
        } : {}),
      };
    });
  };

  const restoreVariant = (variant) => {
    setSaved(false);
    setDraft(current => ({ ...current,
      variantChoices: { ...current.variantChoices, [canonicalPlatformSku(variant.platformSku)]: { state: "included", source: "manual" } },
      excludedVariants: (current.excludedVariants ?? []).filter(item => canonicalPlatformSku(item.platformSku) !== canonicalPlatformSku(variant.platformSku)),
      variants: current.variants.some(item => variantKey(item.platformSku) === canonicalPlatformSku(variant.platformSku)) ? current.variants : [...current.variants, variant],
      suppliers: syncSupplierVariantAdded(current.suppliers, variant),
    }));
  };

  const navigateSaved = (target, options) => {
    allowNavigationRef.current = true;
    navigate(target, options);
    window.setTimeout(() => { allowNavigationRef.current = false; }, 0);
  };
  const isFormalProduct = persistedProduct?.status === "active" || snapshot.product?.status === "active";
  const locateSaveError = error => {
    const variantIndex = draft.variants.findIndex(variant => variant.platformSku && (error.message.includes(variant.platformSku) || error.message.toUpperCase().includes(canonicalPlatformSku(variant.platformSku))));
    if (variantIndex < 0 || !/SKU|SKC|身份|重复/i.test(error.message)) {
      window.setTimeout(() => document.getElementById(/SKC|身份|来源/.test(error.message) ? "product-platform-skc" : "product-name")?.focus(), 0);
      return;
    }
    const sku = canonicalPlatformSku(draft.variants[variantIndex].platformSku);
    setSaveFieldErrors({ [sku]: error.message });
    window.setTimeout(() => document.getElementById(`variant-${variantIndex}-sku`)?.focus(), 0);
  };
  const verifyQueueBeforeSave = async () => {
    if (!queueId) return;
    if (queueScopeError) throw new Error(queueScopeError);
    const context = await getActiveMemberContext();
    if (context.workspaceId !== catalogQueue.workspaceId) throw new Error("工作区已改变，请返回参考列表重新开始。");
    const latest = await getProductEditorSnapshot(queueItem);
    const issue = checkContinuousCatalogIdentity(queueItem, latest);
    if (issue) throw new Error(issue);
    if (latest.product && latest.product.id !== queueOwnedProductRef.current) throw new Error("此商品已由其他操作建档，请跳过或返回列表查看；当前输入仍保留。");
  };
  const saveDraft = async ({ stay = false, next = false } = {}) => {
    if (saving || !coreReadReady) return false;
    if (isPrestorageFlow ? !canSavePrestorage : !canSave && (snapshot.prefill?.source === "erp" || isFormalProduct)) {
      notify("请先处理商品名称、身份或状态选择。", "error"); return false;
    }
    const submitted = currentDraftRef.current;
    const submittedDraft = { ...submitted.draft, tags: normalizeProductTags(submitted.tagsText), ...(isPrestorageFlow ? { prestorage: true } : {}) };
    setSaving(true);
    try {
      await verifyQueueBeforeSave();
      if (snapshot.mode === "capture" && !persistedProduct) {
        await updateCaptureDraft({ captureId: snapshot.capture.id, draft: submittedDraft });
        notify("采集草稿已保存，待确认队列已同步更新。", "success");
      } else {
        const status = isFormalProduct ? "active" : "draft";
        const result = await saveProductCatalogRecord({ productId: persistedProduct?.id ?? snapshot.product?.id, draft: submittedDraft, status, expectedWorkspaceId: catalogQueue?.workspaceId ?? snapshot.context?.workspaceId });
        if (queueItem) queueOwnedProductRef.current = result.product.id;
        setPersistedProduct(result.product);
        notify(result.product.status === "active" ? (isPrestorageFlow ? "资料齐全，已自动进入商品库。" : "商品修改已保存。") : isPrestorageFlow ? "预存资料已保存，补齐缺项后会自动进入商品库。" : "商品草稿已保存到本机。", "success");
        if (result.promotionError) notify(`资料已预存，自动流转失败：${result.promotionError}。可在预存区重试。`, "error");
        if (snapshot.mode === "new" && !stay && !next && currentDraftRef.current.fingerprint === submitted.fingerprint) {
          navigateSaved(`/products/edit?product=${encodeURIComponent(result.product.id)}`, { replace: true, state: { productLibraryReturnTo: returnTo } });
        }
      }
      submittedSnapshot.current = snapshot;
      setSavedFingerprint(submitted.fingerprint);
      setSaved(true);
      if (currentDraftRef.current.fingerprint === submitted.fingerprint && existingRecord) setEditing(false);
      if (next) await advanceCatalog({ saved: true, submittedFingerprint: submitted.fingerprint });
      return currentDraftRef.current.fingerprint === submitted.fingerprint;
    } catch (error) {
      locateSaveError(error);
      notify(`保存失败：${error.message}`, "error");
      return false;
    } finally {
      setSaving(false);
    }
  };

  submitAfterRead.current = saveDraft;

  const confirmEntry = async ({ next = false, stay = false } = {}) => {
    if (saving || advancing) return false;
    if (!canSave) return false;
    const submitted = currentDraftRef.current;
    setSaving(true);
    try {
      await verifyQueueBeforeSave();
      const result = await saveProductCatalogRecord({
        productId: persistedProduct?.id ?? snapshot.product?.id,
        captureId: persistedProduct ? undefined : snapshot.capture?.id,
        draft: { ...submitted.draft, tags: normalizeProductTags(submitted.tagsText) },
        status: "active",
        expectedWorkspaceId: catalogQueue?.workspaceId ?? snapshot.context?.workspaceId,
      });
      if (queueItem) queueOwnedProductRef.current = result.product.id;
      setConfirmDialog(false);
      setPersistedProduct(result.product);
      setSavedFingerprint(submitted.fingerprint);
      setSaved(true);
      notify(`${result.product.name} 已写入正式商品库；1688 成本仅作为选品参考。`, "success");
      if (currentDraftRef.current.fingerprint === submitted.fingerprint) {
        if (next) await advanceCatalog({ saved: true, submittedFingerprint: submitted.fingerprint });
        else if (!stay) navigateSaved(returnTo);
      }
      else notify("已提交的内容已保存；保存期间的新修改仍保留在编辑器中。", "info");
      return currentDraftRef.current.fingerprint === submitted.fingerprint;
    } catch (error) {
      locateSaveError(error);
      notify(`保存商品失败：${error.message}`, "error");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const cancelEditing = () => {
    if (savedFingerprint && dirty) {
      const savedForm = JSON.parse(savedFingerprint);
      setDraft(savedForm.draft);
      setTagsText(savedForm.tagsText);
      provisionalFields.current?.basic.clear();
      provisionalFields.current?.variants.clear();
    }
    setSaveAfterRead(false);
    setSaveFieldErrors({});
    setDiscardEdit(false);
    setEditing(false);
  };
  const breadcrumbTarget = returnTo;
  const referenceCostCount = draftReferences.filter(reference => reference.unitCost != null).length;
  const isAccountingDraft = snapshot.mode === "new" && (snapshot.prefill?.source === "erp" || Boolean(referenceSkc || referenceSku));
  const issueText = issue => saveReadiness.issues.includes(issue) ? productReadinessIssueLabel(issue) : null;
  const showFieldIssue = (id, issue) => issueText(issue) ? <small id={id} className="field-error" role="status">{issueText(issue)}</small> : null;
  const excludeConflict = conflict => {
    setDraft(current => ({ ...current, excludedIdentitySkus: [...new Set([...(current.excludedIdentitySkus ?? []), conflict.platformSku])], variants: current.variants.filter(variant => canonicalPlatformSku(variant.platformSku) !== canonicalPlatformSku(conflict.platformSku)) }));
  };
  const supplierRows = editableSuppliers(draft);
  const prefill = snapshot.prefill;
  const pendingNewVariants = (snapshot.draft.variants ?? []).filter(candidate => candidate.platformSku?.trim() && !draft.variants.some(variant => variant.platformSku?.trim() && canonicalPlatformSku(variant.platformSku) === canonicalPlatformSku(candidate.platformSku)) && !(draft.excludedIdentitySkus ?? []).some(sku => canonicalPlatformSku(sku) === canonicalPlatformSku(candidate.platformSku)) && draft.variantChoices?.[canonicalPlatformSku(candidate.platformSku)]?.state !== "excluded");
  const addNewCatalogData = () => {
    setDraft(current => {
      const identity = supplier => supplier.supplierId || supplier.id;
      const suppliers = current.suppliers.map(supplier => {
        const incoming = (snapshot.draft.suppliers ?? []).find(item => identity(item) === identity(supplier));
        if (!incoming) return supplier;
        return { ...supplier, variants: [...(supplier.variants ?? []), ...(incoming.variants ?? []).filter(candidate => candidate.platformSku?.trim() && !(supplier.variants ?? []).some(item => variantKey(item.platformSku) === canonicalPlatformSku(candidate.platformSku)))] };
      });
      for (const incoming of snapshot.draft.suppliers ?? []) if (!suppliers.some(item => identity(item) === identity(incoming))) suppliers.push(incoming);
      return { ...current, variants: [...current.variants, ...pendingNewVariants], suppliers };
    });
  };
  const catalogCoverage = prefill?.catalogCoverage ?? draft.catalogCoverage ?? {};
  const missingCatalogGroups = ERP_CATALOG_GROUPS.filter(group => (catalogCoverage[group]?.state ?? catalogCoverage[group]) !== "complete");



  return (
    <AppShell searchPlaceholder="搜索商品、SKU 或供应商..." pageClass="editor-page">
      <ProductEditorLeaveGuard dirty={dirty} saving={saving || advancing} canSave={coreReadReady} allowNavigationRef={allowNavigationRef} onSave={() => queueItem && !isPrestorageFlow ? confirmEntry({ stay: true }) : saveDraft({ stay: true })} />
      <div className="editor-breadcrumb"><button onClick={() => navigate(breadcrumbTarget)}>商品管理</button><ChevronRight size={15} /><span>{viewOnly ? "商品详情" : modeLabel(snapshot)}</span></div>
      {queueId ? <div className="continuous-catalog-progress" role="status"><span>{queueItem ? `第 ${queuePosition + 1} 个 / 共 ${catalogQueue.items.length} 个` : "连续建档"}</span><span>{queueScopeError || queueError || "沿预存列表顺序补齐"}</span>{queueItem ? <Button variant="ghost" disabled={saving || advancing || Boolean(queueScopeError)} onClick={() => advanceCatalog()}>跳过</Button> : null}</div> : null}
      <div className="editor-titlebar">
        <div className="editor-heading"><h1>{draft.name || (snapshot.product || isPrestorageFlow || isAccountingDraft ? "补充商品资料" : "新建商品档案")}</h1>{dirty ? <Badge tone="warning">未保存修改</Badge> : saved ? <Badge tone="success">已保存</Badge> : null}</div>
        <div className="page-actions">
          {currentProductId && !queueId && <VariantDiscovery key={currentProductId}
            workspaceId={snapshot.context?.workspaceId ?? snapshot.product?.workspaceId}
            groups={[{productId:currentProductId,platformSkc:draft.platformSkc}]} disabled={dirty || saving || advancing || readingReferences || !draft.platformSkc}/>}
          {draft.variants.length > 0 && <Button variant="ghost" aria-controls="catalog-sku-table" onClick={() => {
            skuTable.current?.focus({ preventScroll:true });
            skuTable.current?.scrollIntoView({ block:'start' });
          }}>规格与成本 · {draft.variants.length} 个 SKU</Button>}
          {!trendOrigin && !queueId && currentProductId && !dirty && draft.platformSkc?.trim() && <Button icon={ChartLine}
            disabled={saving || advancing} onClick={() => navigate('/trends', { state: { fromProduct: {
              workspaceId: snapshot.context?.workspaceId ?? snapshot.product?.workspaceId, id:currentProductId, skc:draft.platformSkc.trim(),
            } } })}>商品走势</Button>}
          {!trendOrigin && <Button variant="ghost" disabled={saving || advancing} onClick={() => navigate(returnTo)}>返回列表</Button>}
          {viewOnly ? <Button variant="primary" icon={Pencil} onClick={() => setEditing(true)}>编辑资料</Button> : <>
            {existingRecord && <Button disabled={saving || advancing} onClick={() => dirty ? setDiscardEdit(true) : cancelEditing()}>取消编辑</Button>}
            {readingReferences ? <Button variant="primary" icon={CheckCircle2} disabled={!dirty || saveAfterRead} onClick={() => setSaveAfterRead(true)}>{saveAfterRead ? "等待核对后保存" : isPrestorageFlow ? "保存预存资料" : "保存修改"}</Button> : isPrestorageFlow ? <><Button variant="primary" icon={CheckCircle2} loading={saving} disabled={saving || advancing || !canSavePrestorage || Boolean(queueScopeError || queueError)} onClick={() => saveDraft({ stay: Boolean(queueItem) })}>保存预存资料</Button>{queueItem ? <Button loading={saving || advancing} disabled={saving || advancing || !canSavePrestorage || Boolean(queueScopeError || queueError)} onClick={() => saveDraft({ next: true })}>保存并下一个</Button> : null}</> : queueId ? <><Button loading={saving} disabled={saving || advancing || !canSave || Boolean(queueScopeError || queueError)} onClick={() => confirmEntry()}>保存商品</Button><Button variant="primary" icon={CheckCircle2} loading={saving || advancing} disabled={saving || advancing || !canSave || Boolean(queueScopeError || queueError)} onClick={() => confirmEntry({ next: true })}>保存并下一个</Button></> : isFormalProduct ? <Button variant="primary" icon={CheckCircle2} loading={saving} disabled={saving || !canSave} onClick={saveDraft}>保存修改</Button> : isAccountingDraft ? <Button variant="primary" icon={CheckCircle2} loading={saving} disabled={saving || !canSave} onClick={confirmEntry}>保存商品</Button> : <><Button loading={saving} disabled={saving || !draft.name.trim()} onClick={saveDraft}>保存草稿</Button><Button variant="primary" icon={CheckCircle2} disabled={!canSave || saving} onClick={() => setConfirmDialog(true)}>确认进入工作台</Button></>}</>}
        </div>
      </div>

      {readingReferences && viewOnly && <p className="editor-inline-note" role="status">正在读取销售与采购资料…</p>}
      {readingReferences && !viewOnly ? <p className="editor-inline-note" role="status">可先修改基本信息和规格名称。点击保存后，系统会在销售和采购资料核对完成时写入。</p> : null}
      {[["商品资料", snapshotRead], ["状态配置", statusRead], ["参考数据", referenceRead]].filter(([, read]) => read.status === "error").map(([label, read]) => <Panel key={label} role="alert"><p>{label}读取失败：{read.error} 已输入的内容仍保留。</p><Button onClick={read.retry}>重试{label}</Button></Panel>)}
      {isPrestorageFlow && !viewOnly && !readingReferences ? <Panel className="prestorage-editor-status" role="status">
        <strong>{prestorageReadiness.ready ? <><CheckCircle2 size={17} />资料已齐全，保存后自动进入商品库</> : <><AlertCircle size={17} />资料仍在预存区，可分次补齐并保存</>}</strong>
        {prestorageReadiness.ready ? null : <>
          {!draft.variants.some(item => item.platformSku) && draft.excludedVariants?.length
            ? <p>全部规格已排除。请在下方「已排除规格」核对来源，按需恢复。</p>
            : <p>待补齐：{prestorageReadiness.labels.join("、")}</p>}
          <details>
            <summary>查看各 SKU 缺项</summary>
            <ul>{prestorageReadiness.missing.map(item => <li key={item.key}>
              {item.platformSku ? <span className="mono">{item.platformSku}</span> : null}{item.label}
              {item.platformSku && (item.key.startsWith("attribute_") || item.key.endsWith("_attribute")) ?
                <button className="inline-link" type="button" onClick={() => {
                  const index = draft.variants.findIndex(variant => variantKey(variant.platformSku) === variantKey(item.platformSku));
                  document.getElementById(`variant-${index}-attribute`)?.focus();
                }}>处理属性</button> : null}
            </li>)}</ul>
          </details>
        </>}
        <p className="prestorage-context">{snapshot.product ? "草稿已保存在本机，可先参与核算。名称、属性和图片按需补齐。" : "商品资料可分次补齐，不影响已有台账核算。"}</p>
      </Panel> : null}
      {accounting.error && <p className="editor-inline-note" role="alert">核算成本读取失败 · {accounting.error} <Button variant="ghost" onClick={accounting.retry}>重试</Button></p>}
      <fieldset className={'editor-grid catalog-record-fields' + (viewOnly ? ' is-viewing' : '')} disabled={viewOnly}>
        <Panel className="editor-basic-panel">
          <div className="section-heading"><h2><Box size={18} aria-hidden="true" />基本信息</h2>{prefill?.source === "erp" ? <Badge tone="info">ERP 来源 · {prefill.skuCount ?? draft.variants.length} 个 SKU</Badge> : null}</div>
          <div className="editor-basic-layout">
            <div className="product-gallery">
              <div className="main-product-image">{draft.imageUrl ? <img src={draft.imageUrl} alt={draft.name || "商品图片"} /> : <span className="catalog-image-placeholder"><Image size={28} aria-hidden="true" /><small>图片可后续补充</small></span>}</div>
              <div className="form-field image-url-field"><label htmlFor="product-image-url">商品图片链接</label><input id="product-image-url" aria-label="商品图片链接" className="text-input" value={draft.imageUrl ?? ""} onChange={event => updateDraft("imageUrl", event.target.value)} placeholder="https://..." /></div>
            </div>
            <div className="editor-basic-fields">
              <div className="editor-identifiers">
                <div className="form-field"><label className="required" htmlFor="product-name">商品名称</label><input id="product-name" aria-label="商品名称" aria-invalid={Boolean(issueText("product_name_required"))} aria-describedby={issueText("product_name_required") ? "product-name-error" : undefined} className="text-input" value={draft.name ?? ""} onChange={event => updateDraft("name", event.target.value)} />{showFieldIssue("product-name-error", "product_name_required")}
                  <ProductTitleChoices draft={draft} prefill={prefill} labels={skuLabels} viewOnly={viewOnly} onChoose={name => updateDraft("name", name)} />
                </div>
                <div className="form-field"><label htmlFor="product-user-status">状态</label><select disabled={readingReferences} id="product-user-status" aria-label="商品状态" aria-describedby={statusChoiceRequired ? "product-status-conflict" : undefined} className="select-input" value={statusChoiceRequired ? "" : userStatus.statusId} onChange={event => updateDraft("productStatus", event.target.value)}>{statusChoiceRequired ? <option value="">请选择统一状态</option> : null}{statusOptions.map(status => <option value={status.id} key={status.id}>{status.label}{status.archivedAt ? "（已归档）" : ""}</option>)}</select>{statusChoiceRequired ? <small id="product-status-conflict" className="field-error">旧选品状态“{selectionStatusById(salesStatusDefinitions, userStatus.legacyStatuses.salesStatus).label}”与旧发布状态“{selectionStatusById(salesStatusDefinitions, userStatus.legacyStatuses.publicationStatus).label}”不一致，请选择一次。</small> : null}</div>
                <div className="form-field"><label htmlFor="product-tags">手工标签</label><input id="product-tags" aria-label="商品标签" className="text-input" value={tagsText} onChange={event => { setSaveAfterRead(false); provisionalFields.current?.basic.add("tags"); setTagsText(event.target.value); setDraft(current => ({ ...current, fieldEdits: { ...current.fieldEdits, tags: true } })); }} placeholder="逗号分隔，例如：高潜、活动款" /></div>
                <div className="form-field"><label htmlFor="product-platform-skc">平台 SKC</label><input disabled={readingReferences} id="product-platform-skc" aria-label="平台 SKC" aria-invalid={Boolean(issueText("platform_skc_required"))} aria-describedby={issueText("platform_skc_required") ? "product-skc-error" : undefined} className="text-input mono" value={draft.platformSkc ?? ""} onChange={event => updateDraft("platformSkc", event.target.value)} />{showFieldIssue("product-skc-error", "platform_skc_required")}</div>
                <div className="form-field"><label htmlFor="product-store">店铺来源</label><input id="product-store" aria-label="分配店铺" className="text-input" value={draft.store ?? ""} onChange={event => updateDraft("store", event.target.value)} placeholder="可后续补充" /></div>
              </div>
              <SelectionSalesTag item={draft.automaticSalesTag} />
              <details className="editor-secondary-details"><summary>备注与可见范围</summary><div className="form-field"><label htmlFor="product-notes">选品备注</label><textarea id="product-notes" aria-label="选品备注" className="text-area" rows="3" value={draft.notes ?? ""} onChange={event => updateDraft("notes", event.target.value)} /></div><div className="mapping-two-col"><div className="form-field"><label htmlFor="product-visibility">可见范围</label><select id="product-visibility" aria-label="商品可见范围" className="select-input" value={draft.visibility ?? "workspace"} onChange={event => updateDraft("visibility", event.target.value)}>{visibilityOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></div><div className="form-field"><label>归属账号</label><div className="field-readonly mono">{draft.ownerId || "当前账号"}</div></div></div></details>
            </div>
          </div>
        </Panel>

        <Panel className="variants-panel catalog-variants-panel" id="catalog-sku-table">
          <div className="panel-header"><div className="panel-title"><Layers size={18} aria-hidden="true" /><h2>SKU 规格与成本</h2>{!viewOnly && <span className="panel-subtitle">{isPrestorageFlow ? "可分次保存，资料齐全后自动进入商品库。" : "商品名称和 SKC、SKU 归属明确后即可保存。"}</span>}</div>{!viewOnly && <Button disabled={readingReferences} variant="ghost" icon={Plus} onClick={() => setDraft(current => { const variant = createVariant(); return { ...current, variants: [...current.variants, variant], suppliers: syncSupplierVariantAdded(current.suppliers, variant) }; })}>添加规格</Button>}</div>
          {showFieldIssue("product-sku-error", "platform_sku_required")}
          {!viewOnly && pendingNewVariants.length ? <div className="catalog-new-data"><span>新资料有 {pendingNewVariants.length} 个明确 SKU，可带入当前草稿。</span><Button variant="ghost" onClick={addNewCatalogData}>带入新增资料</Button></div> : null}
          {unresolvedConflicts.length ? <div className="identity-conflicts" role="alert">{unresolvedConflicts.map((conflict, index) => <div key={`${conflict.platformSku}-${index}`}><span><strong className="mono">{conflict.platformSku}</strong> · {({ relationship_conflict: "SKC 与仓库映射存在冲突", owned_elsewhere: "已属于其他商品档案" })[conflict.reason] || conflict.reason || "身份关系存在冲突"}{conflict.productId ? <a href={`/products/edit?product=${encodeURIComponent(conflict.productId)}`}>查看对应档案</a> : null}</span><Button variant="ghost" onClick={() => excludeConflict(conflict)}>排除此冲突分支</Button></div>)}</div> : null}
          {draft.excludedIdentitySkus?.length ? <p className="editor-inline-note">已明确排除 {draft.excludedIdentitySkus.join("、")}；冲突线索会保留供后续补充。</p> : null}
          <TableScrollArea label="SKU 规格与成本表，可横向滚动" stickyHeader ref={skuTable}>
            <table className="data-table variants-table catalog-variants-table">
              <thead><tr><th>平台属性 / 规格</th><th>平台 SKU</th><th>参考单件成本</th><th>当前售价</th><th>参考单件利润</th><th>详情</th>{!viewOnly && <th>操作</th>}</tr></thead>
              <tbody>{draft.variants.length === 0 ? <tr><td className="pending-text" colSpan={viewOnly ? 6 : 7}>尚未添加平台 SKU 分支</td></tr> : draft.variants.map((variant, index) => {
                const platformSku = String(variant.platformSku ?? "").trim();
                const reference = draftReferences[index] ?? {};
                const referenceRow = reference.historical;
                const manualPrice = draft.fieldEdits?.variants?.[variantKey(platformSku)]?.salePrice
                  || (variant.salePriceSource?.kind !== 'ledger' && variant.salePrice != null && variant.salePrice !== '');
                const { prices, costs } = accountingForVariant(accounting,variant,draft.store,manualPrice);
                const skuIssue = issueText(`variant_${index}_platform_sku_duplicate`) || (platformSku && saveFieldErrors[canonicalPlatformSku(platformSku)]);
                const skuIdentity = identityBySku.get(variantKey(platformSku));
                const attributeConflicts = attributeConflictsBySku.get(variantKey(platformSku)) ?? [];
                const shortLabel = skuLabels[index];
                const showOriginal = !attributeConflicts.length && ((shortLabel && shortLabel !== variant.attribute)
                  || skuIdentity?.attributeOrderEquivalent || variant.attribute?.length > 10);
                const confirmedAttribute = draft.fieldEdits?.variants?.[variantKey(platformSku)]?.attribute;
                return <tr key={variant.id ?? index}>
                  <td><input disabled={readingReferences && !platformSku} id={`variant-${index}-attribute`} aria-label={`第 ${index + 1} 个规格名称`} aria-describedby={attributeConflicts.length ? `variant-${index}-attribute-source` : undefined} className="table-input catalog-text-input" title={variant.attribute} value={shortLabel ?? variant.attribute ?? ""} onChange={event => updateVariant(index, "attribute", event.target.value)} placeholder="颜色 / 尺寸" />
                    {showOriginal ? <OriginalAttribute value={variant.attribute} evidence={skuIdentity?.attributeEvidence} /> : null}
                    {attributeConflicts.map(conflict => <div className={`attribute-source-choice${confirmedAttribute ? " is-confirmed" : ""}`} id={`variant-${index}-attribute-source`} key={conflict.platformSku}>
                      <small role="status">{confirmedAttribute ? dirty ? "已确认属性，保存后生效" : "已采用人工确认属性" : "属性内容不同，请选择来源或填写正确属性"}</small>
                      {variant.attribute?.trim() && !(conflict.candidates ?? []).some(candidate => candidate.value === variant.attribute) ? <Button variant="ghost" disabled={saving || advancing} onClick={() => updateVariant(index, "attribute", variant.attribute)}>保留当前属性：{variant.attribute}</Button> : null}
                      {(conflict.candidates ?? []).map(candidate => <Button key={candidate.value} variant="ghost" disabled={saving || advancing} onClick={() => updateVariant(index, "attribute", candidate.value)}>采用{[...new Set((candidate.sources ?? []).map(source => ({ erp: " ERP", ledger: "台账", profit: "盘点", catalog: "档案" })[source.kind] ?? "来源"))].join("/") || "来源"}：{candidate.value}</Button>)}
                    </div>)}
                  </td>
                  <td><input disabled={readingReferences} id={`variant-${index}-sku`} aria-label={`第 ${index + 1} 个平台 SKU`} aria-invalid={Boolean(skuIssue)} aria-describedby={skuIssue ? `variant-${index}-sku-error` : undefined} className="table-input catalog-sku-input mono" value={variant.platformSku ?? ""} onChange={event => updateVariant(index, "platformSku", event.target.value)} />{skuIssue ? <small className="field-error" id={`variant-${index}-sku-error`}>{skuIssue}</small> : null}</td>
                  <td><AccountingCosts costs={costs} reference={reference} loading={readingReferences || accounting.loading}
                    linkState={profitLinkState} profitLink={cost => productProfitHref({ledgerId:cost.ledgerId, skc:draft.platformSkc, sku:platformSku, stores:[cost.store], mode:cost.mode})}
                    skuLabel={platformSku} /></td>
                  <td><CurrentSkuPrice prices={prices} ownerStore={draft.store} loading={readingReferences || referenceRead.status === 'loading'}
                    onConfirm={isPrestorageFlow && !viewOnly && !saving && !advancing && !skuIssue && !skuIdentity?.platformSkcConflict
                      && !skuIdentity?.erpCatalogRelationshipConflict && skuIdentity?.platformSkc?.trim()
                      && draft.platformSkc?.trim() && canonicalPlatformSkc(skuIdentity.platformSkc) === canonicalPlatformSkc(draft.platformSkc) ? value => updateVariant(index, "salePrice", value) : null} /></td>
                  <td><SkuUnitProfit {...{ prices,costs,reference }} /></td>
                  <td>{readingReferences ? null : <details className="sku-details"><summary>{viewOnly ? "规格详情" : "查看 / 编辑"}</summary><div className="sku-detail-fields">{[["warehouseSku", "ERP 仓库 SKU"], ["sourceSku", "1688 来源 SKU"], ["imageUrl", "SKU 图片链接"]].map(([field, label]) => <label className="form-field" key={field}><span>{label}</span><input aria-label={`第 ${index + 1} 个 ${label}`} className="text-input" value={variant[field] ?? ""} onChange={event => updateVariant(index, field, event.target.value)} /></label>)}{variant.purchaseSpecification ? <p>采购规格：{variant.purchaseSpecification}</p> : null}{referenceRow?.referenceEvidence?.unitConversion ? <p>平台 SKU 与仓库单位换算：{referenceRow.referenceEvidence.unitConversion.warehouseUnits} 个仓库单位对应 {referenceRow.referenceEvidence.unitConversion.platformUnits} 个平台单品</p> : null}<div className="sku-quote-fields">{[["purchaseUnitPrice", "采购价", "0.01", "0"], ["purchasePackCount", "采购份数", "1", "0"], ["unitsPerPack", "每份单品数", "1", "1"]].map(([field, label, step, min]) => <label className="form-field" key={field}><span>{label}</span><input aria-label={`第 ${index + 1} 个${label}`} className="table-input mono" type="number" min={min} step={step} value={variant[field] ?? ""} onChange={event => updateVariant(index, field, event.target.value)} />{showFieldIssue(`variant-${index}-${field}-error`, `variant_${index}_${field === "purchasePackCount" ? "purchase_pack_count_invalid" : "units_per_pack_invalid"}`)}</label>)}</div><small>报价只在主动修改时更新；采购规格与平台属性分别保留。</small></div></details>}</td>
                  {!viewOnly && <td><div className="catalog-row-actions">
                    {currentProductId && platformSku && !readingReferences && <button type="button" className="catalog-cost-edit" title="编辑选品参考成本" aria-label={`确认 ${platformSku} 的人工成本`} onClick={() => openManualCostDialog(variant, reference.unitCost)}><Pencil size={15} /></button>}
                    <button disabled={readingReferences} type="button" className="variant-remove" aria-label={`删除第 ${index + 1} 个规格`} onClick={() => removeVariant(index)}><Trash2 size={16} /></button></div></td>}
                </tr>;
              })}</tbody>
            </table>
          </TableScrollArea>
          {draft.excludedVariants?.length ? <details className="editor-secondary-details excluded-variants"><summary>已排除规格（{draft.excludedVariants.length}）</summary>{draft.excludedVariants.map(variant => <div className="excluded-variant" key={variant.platformSku}><span><strong>{variant.attribute || variant.platformSku}</strong><small>{variant.platformSku} · {draft.variantChoices?.[canonicalPlatformSku(variant.platformSku)]?.reason || "已排除"}</small></span><Button disabled={readingReferences} variant="ghost" onClick={() => restoreVariant(variant)} aria-label={`恢复规格 ${variant.platformSku}`}>恢复</Button></div>)}</details> : null}
          <p className="editor-inline-note">参考成本覆盖 {referenceCostCount}/{draft.variants.length} 个 SKU。当前售价取自最近台账。参考单件利润扣除同店成本和账本仓储费。</p>
        </Panel>

        <fieldset className="editor-dependent-fields" disabled={readingReferences} aria-label="供应商和 ERP 档案资料">
        <Panel className="supplier-list-panel">
          <div className="panel-header"><div className="panel-title"><Store size={18} aria-hidden="true" /><h2>供应商来源</h2><span className="panel-subtitle">每个供应商保留自己的链接和 SKU 关联</span></div>{!viewOnly && <Button variant="ghost" icon={Plus} onClick={addSupplier}>添加供应商</Button>}</div>
          <div className="editor-supplier-grid">{supplierRows.map((supplier, index) => <div className="supplier-card" key={supplier.id ?? index}>
            <div className="supplier-card-heading"><strong>{supplier.supplierName || `供应商 ${index + 1}`}</strong><span>{supplier.sourceUrl ? <a className="inline-link" href={supplier.sourceUrl} target="_blank" rel="noreferrer">打开来源<ExternalLink size={14} /></a> : null}{index > 0 ? <button type="button" className="icon-button danger" aria-label={`删除供应商 ${index + 1}`} onClick={() => removeSupplier(index)}><Trash2 size={16} /></button> : null}</span></div>
            <div className="form-field"><label htmlFor={`supplier-${index}-name`}>供应商名称</label><input id={`supplier-${index}-name`} aria-label={index === 0 ? "供应商名称" : `供应商 ${index + 1} 名称`} className="text-input" value={supplier.supplierName ?? ""} onChange={event => index === 0 ? updateDraft("supplierName", event.target.value) : updateSupplier(index, "supplierName", event.target.value)} /></div>
            <div className="form-field"><label htmlFor={`supplier-${index}-url`}>1688 来源链接（可选常用链接）</label><input id={`supplier-${index}-url`} aria-label={index === 0 ? "1688 来源链接" : `供应商 ${index + 1} 来源链接`} className="text-input" value={supplier.sourceUrl ?? ""} onChange={event => index === 0 ? updateDraft("sourceUrl", event.target.value) : updateSupplier(index, "sourceUrl", event.target.value)} placeholder="可后续补充" /></div>
            {supplierLinks[index].length > 0 && <ErpSupplierLinks links={supplierLinks[index]} />}
            <small className="supplier-associated-skus">{(supplier.variants ?? []).map(variant => variant.platformSku).filter(Boolean).join(" · ") || "保存后可补充 SKU 关联"}</small>
            {index > 0 ? <details className="editor-secondary-details"><summary>参考报价与单位换算</summary><div className="supplier-sku-grid supplier-sku-grid-detailed">{draft.variants.map((variant, rowIndex) => { const offers = supplier.variants ?? []; const offer = offers[supplierRow(offers, variant, rowIndex)] ?? {}; return <div className="supplier-sku-row" key={variant.id ?? rowIndex}><span className="mono">{variant.platformSku || "未填写 SKU"}</span>{[["purchaseUnitPrice", "采购价", "0.01", "0"], ["purchasePackCount", "采购份数", "1", "0"], ["unitsPerPack", "每份单品数", "1", "1"]].map(([field, label, step, min]) => <label className="supplier-quote-field" key={field}><span>{label}</span><input disabled={!variant.platformSku?.trim()} aria-label={`${supplier.supplierName || "供应商"} ${variant.platformSku || "SKU"} ${label}`} className="table-input mono" type="number" min={min} step={step} value={offer[field] ?? (field === "unitsPerPack" ? 1 : "")} onChange={event => updateSupplierVariant(index, rowIndex, field, event.target.value)} /></label>)}</div>; })}</div></details> : null}
          </div>)}</div>
        </Panel>

        {prefill?.source === "erp" || prefill?.warnings?.length || currentProductId && draft.platformSkc ? <Panel className="erp-catalog-prefill"><details><summary>ERP 档案资料与来源详情</summary>
          <div className="catalog-request-controls"><Button variant="ghost" onClick={() => navigate('/products?collection=1')}>获取 ERP 商品档案</Button></div>
          <p className="editor-inline-note">在商品资料页一键后台获取表格档案，匹配后自动补齐。当前已编辑的字段优先保留。</p>
          {!missingCatalogGroups.length ? <p className="editor-inline-note">ERP 基础资料已收齐；参考成本仍按有效采购证据单独判定。</p> : null}
          {(prefill?.warnings ?? []).map(warning => <p className="erp-catalog-warning" key={warning}><AlertCircle size={15} />{warning}</p>)}
          <ErpCatalogEvidence sources={prefill?.sources} purchases={prefill?.purchases} />
        </details></Panel> : null}
        </fieldset>
      </fieldset>

      <Modal open={discardEdit} title="放弃本次编辑？" description="将恢复到上次保存的商品资料。" onClose={() => setDiscardEdit(false)} footer={<><Button onClick={() => setDiscardEdit(false)}>继续编辑</Button><Button onClick={cancelEditing}>放弃修改</Button></>} />
      <Modal open={confirmDialog} title={snapshot.product?.status === "active" ? "保存商品档案" : "确认进入工作台"} description="系统会在同一事务中写入商品档案、已填写的平台 SKU、1688 供应商资料和审计记录。" onClose={() => setConfirmDialog(false)} footer={<><Button onClick={() => setConfirmDialog(false)}>取消</Button><Button variant="primary" loading={saving} disabled={saving} onClick={confirmEntry}>确认写入</Button></>}>
        <div className="confirm-summary"><span><strong>商品</strong>{draft.name}</span><span><strong>平台 SKC</strong>{draft.platformSkc}</span><span><strong>平台 SKU</strong>{draft.variants.length} 个</span><span><strong>参考成本覆盖</strong>{referenceCostCount}/{draft.variants.length} SKU</span></div>
      </Modal>
      <Modal
        open={Boolean(manualCostTarget)}
        title="确认人工成本"
        description={manualCostTarget ? `${manualCostTarget.platformSku} · ${manualCostTarget.attribute}。该记录只用于选品档案的当前参考成本；同 SKU 有 ERP 成本时，ERP 仍然优先。` : ""}
        onClose={() => setManualCostTarget(null)}
        footer={<><Button variant="ghost" onClick={() => setManualCostTarget(null)}>取消</Button><Button variant="primary" loading={savingManualCost} disabled={savingManualCost || !manualCostAmount} onClick={confirmManualCost}>确认成本</Button></>}
      >
        <div className="manual-cost-form">
          <div className="form-field"><label>确认单件成本（CNY）</label><input className="text-input mono" aria-label="确认单件成本（CNY）" type="number" min="0" step="0.01" value={manualCostAmount} onChange={(event) => setManualCostAmount(event.target.value)} /></div>
          <div className="form-field"><label>确认说明</label><textarea className="text-area" aria-label="确认说明" rows="3" value={manualCostNote} onChange={(event) => setManualCostNote(event.target.value)} placeholder="例如：已核实运费和包装规格后的落地成本" /></div>
        </div>
      </Modal>
    </AppShell>
  );
}
