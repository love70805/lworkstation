import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import PreciseAmount from '../components/PreciseAmount';
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, BarChart3, Boxes, CheckCircle2, RefreshCw, Copy, Download, GitMerge, Image, Inbox, Pencil, Plus, Search, Settings2, Tag, Trash2, WalletCards, Warehouse, X } from "lucide-react";
import AppShell from "../components/AppShell";
import DataTable from "../components/DataTable";
import ProductCatalogRows from "./ProductCatalogRows";
import LibraryFilterBar, { LibraryFilterField } from "../components/LibraryFilterBar";
import SelectionSalesTag from "../components/SelectionSalesTag";
import ProductDataReadiness from "../components/ProductDataReadiness";
import ProductSupplierCell from "../components/ProductSupplierCell";
import { productDataStatusLabel } from "../domain/productPublication";
import { referenceSourceLabels } from "../domain/productSelectionDraft";
import { SELECTION_SALES_LABELS } from "../domain/selectionSalesLabels";
import ReferenceGroupRows, { ReferenceTableHeader } from "./ReferenceGroupRows";
import SelectionReadState, { useSelectionRead } from "../components/SelectionReadState";
import { readProductLibraryViewState, saveProductLibraryViewState } from "../components/productLibraryViewState";
import { Badge, Button, EmptyState, Modal, PageHeader, Panel, useToast } from "../components/UI";
import ProductCollectionTools from '../components/ProductCollectionTools';
import { getActiveMemberContext, bulkUpdateProductCatalogSalesStatus, getSelectionPrestorageSnapshot, promoteSelectionPrestorageRecords, getSelectionStatusDefinitions, listPendingCaptureRecords, listProductCatalogRecords, mergeProductSkcRecords, previewProductSkcMerge, saveSelectionStatusDefinitions } from "../data/database";
import { exportWorkbook } from "../lib/spreadsheetExport";
import { catalogVariantLabels } from "../domain/catalogAttributes";
import { groupSelectionReferenceRows } from "../lib/selectionReferences";
import { createSelectionSearchIndex, matchesSelectionSearch, normalizeSelectionSearchQuery } from "../lib/selectionSearch";
import { CaptureQueueView } from "./CaptureQueue";
import { activeSelectionStatusDefinitions, canonicalProductStatusId, createCustomSelectionStatus, normalizeSelectionStatusDefinitions, resolveProductStatus, selectionStatusById } from "../domain/selectionStatuses";
import { canonicalPlatformSkc } from "../domain/identifiers";
import { createContinuousCatalogQueue, continuousCatalogPath } from "../domain/continuousCatalogQueue";
import { selectionCatalogPlacement } from "../domain/selectionCatalogPlacement";
import { money, percent } from "../lib/selectionFormat";

const catalogSourceLabels = {
  ...referenceSourceLabels,
  erp_reference: "ERP 采购参考",
  erp: "ERP",
};

const PRODUCT_FILTERS_KEY = "shopeers-product-library-filters-v1";
const EMPTY_ROWS = [];
const catalogRowId = row => row.id;
const SKU_PREVIEW_COUNT = 5;

function withSkuLabels(rows, edits) {
  const labels = catalogVariantLabels(rows, edits);
  return rows.map((row, i) => labels[i] === row.attribute ? row : { ...row, displayAttribute: labels[i] });
}
const skuSearchFields = sku => [sku.platformSku, sku.warehouseSku, sku.attribute, sku.displayAttribute, sku.attributeAlternatives ?? []];

// Surface a matching option even if it originally followed the five-row preview.
// Keep the original order and all rows when expanding the product.
function previewSkus(product, expanded, query) {
  const rows = product.skuReferences;
  if (expanded || rows.length <= SKU_PREVIEW_COUNT) return rows;
  if (!query) return rows.slice(0, SKU_PREVIEW_COUNT);
  const matched = [], other = [];
  for (const sku of rows) {
    if (matchesSelectionSearch(query, skuSearchFields(sku))) {
      matched.push(sku);
      if (matched.length === SKU_PREVIEW_COUNT) break;
    } else if (other.length < SKU_PREVIEW_COUNT) other.push(sku);
  }
  return matched.concat(other.slice(0, SKU_PREVIEW_COUNT - matched.length));
}
const COMPACT_COLUMN_IDS = new Set(["selection", "image", "name", "cost", "salePrice", "referenceProfit", "store", "productStatus", "updatedAt", "suppliers"]);
const matchesProductQuery = createSelectionSearchIndex((product) => [
  product.name, product.supplier, product.platformSkc, product.supplierNumbers ?? [],
  (product.skuReferences ?? []).map(skuSearchFields),
  (product.supplierProfiles ?? []).map((supplier) => [supplier.supplierCode, supplier.supplierName]),
  (product.skus ?? []).map((sku) => [sku.platformSku, sku.warehouseSku]),
  (product.incomingReferences ?? []).map((sku) => [sku.platformSku, sku.warehouseSku]),
]);
const matchesProductSupplier = createSelectionSearchIndex((product) => product.supplierNumbers ?? []);
const matchesReferenceQuery = createSelectionSearchIndex((row) => [
  row.platformSku, row.platformSkc, row.productName, row.warehouseSku, row.supplierCode, row.supplierName,
  row.supplierNumbers ?? [], row.storeNames ?? [], row.attribute, row.displayAttribute, row.attributeEvidence?.map(item => item.value) ?? [],
]);
const matchesReferenceSupplier = createSelectionSearchIndex((row) => row.supplierNumbers ?? []);

const productFiltersKey = (workspaceId, view) => `${PRODUCT_FILTERS_KEY}:${JSON.stringify([workspaceId, view])}`;

function readProductFilters(workspaceId, view) {
  try {
    const saved = JSON.parse(localStorage.getItem(productFiltersKey(workspaceId, view)) ?? "{}");
    return {
      store: saved.store ?? "all",
      status: saved.status ?? "all",
      recordStatus: saved.recordStatus ?? "all",
      publicationStatus: saved.publicationStatus ?? "all",
      dataStatus: saved.dataStatus ?? "all",
      missingOnly: Boolean(saved.missingOnly),
      duplicatesOnly: Boolean(saved.duplicatesOnly),
      productSort: saved.productSort === "cost" ? "lowestCost" : saved.productSort ?? "updated",
      columnView: saved.columnView === "all" ? "all" : "compact",
      referenceSource: saved.referenceSource ?? "all",
      negativeOnly: Boolean(saved.negativeOnly),
      salesLabel: saved.salesLabel ?? "all",
      supplierNumber: saved.supplierNumber ?? "",
    };
  } catch {
    return { store: "all", status: "all", publicationStatus: "all", dataStatus: "all", missingOnly: false, duplicatesOnly: false, productSort: "updated", referenceSource: "all", negativeOnly: false };
  }
}

function ProductThumb({ product }) {
  if (product.image) return <img className="product-thumb" src={product.image} loading="lazy" decoding="async" alt="" />;
  return <span className={`product-thumb product-placeholder ${product.status === "inactive" ? "danger" : ""}`}>{product.status === "inactive" ? <AlertCircle size={20} /> : <Image size={20} />}</span>;
}

const updatedAtFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
function formatUpdatedAt(value) {
  const date = value && new Date(value);
  return date && Number.isFinite(date.getTime()) ? updatedAtFormat.format(date) : "--";
}

function SelectionDomainSearch({ value, onChange, label }) {
  return (
    <label className="selection-search-field"><span>{label}</span><span className="selection-domain-search">
      <Search size={17} aria-hidden="true" />
      <input
        aria-label={label}
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="搜索商品名、规格、SKC/SKU、仓库 SKU 或供应商"
      />
      {value ? <button type="button" aria-label="清除搜索" title="清除搜索" onClick={() => onChange("")}><X size={16} /></button> : null}
    </span></label>
  );
}

export default function ProductLibrary() {
  const contextRead = useSelectionRead(getActiveMemberContext);
  const context = contextRead.data;
  const [params] = useSearchParams();
  const requestedView = params.get("view");
  const view = requestedView === "reference" ? "reference" : requestedView === "pending" ? "pending" : "official";
  if (!context) return <AppShell pageClass="product-library-page"><SelectionReadState read={contextRead} label="选品工作区" /></AppShell>;
  return <ProductLibraryData key={JSON.stringify([context.workspaceId, context.memberId, context.role, context.canSeeAllSelection])} workspaceId={context.workspaceId} view={view} />;
}

async function readLibraryReferences() {
  const { rows, products, unlinkedReadiness } = await getSelectionPrestorageSnapshot();
  return { rows, products, unlinkedReadiness };
}

function ProductLibraryData({ workspaceId, view }) {
  const [headers, setHeaders] = useState();
  const readOfficialProducts = useCallback(() => listProductCatalogRecords({ includeDrafts: false, onProducts: products => {
    setHeaders(products.map(({ id, name, platformSkc, store, updatedAt, imageUrl, image }) =>
      ({ id, name, platformSkc, store: store || '未分配', updatedAt, image: imageUrl ?? image })));
  } }), []);
  const catalogRead = useSelectionRead(readOfficialProducts);
  const statusRead = useSelectionRead(getSelectionStatusDefinitions);
  const referenceRead = useSelectionRead(readLibraryReferences);
  const captureRead = useSelectionRead(listPendingCaptureRecords);
  return <ProductLibraryView key={view} workspaceId={workspaceId} view={view} headers={headers} catalogRead={catalogRead} statusRead={statusRead} referenceRead={referenceRead} captureRead={captureRead} />;
}

