import { AlertCircle, Pencil } from "lucide-react";
import { Badge, Button } from "../components/UI";
import SelectionSalesTag from "../components/SelectionSalesTag";
import ReferenceIdentityEvidence from "../components/ReferenceIdentityEvidence";
import { money, percent } from "../lib/selectionFormat";
import { referenceSourceLabels } from "../domain/productSelectionDraft";

const columnLabels = ["平台 SKU / 属性", "当前参考成本", "最近盘点月", "近三月经营", "最近实际利润", "单件参考利润", "参考状态"];
const count = value => Number(value ?? 0).toLocaleString("zh-CN");
const dateFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
const shortDate = value => {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? dateFormat.format(date) : null;
};

export function ReferenceTableHeader() {
  return <><span className="visually-hidden">按平台 SKC 分组的预存资料与经营参考</span><div className="reference-column-headings" aria-hidden="true">{columnLabels.map(label => <span key={label}>{label}</span>)}</div></>;
}

function ReferenceCost({ variant }) {
  if (variant.referenceUnitCost == null) return <div className="reference-value-stack">
    <Badge tone="danger">缺失</Badge>
    <small>{({ incomplete:"采购凭证未齐", no_valid_purchase:"无有效采购", not_checked:"尚未查询采购", mapping_conflict:"商品映射待核对" })[variant.erpPurchaseState]}</small>
  </div>;
  return <div className="reference-value-stack">
    <strong className="mono reference-money">{money(variant.referenceUnitCost, variant.referenceKind !== "adopted_erp" && ["erp", "erp_reference"].includes(variant.authoritativeSource) ? 4 : 2)}</strong>
    <span title={variant.referenceNote ?? undefined}><Badge tone={variant.authoritativeSource === "erp" ? "success" : variant.authoritativeSource === "erp_reference" ? "info" : "neutral"}>{referenceSourceLabels[variant.referenceKind] ?? "参考"}</Badge></span>
    {variant.referenceKind === "adopted_erp" && <small>{variant.referenceStore} 店 · {variant.referencePeriod}</small>}
    {variant.referenceKind === "manual_confirmed" ? <small>{shortDate(variant.referenceUpdatedAt) ? `确认于 ${shortDate(variant.referenceUpdatedAt)}` : "已确认"}{variant.manualCostHistoryCount > 1 ? ` · ${variant.manualCostHistoryCount} 条记录` : ""}</small> : null}
  </div>;
}

function ReferenceStatus({ variant }) {
  if (variant.referenceUnitCost == null) return <Badge tone="danger"><AlertCircle size={12} aria-hidden="true" />缺参考成本</Badge>;
  if (variant.averageSalePrice == null) return <Badge>等待售价历史</Badge>;
  if (variant.hasNegativeProfit) return <Badge tone="danger"><AlertCircle size={12} aria-hidden="true" />出现负利润</Badge>;
  return <Badge tone="success">可用于选品参考</Badge>;
}

