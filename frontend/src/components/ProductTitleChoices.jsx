import { erpProductTitle } from "../domain/erpProductTitles";
import { titleFromOptionLabels } from "../domain/catalogTitleVariants";

export default function ProductTitleChoices({ draft, prefill, labels, viewOnly, onChoose }) {
  const candidates = prefill?.titleCandidates ?? [];
  const common = candidates.length === 1 ? candidates[0] : null;
  const canChoose = !viewOnly && (!draft.name || !draft.fieldEdits?.name);
  const canAdoptCommon = canChoose && draft.name && common?.name !== draft.name
    && common?.platformSkus?.length > 1 && common.rawNames?.length > 1
    && common.rawNames.some(name => name === draft.name || erpProductTitle(name) === draft.name);
  const showChoices = canChoose && prefill?.needsTitleChoice && candidates.length > 0;
  const showEvidence = candidates.some(item => item.rawNames?.some(raw => raw !== item.name)) || candidates.length > 1;
  const fromSpecs = !viewOnly && !draft.name && !candidates.length && !prefill?.identityConflicts?.length
    && !prefill?.conflicts?.length && draft.platformSkc && draft.variants?.every(row => row.platformSku?.trim())
    && titleFromOptionLabels(labels);
  if (!canAdoptCommon && !showChoices && !showEvidence && !fromSpecs) return null;
  return <div className="catalog-title-options">
    {canAdoptCommon && <button type="button" className="inline-link" onClick={() => onChoose(common.name)}>采用共同名称「{common.name}」</button>}
    {fromSpecs && <button type="button" className="inline-link" onClick={() => onChoose(fromSpecs)}>用规格作名称「{fromSpecs}」</button>}
    {showChoices && <div className="title-candidates">
      <small>ERP 返回了不同商品名，请选择或填写。</small>
      {candidates.map(candidate => <button type="button" key={candidate.name}
        onClick={() => onChoose(candidate.name)} title={(candidate.rawNames ?? []).join("；")}>{candidate.name}</button>)}
    </div>}
    {showEvidence && <details className="catalog-title-evidence">
      <summary>查看 ERP 名称来源</summary>
      {candidates.map(candidate => <div key={candidate.name}>
        <strong>{candidate.name}</strong>
        {candidate.platformSkus?.length > 0 && <small>关联 SKU · {candidate.platformSkus.join("、")}</small>}
        {candidate.rawNames?.map(name => <span key={name}>{name}</span>)}
      </div>)}
    </details>}
  </div>;
}