const catalogHeaderColumns = [
  { id: 'image', header: '商品图', enableSorting: false, cell: ({ row }) => <ProductThumb product={row.original} /> },
  { accessorKey: 'name', header: 'SKC 商品档案', cell: ({ row }) => <div className="product-name-cell"><strong>{row.original.name || '未命名商品'}</strong><small className="mono">{row.original.platformSkc || '未填写 SKC'}</small></div> },
  { accessorKey: 'store', header: '店铺' },
  { accessorKey: 'updatedAt', header: '最后更新', cell: ({ getValue }) => formatUpdatedAt(getValue()) },
];

function ProductLibraryView({ workspaceId, view, headers, catalogRead, statusRead, referenceRead, captureRead }) {
  const routeNavigate = useNavigate();
  const tableRef = useRef(null);
  const savedView = useMemo(() => readProductLibraryViewState(workspaceId, view), [workspaceId, view]);
  const navigationSnapshotRef = useRef(null);
  const navigate = useCallback((target) => {
    saveProductLibraryViewState(workspaceId, view, { ...navigationSnapshotRef.current, table: tableRef.current?.getViewState(), windowScrollY: window.scrollY, focusId: document.activeElement?.id });
    routeNavigate(target, { state: { productLibraryReturnTo: `/products?view=${view}` } });
  }, [routeNavigate, workspaceId, view]);
  const catalogRowProps = useCallback(row => ({ onClick: event => {
    const selection = window.getSelection();
    if (selection?.toString() && event.currentTarget.contains(selection.anchorNode)) return;
    navigate(`/products/edit?product=${encodeURIComponent(row.id)}`);
  }, tabIndex: 0,
    onKeyDown: event => event.target === event.currentTarget && event.key === "Enter" && navigate(`/products/edit?product=${encodeURIComponent(row.id)}`) }), [navigate]);
  const [params, setSearchParams] = useSearchParams();
  const { notify } = useToast();
  const initialFilters = useMemo(() => savedView?.filters ?? readProductFilters(workspaceId, view), [savedView, workspaceId, view]);
  const [query, setQuery] = useState(savedView?.query ?? "");
  const [queueFilter, setQueueFilter] = useState(savedView?.queueFilter ?? "all");
  const [store, setStore] = useState(initialFilters.store);
  const [status, setStatus] = useState(["draft", "inactive"].includes(initialFilters.status) ? "all" : canonicalProductStatusId(initialFilters.status === "all" && initialFilters.publicationStatus && initialFilters.publicationStatus !== "all" ? initialFilters.publicationStatus : initialFilters.status));
  const [recordStatus, setRecordStatus] = useState(["draft", "inactive"].includes(initialFilters.status) ? initialFilters.status : initialFilters.recordStatus ?? "all");
  const [dataStatus, setDataStatus] = useState(initialFilters.dataStatus);
  const [missingOnly, setMissingOnly] = useState(initialFilters.missingOnly);
  const [duplicatesOnly, setDuplicatesOnly] = useState(initialFilters.duplicatesOnly);
  const [productSort, setProductSort] = useState(initialFilters.productSort);
  const [gap, setGap] = useState(initialFilters.gap || "");
  const [referenceSource, setReferenceSource] = useState(initialFilters.referenceSource);
  const [negativeOnly, setNegativeOnly] = useState(initialFilters.negativeOnly);
  const [salesLabel, setSalesLabel] = useState(initialFilters.salesLabel ?? "all");
  const [supplierNumber, setSupplierNumber] = useState(initialFilters.supplierNumber ?? "");
  const [columnView, setColumnView] = useState(() => readProductFilters(workspaceId, view).columnView === "all" ? "all" : "compact");
  const [exporting, setExporting] = useState(false);
  const [selectedProductIds, setSelectedProductIds] = useState([]);
  const [expandedProductIds, setExpandedProductIds] = useState(() => new Set());
  const [bulkStatus, setBulkStatus] = useState("");
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [updatingBulkStatus, setUpdatingBulkStatus] = useState(false);
  const [statusManagerOpen, setStatusManagerOpen] = useState(false);
  const [statusDraft, setStatusDraft] = useState([]);
  const [newStatusLabel, setNewStatusLabel] = useState("");
  const [newStatusTone, setNewStatusTone] = useState("neutral");
  const [savingStatusDefinitions, setSavingStatusDefinitions] = useState(false);
  const [mergeManagerOpen, setMergeManagerOpen] = useState(false);
  const [mergeSkc, setMergeSkc] = useState("");
  const [mergePrimaryId, setMergePrimaryId] = useState("");
  const [mergePreview, setMergePreview] = useState(null);
  const [mergeConfirmOpen, setMergeConfirmOpen] = useState(false);
  const [mergingSkcRecords, setMergingSkcRecords] = useState(false);
  const catalogState = catalogRead.status !== "ready" ? catalogRead : statusRead;
  const catalogSnapshot = catalogState.status === "ready" ? catalogRead.data : undefined;
  // Rich filters may match incoming SKUs, other stores or reference costs.
  // Show confirmed identities early only for an unfiltered catalog.
  const canOpenHeaders = view === 'official' && catalogState.status === 'loading' && headers?.length
    && !query.trim() && !supplierNumber.trim() && store === 'all' && status === 'all' && recordStatus === 'all'
    && dataStatus === 'all' && salesLabel === 'all' && !missingOnly && !duplicatesOnly && ['name', 'updated'].includes(productSort);
  const visibleHeaders = useMemo(() => canOpenHeaders ? headers.toSorted((a, b) => productSort === 'name'
    ? String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-CN') : String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))) : null,
  [canOpenHeaders, headers, productSort]);
  const catalogProductsRaw = catalogSnapshot ?? EMPTY_ROWS;
  const referenceSnapshot = referenceRead.data;
  const allReferenceRows = referenceSnapshot?.rows ?? EMPTY_ROWS;
  const referenceRows = useMemo(() => store === "all" ? allReferenceRows : allReferenceRows.map(row => ({ ...row,
    automaticSalesTag: row.automaticSalesTagsByStore?.[store] ?? null,
  })), [allReferenceRows, store]);
  const placement = useMemo(() => selectionCatalogPlacement({ products: catalogProductsRaw, rows: referenceRows, drafts: referenceSnapshot?.products ?? EMPTY_ROWS }), [catalogProductsRaw, referenceRows, referenceSnapshot]);
  const pendingReferences = useMemo(() => {
    if (view !== "reference") return placement.pendingRows;
    // The name of a SKU must not change when a sibling is filtered out.
    const labels = new Map();
    for (const { variants } of groupSelectionReferenceRows(placement.pendingRows)) {
      const names = catalogVariantLabels(variants);
      variants.forEach((row, i) => { if (names[i] !== row.attribute) labels.set(row, names[i]); });
    }
    return placement.pendingRows.map(row => labels.has(row) ? { ...row, displayAttribute: labels.get(row) } : row);
  }, [placement.pendingRows, view]);
  const prestorageProducts = placement.pendingDrafts;
  const prestorageById = useMemo(() => new Map(prestorageProducts.map(product => [product.id, product])), [prestorageProducts]);
  const prestorageBySkc = useMemo(() => {
    const groups = new Map();
    for (const product of prestorageProducts) {
      if (!product.platformSkc) continue;
      const key = canonicalPlatformSkc(product.platformSkc);
      groups.set(key, groups.has(key) ? null : product);
    }
    return groups;
  }, [prestorageProducts]);
  const [checkingPrestorage, setCheckingPrestorage] = useState(false);
  const catalogProducts = useMemo(() => {
    const tags = store !== "all" ? new Map(referenceRows.filter(row => row.platformSkc).map(row => [canonicalPlatformSkc(row.platformSkc), row.automaticSalesTag])) : null;
    return catalogProductsRaw.map(product => ({ ...product,
      skuReferences: withSkuLabels(product.skuReferences ?? [], product.attributes?.fieldEdits?.variants),
      ...(store !== "all" && referenceSnapshot ? { automaticSalesTag: tags.get(canonicalPlatformSkc(product.platformSkc)) ?? null } : {}),
      incomingReferences: placement.incomingByProduct.get(product.id) ?? [],
      relatedDrafts: placement.draftsByProduct.get(product.id) ?? [],
      catalogStoreNames: [...new Set([product.store, ...(placement.storesByProduct.get(product.id) ?? [])].filter(Boolean))],
    }));
  }, [catalogProductsRaw, referenceRows, referenceSnapshot, store, placement]);
  const pendingCaptures = captureRead.data ?? EMPTY_ROWS;
  const salesStatusDefinitions = useMemo(() => normalizeSelectionStatusDefinitions(statusRead.data), [statusRead.data]);
  const activeSalesStatuses = useMemo(() => activeSelectionStatusDefinitions(salesStatusDefinitions), [salesStatusDefinitions]);
  const pendingCount = pendingCaptures.length;
  const missingProductCount = catalogProducts.filter((product) => product.dataReadiness?.hasGaps || product.skuCount === 0 || product.incomingReferences.length || product.relatedDrafts.length).length;
  const duplicateSkcGroups = useMemo(() => {
    const groups = new Map();
    catalogProducts.forEach((product) => {
      const platformSkc = String(product.platformSkc ?? "").trim();
      if (!platformSkc) return;
      const canonical = canonicalPlatformSkc(platformSkc);
      if (!canonical) return;
      const current = groups.get(canonical) ?? [];
      current.push(product);
      groups.set(canonical, current);
    });
    return [...groups.values()].filter((group) => group.length > 1);
  }, [catalogProducts]);
  const duplicateSkcProductIds = useMemo(() => new Set(duplicateSkcGroups.flatMap((group) => group.map((product) => product.id))), [duplicateSkcGroups]);
  const duplicateSkcCountByProductId = useMemo(() => new Map(duplicateSkcGroups.flatMap((group) => group.map((product) => [product.id, group.length]))), [duplicateSkcGroups]);
  const selectedMergeGroup = useMemo(() => duplicateSkcGroups.find((group) => canonicalPlatformSkc(group[0]?.platformSkc) === mergeSkc) ?? [], [duplicateSkcGroups, mergeSkc]);
  const mergeSourceIds = useMemo(() => selectedMergeGroup.filter((product) => product.id !== mergePrimaryId).map((product) => product.id), [mergePrimaryId, selectedMergeGroup]);
  navigationSnapshotRef.current = { query, queueFilter, filters: { store, status, recordStatus, dataStatus, missingOnly, duplicatesOnly, productSort, columnView, referenceSource, negativeOnly, salesLabel, supplierNumber, gap } };

  useEffect(() => {
    localStorage.setItem(productFiltersKey(workspaceId, view), JSON.stringify({
      store,
      status,
      recordStatus,
      dataStatus,
      missingOnly,
      duplicatesOnly,
      productSort, columnView,
      referenceSource,
      negativeOnly,
      salesLabel, supplierNumber,
    }));
  }, [dataStatus, duplicatesOnly, missingOnly, negativeOnly, salesLabel, productSort, columnView, recordStatus, referenceSource, status, store, supplierNumber, workspaceId, view]);

  useEffect(() => {
    if (statusManagerOpen && statusRead.status === "ready") setStatusDraft(salesStatusDefinitions);
  }, [salesStatusDefinitions, statusManagerOpen, statusRead.status]);

  const changeView = (nextView) => {
    saveProductLibraryViewState(workspaceId, view, { ...navigationSnapshotRef.current, table: tableRef.current?.getViewState(), windowScrollY: window.scrollY });
    // The reference view is query-driven; clearing the query falls back to the official catalog.
    const params = nextView === "official" ? {} : { view: nextView };
    setSearchParams(params, { replace: true });
  };

  const deferredQuery = useDeferredValue(query), deferredSupplierNumber = useDeferredValue(supplierNumber);
  const normalizedQuery = normalizeSelectionSearchQuery(deferredQuery);
  const normalizedSupplierNumber = normalizeSelectionSearchQuery(deferredSupplierNumber);
  const scopedProducts = useMemo(() => catalogProducts.filter((product) => {
    if (store !== "all" && !product.catalogStoreNames.includes(store)) return false;
    if (recordStatus !== "all" && product.status !== recordStatus) return false;
    if (salesLabel !== "all" && product.automaticSalesTag?.label !== salesLabel) return false;
    if (duplicatesOnly && !duplicateSkcProductIds.has(product.id)) return false;
    const matchesStatus = status === "all" || resolveProductStatus(product, salesStatusDefinitions).statusId === status;
    const matchesData = dataStatus === "all"
      || (dataStatus === "missing_purchase" && product.dataReadiness?.purchase.status !== "complete")
      || (dataStatus === "missing_profit" && product.dataReadiness?.profit.status !== "complete")
      || (dataStatus === "missing_reference_profit" && product.dataReadiness?.referenceProfit?.status !== "complete")
      || (dataStatus === "missing_mapping" && product.dataReadiness?.warehouseMapping.status !== "complete")
      || (dataStatus === "erp_complete" && product.dataReadiness?.purchase.status === "complete")
      || (dataStatus === "profit_complete" && product.dataReadiness?.profit.status === "complete")
      || (dataStatus === "reference_profit_complete" && product.dataReadiness?.referenceProfit?.status === "complete")
      || (dataStatus === "mapping_complete" && product.dataReadiness?.warehouseMapping.status === "complete");
    const matchesMissing = !missingOnly || product.skuCount === 0 || product.dataReadiness?.hasGaps || product.incomingReferences.length || product.relatedDrafts.length;
    return matchesStatus && matchesData && matchesMissing && matchesProductSupplier(product, normalizedSupplierNumber);
  }).toSorted((a, b) => {
    if (productSort === "lowestCost") return (a.lowestReferenceCost ?? Number.POSITIVE_INFINITY) - (b.lowestReferenceCost ?? Number.POSITIVE_INFINITY);
    if (productSort === "coverage") {
      const coverage = (product) => product.referenceCostCoverage?.totalSkuCount
        ? product.referenceCostCoverage.coveredSkuCount / product.referenceCostCoverage.totalSkuCount
        : -1;
      return coverage(b) - coverage(a) || (a.referenceCostCoverage?.missingSkuCount ?? 0) - (b.referenceCostCoverage?.missingSkuCount ?? 0);
    }
    if (productSort === "name") return a.name.localeCompare(b.name, "zh-CN");
    return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
  }), [catalogProducts, dataStatus, duplicateSkcProductIds, duplicatesOnly, missingOnly, productSort, recordStatus, salesStatusDefinitions, salesLabel, status, store, normalizedSupplierNumber]);
  const filteredProducts = useMemo(() => scopedProducts.filter((product) => matchesProductQuery(product, normalizedQuery)), [scopedProducts, normalizedQuery]);
  const tableProducts = useMemo(() => filteredProducts.map(product => ({ ...product,
    displaySkuReferences: previewSkus(product, expandedProductIds.has(product.id), normalizedQuery),
    skuExpanded: expandedProductIds.has(product.id),
  })), [filteredProducts, expandedProductIds, normalizedQuery]);
  const filteredProductIds = useMemo(() => filteredProducts.map((product) => product.id), [filteredProducts]);
  const selectedProductIdSet = useMemo(() => new Set(selectedProductIds), [selectedProductIds]);
  const allFilteredSelected = filteredProductIds.length > 0 && filteredProductIds.every((id) => selectedProductIdSet.has(id));

  const scopedReferences = useMemo(() => pendingReferences.filter((row) => {
    return (store === "all" || row.storeNames?.includes(store))
      && (referenceSource === "all" || row.referenceKind === referenceSource)
      && (!negativeOnly || row.hasNegativeProfit)
      && (salesLabel === "all" || row.automaticSalesTag?.label === salesLabel)
      && matchesReferenceSupplier(row, normalizedSupplierNumber);
  }), [negativeOnly, pendingReferences, referenceSource, salesLabel, store, normalizedSupplierNumber]);
  const matchingReferences = useMemo(() => scopedReferences.filter((row) => matchesReferenceQuery(row, normalizedQuery)), [scopedReferences, normalizedQuery]);
  const matchingGroups = useMemo(() => {
    if (view !== 'reference') return EMPTY_ROWS;
    const groups = groupSelectionReferenceRows(matchingReferences).map(group => {
      const first = group.variants[0];
      const skc = first.platformSkc && canonicalPlatformSkc(first.platformSkc);
      const draft = prestorageById.get(group.productId) ?? (!group.productId && skc && group.variants.every(row => !row.platformSkcConflict)
        ? prestorageBySkc.get(skc) : null);
      const unlinked = group.productId ? undefined : referenceSnapshot?.unlinkedReadiness?.[skc || `SKU:${first.canonicalPlatformSku}`];
      const readiness = draft?.readiness ?? unlinked;
      const pendingName = readiness?.missing?.some(issue => issue.key === 'title_choice');
      return { ...group, productId: group.productId ?? draft?.id,
        productName: draft?.name || unlinked?.productName || (pendingName ? '商品名称待选择' : draft ? '未命名商品' : group.productName),
        productStatus: draft ? 'draft' : group.variants.find(row => row.productId === group.productId)?.productStatus,
        autoPromote: draft?.autoPromote,
        prestorageReadiness: readiness,
      };
    });
    const groupedIds = new Set(groups.map(group => group.productId));
    for (const product of prestorageProducts) {
        if (product.draft.variants.some(variant => variant.platformSku) || groupedIds.has(product.id)) continue;
        if (store !== "all" && product.store !== store || negativeOnly || referenceSource !== "all" || salesLabel !== "all") continue;
        if (!matchesProductQuery({ ...product, skus: [] }, normalizedQuery) || !matchesProductSupplier(product, normalizedSupplierNumber)) continue;
        groups.push({ id: `prestorage-${product.id}`, productId: product.id, productStatus: "draft", platformSkc: product.platformSkc || "未填写平台 SKC", productName: product.name || "未命名商品", skuCount: 0, variants: [], onlyExcluded:Boolean(product.draft.excludedVariants?.length), prestorageReadiness: product.readiness });
    }
    return groups;
  }, [view, matchingReferences, prestorageById, prestorageBySkc, prestorageProducts, referenceSnapshot, store, negativeOnly, referenceSource, normalizedQuery, normalizedSupplierNumber]);
  // Count each parent once per missing field. Keep all matched variants of
  // that parent together for the table, export, collection and edit queue.
  const gaps = useMemo(() => {
    const counts = new Map();
    for (const group of matchingGroups) {
      for (const label of group.onlyExcluded ? ["已排除全部规格"] : new Set(group.prestorageReadiness?.labels ?? [])) {
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    return counts;
  }, [matchingGroups]);
  const groupedReferences = useMemo(() => gap
    ? matchingGroups.filter(group => group.onlyExcluded ? gap === "已排除全部规格" : group.prestorageReadiness?.labels?.includes(gap)) : matchingGroups, [gap, matchingGroups]);
  const filteredReferences = useMemo(() => gap
    ? groupedReferences.flatMap(group => group.variants) : matchingReferences, [gap, groupedReferences, matchingReferences]);
  const pendingGroupCount = useMemo(() => new Set([...pendingReferences.map(row => row.platformSkc ? canonicalPlatformSkc(row.platformSkc) : `SKU:${row.canonicalPlatformSku}`),
    ...prestorageProducts.map(product => product.platformSkc ? canonicalPlatformSkc(product.platformSkc) : `PRODUCT:${product.id}`)]).size, [pendingReferences, prestorageProducts]);
  const recheckPrestorage = async () => {
    if (checkingPrestorage) return;
    setCheckingPrestorage(true);
    try {
      const fresh = await getSelectionPrestorageSnapshot();
      let promoted = 0;
      const ready = fresh.products.filter(item => item.autoPromote && item.readiness.ready);
      for (let index = 0; index < ready.length; index += 20) {
        const results = await promoteSelectionPrestorageRecords({ productIds: ready.slice(index, index + 20).map(product => product.id), expectedWorkspaceId: fresh.workspaceId });
        promoted += results.filter(result => result.product).length;
      }
      referenceRead.retry(); catalogRead.retry();
      window.dispatchEvent(new Event("lworkstation:retry-prestorage"));
      notify(promoted ? `${promoted} 份完整资料已自动进入商品库。` : "已重新检查，未齐全的资料继续保存在预存区。", "success");
    } catch (error) { notify(`自动流转失败：${error.message}，资料仍保留，可重试。`, "error"); }
    finally { setCheckingPrestorage(false); }
  };
  useEffect(() => {
    if (referenceRead.status !== "ready" || catalogState.status !== "ready" || !savedView?.focusId) return;
    const target = document.getElementById(savedView.focusId);
    (target && !target.disabled ? target : document.querySelector('[aria-label="搜索预存资料"]'))?.focus({ preventScroll: true });
  }, [referenceRead.status, catalogState.status, savedView]);
  const startContinuousCatalog = () => {
    const queue = createContinuousCatalogQueue(workspaceId, groupedReferences);
    if (!queue.items.length) return;
    document.getElementById("continuous-catalog-start")?.focus({ preventScroll: true });
    navigate(continuousCatalogPath(queue, 0));
  };

  const statusLabel = { active: "启用", draft: "草稿", inactive: "停用" };
  const resolveSalesStatus = (value) => selectionStatusById(salesStatusDefinitions, value);
  const salesStatusLabel = (value) => resolveSalesStatus(value)?.label ?? "未设置";
  useEffect(() => {
    setSelectedProductIds((current) => {
      const next = current.filter((id) => filteredProductIds.includes(id));
      return next.length === current.length ? current : next;
    });
  }, [filteredProductIds]);

  const toggleProductSelection = (productId) => {
    setSelectedProductIds((current) => current.includes(productId)
      ? current.filter((id) => id !== productId)
      : [...current, productId]);
  };
  const toggleFilteredProductSelection = () => {
    setSelectedProductIds(allFilteredSelected ? [] : filteredProductIds);
  };
  const copyProductIdentity = async (product) => {
    const text = [product.platformSkc, ...product.skus.map((sku) => sku.platformSku)].filter(Boolean).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      notify(`已复制 ${product.platformSkc || product.name} 的 SKC 与平台 SKU。`, "success");
    } catch {
      notify("浏览器未授权写入剪贴板，请稍后重试。", "error");
    }
  };
  const productColumns = useMemo(() => [
    {
      id: "selection",
      header: <input className="row-select-input" type="checkbox" aria-label="全选当前筛选结果" checked={allFilteredSelected} onChange={toggleFilteredProductSelection} onClick={(event) => event.stopPropagation()} />,
      enableSorting: false,
      cell: ({ row }) => <input className="row-select-input" type="checkbox" aria-label={`选择 ${row.original.name}`} checked={selectedProductIdSet.has(row.original.id)} onChange={() => toggleProductSelection(row.original.id)} onClick={(event) => event.stopPropagation()} />,
      meta: { headerStyle: { width: 48 }, cellStyle: { width: 48 } },
    },
    { id: "image", header: "商品图", enableSorting: false, cell: ({ row }) => <ProductThumb product={row.original} />, meta: { headerStyle: { width: 60 } } },
    {
      accessorKey: "name",
      header: "SKC 商品档案",
      cell: ({ row }) => <div className="product-name-cell product-skc-cell">
        <strong className="truncate-name">{row.original.name || "未命名商品"}</strong>
        {row.original.status === 'draft' && row.original.attributes?.catalogOrigin === 'ledger_import' ? <Badge tone="warning">基础档案 · 待补全</Badge> : null}
        <span className="product-skc-identity"><strong className="mono">{row.original.platformSkc || "未填写 SKC"}</strong><button type="button" title="复制 SKC 与平台 SKU" aria-label={`复制 ${row.original.name} 的 SKC 与平台 SKU`} onClick={(event) => { event.stopPropagation(); copyProductIdentity(row.original); }}><Copy size={13} /></button></span>
        {row.original.incomingReferences.length ? <button className="inline-link product-incoming-link" type="button" onClick={event => { event.stopPropagation(); navigate(`/products/edit?product=${encodeURIComponent(row.original.id)}&edit=1`); }}>补齐 {row.original.incomingReferences.length} 个新增 SKU</button> : null}
        {row.original.relatedDrafts.length ? <details className="product-related-drafts" onClick={event => event.stopPropagation()}><summary>同 SKC 另有 {row.original.relatedDrafts.length} 份预存资料</summary>{row.original.relatedDrafts.map(draft => <button key={draft.id} className="inline-link" type="button" onClick={() => navigate(`/products/edit?product=${encodeURIComponent(draft.id)}`)}>{draft.name || "未命名资料"} · 查看并整理</button>)}</details> : null}
        {row.original.tags?.length || duplicateSkcCountByProductId.has(row.original.id) ? <span className="product-tag-list">{duplicateSkcCountByProductId.has(row.original.id) ? <small className="product-conflict-tag">重复 SKC · {duplicateSkcCountByProductId.get(row.original.id)} 份档案</small> : null}{(row.original.tags ?? []).slice(0, 3).map((tag) => <small key={tag}>{tag}</small>)}</span> : null}
        {row.original.skuCount === 0 ? <span className="missing-sku"><AlertCircle size={12} />{row.original.pendingVariantCount ? `待分配平台 SKU · ${row.original.pendingVariantCount} 个属性分支` : "缺少平台 SKU"}</span> : null}
        {row.original.skuReferences.length > SKU_PREVIEW_COUNT ? <button type="button" className="inline-link product-sku-toggle" aria-expanded={row.original.skuExpanded}
          onClick={event => { event.stopPropagation(); setExpandedProductIds(previous => { const next = new Set(previous); next.has(row.original.id) ? next.delete(row.original.id) : next.add(row.original.id); return next; }); }}>
          {row.original.skuExpanded ? "收起 SKU 明细" : `显示全部 ${row.original.skuReferences.length} 个 SKU`}
        </button> : null}
      </div>,
    },
    {
      id: "warehouseSku", header: "ERP 仓库 SKU", enableSorting: false,
      meta: { headerStyle: { width: 146 }, renderSku: sku => <span className="product-warehouse-line">
        {sku.warehouseSku ? <><Warehouse size={14} /><strong className="mono">{sku.warehouseSku}</strong></> : <Badge tone="warning">待映射</Badge>}
      </span> },
    },
    {
      accessorKey: "cost", header: "SKU 参考成本",
      meta: { headerStyle: { width: 178, textAlign: 'right' }, renderSku: sku => <span className="product-cost-line">
        {sku.unitCost == null ? <Badge tone="warning">待补</Badge> : <>
          <strong className="mono money-cell"><PreciseAmount value={sku.unitCostExact ?? sku.unitCost} fraction={sku.unitCostFraction} label="参考单件成本" /></strong>
          <Badge tone={sku.source === "erp" ? "success" : ["manual_confirmed", "erp_reference"].includes(sku.source) ? "info" : "neutral"}>
            {catalogSourceLabels[sku.source] ?? "参考"}
          </Badge>
        </>}
      </span> },
    },
    {
      accessorKey: "salePrice", header: "SKU 售价",
      meta: { headerStyle: { width: 104, textAlign: 'right' }, renderSku: sku => <span className="product-price-line mono">
        {sku.salePrice == null ? "待填写" : money(sku.salePrice)}
      </span> },
    },
    {
      id: "referenceProfit", header: "参考单件利润", enableSorting: false,
      meta: { headerStyle: { width: 132, textAlign: 'right' }, renderSku: sku =>
        <span className={`product-profit-line ${sku.referenceUnitProfit == null ? "" : sku.referenceUnitProfit < 0 ? "danger-text" : "success-text"}`}>
          {sku.referenceUnitProfit == null ? <span className="pending-text">待成本/售价</span> : <>
            <strong className="mono"><PreciseAmount value={sku.referenceUnitProfit} label="参考单件利润" /></strong><small>{percent(sku.referenceProfitRate)}</small>
          </>}
        </span> },
    },
    { accessorKey: "store", meta: { headerStyle: { width: 78 } }, header: "店铺", cell: ({ getValue }) => <Badge>{getValue()}</Badge> },
    { id: "productStatus", meta: { headerStyle: { width: 94 } }, header: "状态", cell: ({ row }) => { const resolved = resolveProductStatus(row.original, salesStatusDefinitions); const definition = resolveSalesStatus(resolved.statusId); return <span><Badge tone={definition?.tone ?? "neutral"} dot>{definition?.label ?? "未设置"}</Badge>{row.original.legacyStatusConflict || resolved.legacyConflict ? <small className="row-subtitle">旧状态待选择</small> : null}</span>; } },
    { id: "salesLabel", meta: { headerStyle: { width: 158 } }, header: "月末七天销量", enableSorting: false, cell: ({ row }) => <SelectionSalesTag item={row.original.automaticSalesTag} /> },
    { id: "dataReadiness", meta: { headerStyle: { width: 200 } }, header: "参考与核算状态", enableSorting: false, cell: ({ row }) => <ProductDataReadiness readiness={row.original.dataReadiness} /> },
    { accessorKey: "updatedAt", meta: { headerStyle: { width: 113 } }, header: "最后更新", cell: ({ getValue }) => <span className="mono">{formatUpdatedAt(getValue())}</span> },
    { id: "suppliers", meta: { headerStyle: { width: 145 } }, header: "供应商与 1688 来源", enableSorting: false, cell: ({ row }) => <ProductSupplierCell product={row.original} /> },
  ], [allFilteredSelected, duplicateSkcCountByProductId, notify, salesStatusDefinitions, selectedProductIdSet, navigate]);

  const referenceColumns = useMemo(() => [{
    id: "referenceGroup", header: () => <ReferenceTableHeader />, enableSorting: false,
    cell: ({ row }) => <ReferenceGroupRows group={row.original}
      onOpenLedger={ledgerId => navigate(`/profit?ledger=${encodeURIComponent(ledgerId)}`)}
      onEdit={() => navigate(row.original.productId
        ? `/products/edit?product=${encodeURIComponent(row.original.productId)}${row.original.productStatus === "draft" ? "&edit=1" : ""}`
        : `/products/edit?skc=${encodeURIComponent(row.original.variants[0]?.platformSkcConflict ? "" : row.original.variants[0]?.platformSkc ?? "")}&sku=${encodeURIComponent(row.original.variants[0]?.platformSku ?? "")}`)}
    />,
  }], [navigate]);

  const exportProducts = async (products) => {
    const exportRows = Array.isArray(products) ? products : filteredProducts;
    setExporting(true);
    try {
      await exportWorkbook(exportRows.map((product) => ({
        商品ID: product.id,
        商品名称: product.name,
        平台SKC: product.platformSkc,
        平台SKU数量: product.skuCount,
        平台SKU: product.skus.map((sku) => sku.platformSku).join(", "),
        ERP仓库SKU映射: product.skuReferences.map((sku) => `${sku.platformSku || "未填写SKU"}=${sku.warehouseSku || "待映射"}`).join("；"),
        供应商名称: (product.supplierProfiles ?? []).map(supplier => supplier.supplierName).filter(Boolean).join("；"),
        SKU参考成本明细: product.skuReferences.map((sku) => sku.unitCost == null ? `${sku.platformSku || "未填写SKU"}=待补` : `${sku.platformSku || "未填写SKU"}=${sku.unitCost}（${catalogSourceLabels[sku.source] ?? "参考"}）`).join("；"),
        SKU参考成本覆盖: `${product.referenceCostCoverage?.coveredSkuCount ?? 0}/${product.referenceCostCoverage?.totalSkuCount ?? product.skuCount ?? 0}`,
        售价: product.salePrice ?? "",
        币种: "CNY",
        店铺: product.store,
        ERP采购数据: productDataStatusLabel("purchase", product.dataReadiness?.purchase.status),
        参考利润数据: productDataStatusLabel("referenceProfit", product.dataReadiness?.referenceProfit.status),
        SKU参考单件利润: product.skuReferences.map(sku => `${sku.platformSku}=${sku.referenceUnitProfit ?? "待成本/售价"}`).join("；"),
        历史盘点: productDataStatusLabel("profit", product.dataReadiness?.profit.status),
        仓库SKU映射: productDataStatusLabel("warehouseMapping", product.dataReadiness?.warehouseMapping.status),
        数据状态: statusLabel[product.status] ?? product.status,
        状态: salesStatusLabel(resolveProductStatus(product, salesStatusDefinitions).statusId),
        重复SKC档案数: duplicateSkcCountByProductId.get(product.id) ?? 1,
        供应商数量: product.supplierCount,
        七天销量标签: product.automaticSalesTag?.label ?? "",
        七天统计区间: product.automaticSalesTag?.rangeLabel ?? "",
        七天销量: product.automaticSalesTag?.quantityExact ?? "",
        最后更新: product.updatedAt,
      })), "product-library.xlsx", "商品库");
      notify(`已导出 ${exportRows.length} 条商品记录。`);
    } catch (error) {
      notify(`导出失败：${error.message}`, "error");
    } finally {
      setExporting(false);
    }
  };

  const confirmBulkStatusUpdate = async () => {
    if (updatingBulkStatus) return;
    setUpdatingBulkStatus(true);
    try {
      const updated = await bulkUpdateProductCatalogSalesStatus({
        productIds: selectedProductIds,
        salesStatus: bulkStatus,
      });
      notify(`已将 ${updated.length} 条商品更新为“${salesStatusLabel(bulkStatus)}”。`, "success");
      setSelectedProductIds([]);
      setBulkStatus("");
      setBulkConfirmOpen(false);
    } catch (error) {
      notify(`批量更新失败：${error.message}`, "error");
    } finally {
      setUpdatingBulkStatus(false);
    }
  };

  const exportReferences = async () => {
    setExporting(true);
    try {
      await exportWorkbook(filteredReferences.map((row) => ({
        平台SKU: row.platformSku,
        平台SKC: row.platformSkc,
        商品档案: row.productName,
        当前参考成本: row.referenceUnitCost ?? "缺失",
        登记售价: row.catalogSalePrice ?? "缺失",
        售价来源: ({ procurement:"代采结算价", ledger:"台账", catalog:"档案" })[row.catalogPriceSource] ?? "",
        参考成本来源: referenceSourceLabels[row.referenceKind] ?? "缺失",
        参考成本事实ID: row.referenceCostId ?? "",
        参考来源账本: row.referenceLedgerId ?? "",
        参考来源店铺: row.referenceStore ?? "",
        参考来源月份: row.referencePeriod ?? "",
        参考审批ID: row.referenceApprovalId ?? "",
        人工确认说明: row.referenceKind === "manual_confirmed" ? row.referenceNote ?? "" : "",
        人工确认人: row.referenceKind === "manual_confirmed" ? row.referenceConfirmedBy ?? "" : "",
        参考更新时间: row.referenceUpdatedAt ?? "",
        参考币种: row.referenceCurrency ?? "CNY",
        最近盘点月: row.latestPeriod ?? "",
        最近月销量: row.latestQuantity,
        最近月销售额: row.latestRevenue,
        最近月实际利润: row.latestProfit ?? "",
        最近月利润率: row.latestProfitRate ?? "",
        近三月销量: row.recentQuantity,
        近三月销售额: row.recentRevenue,
        近三月利润: row.recentProfit,
        单件参考利润: row.referenceUnitProfit ?? "",
        参考利润率: row.referenceProfitRate ?? "",
        七天销量标签: row.automaticSalesTag?.label ?? "",
        七天统计区间: row.automaticSalesTag?.rangeLabel ?? "",
        七天销量: row.automaticSalesTag?.quantityExact ?? "",
      })), "selection-reference.xlsx", "选品参考");
      notify(`已导出 ${filteredReferences.length} 条选品参考记录。`);
    } catch (error) {
      notify(`导出失败：${error.message}`, "error");
    } finally {
      setExporting(false);
    }
  };

  const updateStatusDraft = (statusId, changes) => {
    setStatusDraft((current) => current.map((statusItem) => statusItem.id === statusId ? { ...statusItem, ...changes } : statusItem));
  };

  const archiveStatusDraft = (statusId) => {
    setStatusDraft((current) => current.map((statusItem) => statusItem.id === statusId ? { ...statusItem, archivedAt: new Date().toISOString() } : statusItem));
  };

  const addCustomStatus = () => {
    try {
      const created = createCustomSelectionStatus({ label: newStatusLabel, tone: newStatusTone, sortOrder: (statusDraft.at(-1)?.sortOrder ?? 0) + 10 });
      setStatusDraft((current) => [...current, created]);
      setNewStatusLabel("");
      setNewStatusTone("neutral");
    } catch (error) {
      notify(error.message, "error");
    }
  };

  const saveStatusDefinitions = async () => {
    setSavingStatusDefinitions(true);
    try {
      await saveSelectionStatusDefinitions({ definitions: statusDraft });
      setStatusManagerOpen(false);
      notify("销售状态配置已保存。", "success");
    } catch (error) {
      notify(`保存状态配置失败：${error.message}`, "error");
    } finally {
      setSavingStatusDefinitions(false);
    }
  };

  const openMergeManager = () => {
    setMergeSkc("");
    setMergePrimaryId("");
    setMergePreview(null);
    setMergeConfirmOpen(false);
    setMergeManagerOpen(true);
  };

  const closeMergeManager = () => {
    if (mergingSkcRecords) return;
    setMergeManagerOpen(false);
    setMergeConfirmOpen(false);
    setMergePreview(null);
  };

  const selectMergeSkc = (nextSkc) => {
    setMergeSkc(nextSkc);
    setMergePrimaryId("");
    setMergePreview(null);
  };

  const selectMergePrimary = (productId) => {
    setMergePrimaryId(productId);
    setMergePreview(null);
  };

  const requestMergePreview = async () => {
    if (!mergePrimaryId || !mergeSourceIds.length) {
      notify("请先选择一个需要保留的主商品档案。", "error");
      return;
    }
    try {
      setMergePreview(await previewProductSkcMerge({ primaryProductId: mergePrimaryId, sourceProductIds: mergeSourceIds }));
    } catch (error) {
      notify(`无法生成合并预览：${error.message}`, "error");
    }
  };

  const confirmSkcMerge = async () => {
    if (!mergePreview) return;
    setMergingSkcRecords(true);
    try {
      const result = await mergeProductSkcRecords({ primaryProductId: mergePreview.primaryProductId, sourceProductIds: mergeSourceIds });
      closeMergeManager();
      notify(`已将 ${result.mergedSourceCount} 份重复档案合并到主商品档案。`, "success");
      navigate(`/products/edit?product=${encodeURIComponent(result.product.id)}`);
    } catch (error) {
      notify(`合并失败：${error.message}`, "error");
    } finally {
      setMergingSkcRecords(false);
    }
  };

  const salesLabelFilter = <select className="select-input" aria-label="按七天销量筛选" value={salesLabel} onChange={event => setSalesLabel(event.target.value)}><option value="all">全部销量标签</option>{SELECTION_SALES_LABELS.map(label => <option value={label} key={label}>{label}</option>)}</select>;
  const readyReferenceCount = groupedReferences.filter(group => group.prestorageReadiness?.ready).length;
  const missingReferenceCostCount = filteredReferences.filter(row => row.referenceUnitCost == null).length;

  const commonActiveFilters = [
    query.trim() && { key: "query", label: `搜索：${query.trim()}`, clear: () => setQuery("") },
    store !== "all" && { key: "store", label: `店铺：${store}`, clear: () => setStore("all") },
    supplierNumber.trim() && { key: "supplier", label: `供方货号：${supplierNumber.trim()}`, clear: () => setSupplierNumber("") },
    salesLabel !== "all" && { key: "sales", label: `七天销量：${salesLabel}`, clear: () => setSalesLabel("all") },
  ].filter(Boolean);
  const officialActiveFilters = [...commonActiveFilters,
    status !== "all" && { key: "status", label: `状态：${salesStatusLabel(status)}`, clear: () => setStatus("all") },
    recordStatus !== "all" && { key: "record", label: `档案：${({ active: "正式档案", draft: "草稿资料", inactive: "停用资料" })[recordStatus] ?? recordStatus}`, clear: () => setRecordStatus("all") },
    dataStatus !== "all" && { key: "data", label: `经营数据：${({missing_purchase:"ERP 采购未覆盖",missing_reference_profit:"参考利润待补",missing_profit:"历史盘点未覆盖",missing_mapping:"仓库 SKU 待映射",erp_complete:"ERP 采购已覆盖",reference_profit_complete:"参考利润可用",profit_complete:"历史盘点已覆盖",mapping_complete:"仓库 SKU 已映射"})[dataStatus] ?? dataStatus}`, clear: () => setDataStatus("all") },
    missingOnly && { key: "missing", label: "资料/参考待补", clear: () => setMissingOnly(false) },
    duplicatesOnly && { key: "duplicates", label: "重复 SKC", clear: () => setDuplicatesOnly(false) },
  ].filter(Boolean);
  const referenceActiveFilters = [...commonActiveFilters,
    gap && { key:"gap", label:`待补：${gap}`, clear:() => setGap("") },
    referenceSource !== "all" && { key: "source", label: `成本：${referenceSourceLabels[referenceSource] ?? referenceSource}`, clear: () => setReferenceSource("all") },
    negativeOnly && { key: "negative", label: "只看负利润", clear: () => setNegativeOnly(false) },
  ].filter(Boolean);
  const resetOfficialFilters = () => { setQuery(""); setSupplierNumber(""); setStore("all"); setStatus("all"); setRecordStatus("all"); setDataStatus("all"); setSalesLabel("all"); setMissingOnly(false); setDuplicatesOnly(false); };
  const resetReferenceFilters = () => { setGap(""); setQuery(""); setStore("all"); setSupplierNumber(""); setReferenceSource("all"); setNegativeOnly(false); setSalesLabel("all"); };
  const visibleProductColumns = useMemo(() => columnView === "all" ? productColumns : productColumns.filter(column => COMPACT_COLUMN_IDS.has(column.id ?? column.accessorKey)), [columnView, productColumns]);

  const pageTitle = view === "reference" ? "预存区" : view === "pending" ? "历史采集资料" : "商品资料";
  const pageDescription = view === "reference"
    ? "按款补齐商品名称、规格和来源。资料齐全后自动进入商品库。"
    : view === "pending"
      ? "整理旧采集资料，补齐后确认入库。新商品请直接新建，或从预存区补齐。"
      : "参考利润用于选品。历史盘点取自月度报告，暂无报告时仍可维护商品资料。";

  return (
    <AppShell pageClass={`product-library-page ${view === "pending" ? "pending-view" : ""}`}>
      <PageHeader
        title={pageTitle}
        description={pageDescription}
        actions={view === "reference" ? (
          <><Button icon={Download} loading={exporting} disabled={exporting || filteredReferences.length === 0} onClick={exportReferences}>导出参考</Button><Button icon={WalletCards} onClick={() => navigate("/ledger")}>月度账本</Button></>
        ) : view === "official" ? (
          <><Button variant="ghost" icon={WalletCards} onClick={() => navigate("/profit")}>核对月度利润</Button><Button icon={Download} loading={exporting} disabled={exporting || filteredProducts.length === 0} onClick={exportProducts}>导出</Button><Button variant="primary" icon={Plus} onClick={() => navigate("/products/edit")}>新建商品</Button></>
        ) : null}
      />

      <div className="product-library-navigation">
        <div className="section-tabs product-view-tabs" role="tablist" aria-label="商品管理视图">
          <button role="tab" aria-selected={view === "official"} className={view === "official" ? "active" : ""} onClick={() => changeView("official")}><CheckCircle2 size={17} /><span>商品库</span><small>{catalogState.status === "ready" ? catalogProducts.length : catalogState.status === "loading" ? headers?.length ?? "—" : "—"} 份</small></button>
          <button role="tab" aria-selected={view === "reference"} className={view === "reference" ? "active" : ""} onClick={() => changeView("reference")}><BarChart3 size={17} /><span>预存区</span><small>{referenceRead.status === "ready" && catalogState.status === "ready" ? pendingGroupCount : "—"} 组</small></button>
          {pendingCount > 0 || view === "pending" ? <button role="tab" aria-selected={view === "pending"} className={view === "pending" ? "active" : ""} onClick={() => changeView("pending")}><Inbox size={17} /><span>历史采集</span><small>{captureRead.status === "ready" ? pendingCount : "—"}</small></button> : null}
        </div>
        <ProductCollectionTools key={workspaceId} workspaceId={workspaceId} requestedTask={params.get('collection') === '1' ? params.get('task') ?? '' : ''}
          prestorageGroups={view === 'reference' && referenceRead.status === 'ready' && catalogState.status === 'ready' ? groupedReferences : undefined}
          filterPending={query !== deferredQuery || supplierNumber !== deferredSupplierNumber}
          focusCollection={params.get('collection') === '1'} onSelectTask={id => setSearchParams(previous => {
            const next = new URLSearchParams(previous);
            next.set('collection', '1'); next.set('task', id);
            return next;
          }, { replace: true, preventScrollReset: true })} />
      </div>

      {view === "reference" ? (
        <>
          <Panel className="prestorage-flow">
            {referenceRead.status === "ready" && (gaps.size > 0 || gap) ?
              <div className="prestorage-gaps" role="group" aria-label="按待补资料筛选">
                <span title="同款有多项待补时，每项各计一次">按缺项筛选</span>
                <button type="button" aria-pressed={!gap} onClick={() => setGap("")}>全部 <b>{matchingGroups.length}</b></button>
                {[...gaps].map(([label, count]) =>
                  <button key={label} type="button" aria-pressed={gap === label}
                    onClick={() => setGap(gap === label ? "" : label)}>{label} <b>{count}</b></button>)}
              </div> : <p>草稿保存在本机，资料不全也可核算。可按需分次补齐。</p>}
            <Button variant="ghost" icon={RefreshCw} loading={checkingPrestorage} disabled={referenceRead.status !== "ready" || checkingPrestorage || !pendingGroupCount} onClick={recheckPrestorage}>重新检查</Button>
          </Panel>
          <div className="reference-summary" aria-label="预存参考摘要">
            <span><small><Inbox size={16} aria-hidden="true" />当前待补商品</small><strong>{referenceRead.status === "ready" ? groupedReferences.length : "—"}</strong></span>
            <span><small><Boxes size={16} aria-hidden="true" />平台 SKU</small><strong>{referenceRead.status === "ready" ? filteredReferences.length : "—"}</strong></span>
            <span className="is-ready"><small><CheckCircle2 size={16} aria-hidden="true" />资料已齐全</small><strong>{referenceRead.status === "ready" ? readyReferenceCount : "—"}</strong></span>
            <span className={missingReferenceCostCount > 0 ? "danger" : undefined}><small><AlertCircle size={16} aria-hidden="true" />缺参考成本 SKU</small><strong>{referenceRead.status === "ready" ? missingReferenceCostCount : "—"}</strong></span>
          </div>
          <LibraryFilterBar key="reference-filters"
            search={<SelectionDomainSearch value={query} onChange={setQuery} label="搜索预存资料" />}
            common={<LibraryFilterField label="店铺"><select className="select-input" aria-label="参考来源店铺" value={store} onChange={event => setStore(event.target.value)}><option value="all">全部店铺</option>{[...new Set([...pendingReferences.flatMap(row => row.storeNames ?? []), ...prestorageProducts.map(product => product.store)].filter(Boolean))].sort().map(name => <option key={name} value={name}>{name}</option>)}</select></LibraryFilterField>}
            advancedCount={[supplierNumber.trim(), referenceSource !== "all", salesLabel !== "all", negativeOnly].filter(Boolean).length}
            advanced={<><LibraryFilterField label="供方货号"><input className="text-input" aria-label="按供方货号筛选" placeholder="输入供方货号" value={supplierNumber} onChange={event => setSupplierNumber(event.target.value)} /></LibraryFilterField><LibraryFilterField label="参考成本来源"><select className="select-input" aria-label="按参考成本来源筛选" value={referenceSource} onChange={(event) => setReferenceSource(event.target.value)}>
                <option value="all">全部成本来源</option>{Object.entries(referenceSourceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></LibraryFilterField><LibraryFilterField label="月末七天销量">{salesLabelFilter}</LibraryFilterField><button aria-pressed={negativeOnly} className={`filter-chip ${negativeOnly ? "active" : ""}`} onClick={() => setNegativeOnly(value => !value)}><AlertCircle size={17} />只看负利润</button></>}
            activeFilters={referenceActiveFilters} onClear={resetReferenceFilters}
            actions={<Button id="continuous-catalog-start" variant="primary" icon={Plus} disabled={referenceRead.status !== "ready" || catalogState.status !== "ready" || !groupedReferences.length} onClick={startContinuousCatalog}>连续补齐</Button>}
            result={referenceRead.status === "ready" ? `匹配 ${groupedReferences.length} / ${pendingGroupCount} 个商品 · ${filteredReferences.length} 个 SKU` : "尚未取得预存资料"}
          />
          <Panel className="product-table-panel">
            {referenceRead.status !== "ready" || catalogState.status !== "ready" ? <SelectionReadState read={referenceRead.status !== "ready" ? referenceRead : catalogState} label="预存区" /> : pendingGroupCount ? (
              <DataTable
                className="selection-reference-table"
                stickyHeader
                scrollLabel="预存资料表格，可横向滚动，纵向随页面浏览"
                ref={tableRef}
                initialViewState={savedView?.table}
                dataReady={referenceSnapshot !== undefined}
                paginationResetKey={JSON.stringify([query, referenceSource, negativeOnly, salesLabel, store, supplierNumber, gap])}
                columns={referenceColumns}
                data={groupedReferences}
                getRowId={(row) => row.id}
                emptyState="没有符合当前筛选条件的预存资料，可清空筛选。"
              />
            ) : <EmptyState icon={CheckCircle2} title="暂无待补齐的预存资料" description="已建档商品与参考记录在商品库保留，可继续维护资料和新增 SKU。" action={<Button variant="primary" onClick={() => changeView("official")}>查看商品库</Button>} />}
          </Panel>
        </>
      ) : view === "official" ? (
        <>
          <LibraryFilterBar key="official-filters"
            search={<SelectionDomainSearch value={query} onChange={setQuery} label="搜索商品档案" />}
            common={<><LibraryFilterField label="店铺"><select className="select-input" aria-label="按店铺筛选" value={store} onChange={(event) => setStore(event.target.value)}>
                <option value="all">全部店铺</option>{store !== "all" && !catalogProducts.some(product => product.catalogStoreNames.includes(store)) ? <option value={store}>{store}</option> : null}{[...new Set(catalogProducts.flatMap(product => product.catalogStoreNames))].sort().map((storeName) => <option value={storeName} key={storeName}>{storeName}</option>)}
              </select></LibraryFilterField><LibraryFilterField label="销售状态"><select className="select-input" aria-label="按商品状态筛选" value={status} onChange={(event) => setStatus(event.target.value)}>
                <option value="all">全部状态</option>{status !== "all" && !salesStatusDefinitions.some(item => item.id === status) ? <option value={status}>当前选中状态（等待读取）</option> : null}{salesStatusDefinitions.map((statusItem) => <option value={statusItem.id} key={statusItem.id}>{statusItem.label}{statusItem.archivedAt ? "（已归档）" : ""}</option>)}
              </select></LibraryFilterField></>}
            advancedCount={[supplierNumber.trim(), recordStatus !== "all", salesLabel !== "all", dataStatus !== "all", missingOnly, duplicatesOnly].filter(Boolean).length}
            advanced={<>
              <LibraryFilterField label="供方货号"><input className="text-input" aria-label="按供方货号筛选" placeholder="输入供方货号" value={supplierNumber} onChange={event => setSupplierNumber(event.target.value)} /></LibraryFilterField>
              <LibraryFilterField label="档案类型"><select className="select-input" aria-label="按档案类型筛选" value={recordStatus} onChange={event => setRecordStatus(event.target.value)}><option value="all">全部档案</option><option value="active">正式档案</option><option value="draft">草稿资料</option><option value="inactive">停用资料</option></select></LibraryFilterField>
              <LibraryFilterField label="月末七天销量">{salesLabelFilter}</LibraryFilterField>
              <LibraryFilterField label="参考与核算状态"><select className="select-input" aria-label="按经营数据筛选" value={dataStatus} onChange={(event) => setDataStatus(event.target.value)}>
                <option value="all">全部参考与核算状态</option><option value="missing_purchase">ERP 采购未覆盖</option><option value="missing_reference_profit">参考利润待补</option><option value="missing_profit">历史盘点未覆盖</option><option value="missing_mapping">仓库 SKU 待映射</option><option value="erp_complete">ERP 采购已覆盖</option><option value="reference_profit_complete">参考利润可用</option><option value="profit_complete">历史盘点已覆盖</option><option value="mapping_complete">仓库 SKU 已映射</option>
              </select></LibraryFilterField>
              <button aria-pressed={missingOnly} className={`filter-chip ${missingOnly ? "active" : ""}`} onClick={() => setMissingOnly(value => !value)}><AlertCircle size={17} />资料/参考待补（{catalogState.status === "ready" ? missingProductCount : "—"}）</button>
              {duplicateSkcGroups.length ? <button aria-pressed={duplicatesOnly} className={`filter-chip ${duplicatesOnly ? "active" : ""}`} onClick={() => setDuplicatesOnly(value => !value)}><Copy size={17} />重复 SKC（{duplicateSkcGroups.length}）</button> : null}
            </>}
            activeFilters={officialActiveFilters} onClear={resetOfficialFilters}
            result={catalogState.status === "ready" ? `匹配 ${filteredProducts.length} / ${catalogProducts.length} 条` : visibleHeaders ? `${visibleHeaders.length} 件商品档案可打开，正在读取参考成本与销量` : "正在读取商品档案"}
            tools={<><div className="segmented-control library-column-switch" role="group" aria-label="商品表格字段"><button aria-pressed={columnView === "compact"} onClick={() => setColumnView("compact")}>常用列</button><button aria-pressed={columnView === "all"} onClick={() => setColumnView("all")}>全部字段</button></div><label className="sort-control">排序<select value={productSort} onChange={event => setProductSort(event.target.value)}><option value="updated">最后更新</option><option value="coverage">成本覆盖情况</option><option value="lowestCost">最低 SKU 参考成本</option><option value="name">商品名称</option></select></label><Button variant="ghost" icon={Settings2} disabled={statusRead.status !== "ready"} onClick={() => setStatusManagerOpen(true)}>管理状态</Button>{duplicateSkcGroups.length ? <Button variant="ghost" icon={GitMerge} onClick={openMergeManager}>整理重复 SKC</Button> : null}</>}
          />
          <Panel className="product-table-panel">
            {selectedProductIds.length ? (
              <div className="product-bulk-toolbar" role="status">
                <span><strong>{selectedProductIds.length}</strong> 条已选</span>
                <div className="product-bulk-actions">
                  <label className="bulk-status-select">批量状态
                    <select value={bulkStatus} onChange={(event) => setBulkStatus(event.target.value)}>
                      <option value="">选择状态</option>
                      {activeSalesStatuses.map((statusItem) => <option key={statusItem.id} value={statusItem.id}>{statusItem.label}</option>)}
                    </select>
                  </label>
                  <Button icon={Tag} disabled={!bulkStatus} onClick={() => setBulkConfirmOpen(true)}>更新状态</Button>
                  <Button icon={Download} variant="ghost" loading={exporting} disabled={exporting} onClick={() => exportProducts(filteredProducts.filter((product) => selectedProductIdSet.has(product.id)))}>导出已选</Button>
                  <Button variant="ghost" onClick={() => setSelectedProductIds([])}>取消选择</Button>
                </div>
              </div>
            ) : null}
            {catalogState.status !== "ready" && !visibleHeaders ? <SelectionReadState read={catalogState} label="商品档案" /> : <DataTable
              className={visibleHeaders ? "catalog-opening-table" : columnView === "all" ? "product-table product-table-all" : "product-table product-table-compact"}
              stickyHeader
              scrollLabel="商品档案表格，可横向滚动，纵向随页面浏览"
              ref={tableRef}
              initialViewState={savedView?.table}
              dataReady={catalogSnapshot !== undefined || Boolean(visibleHeaders)}
              paginationResetKey={JSON.stringify([deferredQuery, store, status, recordStatus, salesLabel, dataStatus, missingOnly, duplicatesOnly, productSort, deferredSupplierNumber])}
              columns={visibleHeaders ? catalogHeaderColumns : visibleProductColumns}
              RowGroup={visibleHeaders ? undefined : ProductCatalogRows}
              data={visibleHeaders ?? tableProducts}
              getRowId={catalogRowId}
              getRowProps={catalogRowProps}
              emptyState={catalogProducts.length === 0
                ? "还没有商品档案。新建商品，或先在预存区、历史采集中补齐资料。"
                : "没有符合当前筛选条件的商品，请清除部分筛选条件。"}
            />}
          </Panel>
        </>
      ) : <CaptureQueueView captureRead={captureRead} query={query} onQueryChange={setQuery} filter={queueFilter} onFilterChange={setQueueFilter} onOpenEditor={navigate} initialScrollY={savedView?.windowScrollY} />}
      <Modal
        open={bulkConfirmOpen}
        size="small"
        title="确认批量更新商品状态"
        description={`将 ${selectedProductIds.length} 条商品更新为“${salesStatusLabel(bulkStatus)}”。此操作会写入商品操作记录。`}
        onClose={() => setBulkConfirmOpen(false)}
        footer={<><Button variant="ghost" onClick={() => setBulkConfirmOpen(false)}>取消</Button><Button variant="primary" loading={updatingBulkStatus} onClick={confirmBulkStatusUpdate}>确认更新</Button></>}
      />
      <Modal
        open={statusManagerOpen}
        className="status-manager-modal"
        title="管理商品状态"
        description="状态可用于筛选、批量更新和商品档案。系统预置状态可以改名或调整颜色；自定义状态可归档，已使用的历史状态会保留在商品记录中。"
        onClose={() => setStatusManagerOpen(false)}
        footer={<><Button variant="ghost" onClick={() => setStatusManagerOpen(false)}>取消</Button><Button variant="primary" loading={savingStatusDefinitions} disabled={savingStatusDefinitions} onClick={saveStatusDefinitions}>保存状态</Button></>}
      >
        <div className="status-manager-list">
          {statusDraft.map((statusItem) => <div className={`status-manager-row ${statusItem.archivedAt ? "archived" : ""}`} key={statusItem.id}>
            <input className="text-input" aria-label={`${statusItem.label} 状态名称`} value={statusItem.label} disabled={Boolean(statusItem.archivedAt)} onChange={(event) => updateStatusDraft(statusItem.id, { label: event.target.value })} />
            <select className="select-input" aria-label={`${statusItem.label} 状态颜色`} value={statusItem.tone} disabled={Boolean(statusItem.archivedAt)} onChange={(event) => updateStatusDraft(statusItem.id, { tone: event.target.value })}>
              <option value="neutral">灰色</option><option value="info">蓝色</option><option value="success">绿色</option><option value="warning">黄色</option><option value="danger">红色</option>
            </select>

            {!statusItem.isSystem && !statusItem.archivedAt ? <Button variant="ghost" icon={Trash2} onClick={() => archiveStatusDraft(statusItem.id)}>归档</Button> : <span className="status-manager-kind">{statusItem.archivedAt ? "已归档" : "系统"}</span>}
          </div>)}
        </div>
        <div className="status-manager-add">
          <input className="text-input" aria-label="新商品状态名称" value={newStatusLabel} onChange={(event) => setNewStatusLabel(event.target.value)} placeholder="新增状态名称" />
          <select className="select-input" aria-label="新商品状态颜色" value={newStatusTone} onChange={(event) => setNewStatusTone(event.target.value)}><option value="neutral">灰色</option><option value="info">蓝色</option><option value="success">绿色</option><option value="warning">黄色</option><option value="danger">红色</option></select>
          <Button icon={Plus} disabled={!newStatusLabel.trim()} onClick={addCustomStatus}>新增状态</Button>
        </div>
      </Modal>
      <Modal
        open={mergeManagerOpen}
        className="skc-merge-modal"
        title="整理重复 SKC 档案"
        description="此工具不会自动合并。请先选择同一平台 SKC 下需要保留的主档案，其余档案的 SKU、供应商报价和人工确认成本将转入主档。已导出的历史报告保留。"
        onClose={closeMergeManager}
        footer={<><Button variant="ghost" disabled={mergingSkcRecords} onClick={closeMergeManager}>取消</Button><Button icon={GitMerge} disabled={!mergePrimaryId || !mergeSourceIds.length || mergingSkcRecords} onClick={requestMergePreview}>查看合并预览</Button>{mergePreview ? <Button variant="primary" icon={GitMerge} disabled={mergingSkcRecords} onClick={() => setMergeConfirmOpen(true)}>发起合并</Button> : null}</>}
      >
        <div className="skc-merge-form">
          <label>重复平台 SKC
            <select className="select-input" aria-label="选择重复平台 SKC" value={mergeSkc} onChange={(event) => selectMergeSkc(event.target.value)}>
              <option value="">请选择要整理的 SKC</option>
              {duplicateSkcGroups.map((group) => {
                const skc = canonicalPlatformSkc(group[0]?.platformSkc);
                return <option value={skc} key={skc}>{group[0]?.platformSkc} · {group.length} 份档案</option>;
              })}
            </select>
          </label>
          {selectedMergeGroup.length ? <div className="skc-merge-choice" role="radiogroup" aria-label="选择需要保留的主商品档案">
            <span className="skc-merge-choice-label">保留为主档</span>
            {selectedMergeGroup.map((product) => <label className={`skc-merge-product ${mergePrimaryId === product.id ? "selected" : ""}`} key={product.id}>
              <input type="radio" name="merge-primary-product" value={product.id} checked={mergePrimaryId === product.id} onChange={() => selectMergePrimary(product.id)} />
              <span><strong>{product.name || "未命名商品"}</strong><small>{product.store || "未分配店铺"} · 最后更新 {formatUpdatedAt(product.updatedAt)}</small></span>
              <span className="skc-merge-product-meta">{product.skuCount} SKU · {product.supplierCount} 供应商</span>
            </label>)}
          </div> : null}
          {mergePreview ? <div className="skc-merge-preview" aria-live="polite">
            <div><small>主商品档案</small><strong>{mergePreview.primaryName || "未命名商品"}</strong></div>
            <div><small>转入平台 SKU</small><strong>{mergePreview.movedSkuCount}</strong></div>
            <div><small>有效报价 / 历史报价</small><strong>{mergePreview.movedSupplierOfferCount} / {mergePreview.retainedSupplierOfferHistoryCount}</strong></div>
            <div><small>转入人工成本</small><strong>{mergePreview.movedManualCostCount}</strong></div>
            <p><AlertCircle size={15} />将合并 {mergePreview.sourceProducts.map((product) => product.name || "未命名商品").join("、")}。标签会去重，备注会合并保留。</p>
          </div> : null}
        </div>
      </Modal>
      <Modal
        open={mergeConfirmOpen}
        size="small"
        title="确认合并重复 SKC"
        description={`确认将 ${mergePreview?.sourceProducts.length ?? 0} 份来源档案并入“${mergePreview?.primaryName ?? "主商品档案"}”？来源商品档案会从商品库移除，但供应商报价历史和人工成本会保留并转入主档。`}
        tone="danger"
        onClose={() => !mergingSkcRecords && setMergeConfirmOpen(false)}
        footer={<><Button variant="ghost" disabled={mergingSkcRecords} onClick={() => setMergeConfirmOpen(false)}>返回检查</Button><Button variant="primary" icon={GitMerge} loading={mergingSkcRecords} onClick={confirmSkcMerge}>确认合并</Button></>}
      />
    </AppShell>
  );
}