// A real row owns all values for one SKU, including identity provenance.
// Expanding its source details grows this same row across every value column.
export default function ReferenceGroupRows({ group, onEdit, onOpenLedger }) {
  const openLedger = variant => variant.latestLedgerId && onOpenLedger(variant.latestLedgerId);
  return <table className="reference-group-table" aria-label={`平台 SKC ${group.platformSkc} 经营参考`}>
    <caption><div className="reference-group-heading"><strong className="mono">{group.platformSkc}</strong><span>{group.skuCount} 个 SKU · {group.productName}</span><SelectionSalesTag item={group.automaticSalesTag} /><Button variant="ghost" icon={Pencil} onClick={event => { event.stopPropagation(); onEdit(); }}>{group.productStatus === 'draft' || !group.productId ? "补充资料" : "查看档案"}</Button></div>
      {group.onlyExcluded ? <div className="prestorage-readiness" role="status">全部规格已排除。如需恢复，请在补充资料中核对已排除规格。</div> : group.prestorageReadiness ? <div className="prestorage-readiness" role="status">{group.prestorageReadiness.ready ? <Badge tone="success">{group.autoPromote ? "资料齐全 · 等待流转" : "资料齐全 · 待保存"}</Badge> : <details><summary>待补齐：{group.prestorageReadiness.labels.join('、')}</summary><ul>{group.prestorageReadiness.missing.map(item => <li key={item.key}>{item.platformSku ? `${item.platformSku}：` : ''}{item.label}</li>)}</ul></details>}</div> : null}
    </caption>
    <colgroup>{columnLabels.map((label, index) => <col key={label} className={`reference-column-${index}`} />)}</colgroup>
    <thead className="visually-hidden"><tr>{columnLabels.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
    <tbody>{group.variants.map(variant => <tr key={variant.canonicalPlatformSku} data-platform-sku={variant.platformSku}
      tabIndex={variant.latestLedgerId ? 0 : undefined}
      onClick={event => { if (!event.target.closest("button, a, summary, details")) openLedger(variant); }}
      onKeyDown={event => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); openLedger(variant); } }}>
      <td className="reference-identity-cell"><div className="reference-sku-identity"><strong className="mono">{variant.platformSku}</strong><span title={variant.attribute}>{(variant.displayAttribute ?? variant.attribute) || (variant.attributeConflict ? "属性来源待核对" : "未提供属性")}</span><ReferenceIdentityEvidence variant={variant} /></div></td>
      <td className="reference-cost-cell"><ReferenceCost variant={variant} /></td>
      <td className="reference-period-cell">{variant.latestPeriod ? <div className="reference-value-stack"><button className="reference-period-link mono" type="button" disabled={!variant.latestLedgerId} onClick={() => openLedger(variant)} aria-label={`查看 ${variant.platformSku} ${variant.latestPeriod} 历史利润`}>{variant.latestPeriod}</button><small>销量 {count(variant.latestQuantity)}</small></div> : <span className="pending-text">暂无报表</span>}</td>
      <td className="reference-revenue-cell"><div className="reference-value-stack"><strong className="mono reference-money">{money(variant.recentRevenue)}</strong><small>{variant.recentMonthCount} 个月 · {count(variant.recentQuantity)} 件</small></div></td>
      <td className="reference-profit-cell">{variant.latestProfit == null ? <span className="pending-text">--</span> : <div className={`reference-value-stack ${variant.latestProfit < 0 ? "danger-text" : "success-text"}`}><strong className="mono reference-money">{money(variant.latestProfit)}</strong><small>利润率 {percent(variant.latestProfitRate)}</small></div>}</td>
      <td className="reference-unit-profit-cell">{variant.referenceUnitProfit == null ? <div className="reference-value-stack"><span className="pending-text">{variant.referenceUnitCost == null ? variant.averageSalePrice == null ? "待售价/参考成本" : "待参考成本" : "待售价"}</span>
        {variant.settlementPrice && <small>代采结算价 {money(variant.catalogSalePrice)}</small>}
        {variant.ledgerSalePrice?.reason === 'ambiguous_settlement' && variant.averageSalePrice == null && <small>代采多价待核</small>}</div> : <div className={`reference-value-stack ${variant.referenceUnitProfit < 0 ? "danger-text" : "success-text"}`}>
        <strong className="mono reference-money">{money(variant.referenceUnitProfit)}</strong>
        {(variant.referenceKind === "adopted_erp" || variant.settlementPrice) && variant.catalogSalePrice != null && <small>{variant.settlementPrice ? "代采结算价" : "售价"} {money(variant.catalogSalePrice)}</small>}
        <small>参考利润率 {percent(variant.referenceProfitRate)}</small>
      </div>}</td>
      <td className="reference-status-cell"><ReferenceStatus variant={variant} /></td>
    </tr>)}</tbody>
  </table>;
}
