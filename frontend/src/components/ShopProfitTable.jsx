import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { groupedCurrency, displayMoneyToCents } from '../domain/profitAmounts';
import { shopProfitRate } from '../domain/shopProfitBreakdown';

function ProfitRow({section, label=section.label, showFinancial}) {
  return <tr className={'shop-profit-'+section.kind}>
    <th scope="row">{label}</th>
    <td>{groupedCurrency(section.revenueExact)}</td>
    <td>{section.profitExact == null ? '待补成本' : groupedCurrency(section.profitExact)}</td>
    <td>{shopProfitRate(section.profitExact,section.revenueExact)}</td>
    {showFinancial && <>
      <td>{section.deductionExact == null ? '扣款待齐' : section.financialProfitExact == null ? '待补成本' : groupedCurrency(displayMoneyToCents(section.financialProfitExact))}</td>
      <td>{shopProfitRate(section.financialProfitExact,section.revenueExact)}</td>
    </>}
  </tr>;
}

function StoreGroup({group, showFinancial, initiallyExpanded}) {
  const [expanded,setExpanded] = useState(initiallyExpanded);
  const detailsId = useId();
  if (!group.hasProcurement) return <tbody className="shop-profit-group">
    <ProfitRow section={group.total} showFinancial={showFinancial}/>
  </tbody>;

  const toggle = <button type="button" className="shop-profit-toggle" aria-expanded={expanded} aria-controls={detailsId}
    onClick={() => setExpanded(value => !value)}>
    <ChevronRight size={15} aria-hidden="true"/>{group.total.label}
  </button>;
  return <>
    <tbody className="shop-profit-group"><ProfitRow section={group.total} label={toggle} showFinancial={showFinancial}/></tbody>
    <tbody id={detailsId} className="shop-profit-details" hidden={!expanded}>
      {group.sections.map(section => <ProfitRow key={section.kind} section={section} showFinancial={showFinancial}
        label={section.kind === 'main' ? group.store+' 主店' : section.label}/>)}
    </tbody>
  </>;
}

export default function ShopProfitTable({groups, showFinancial=false, profitLabel='未扣款利润', initiallyExpanded=false}) {
  return <div className="report-preview-rows shop-profit-table"><table aria-label="店铺利润率">
    <thead><tr>{['核算范围','销售额',profitLabel,profitLabel+'率',...(showFinancial ? ['扣后利润','扣后利润率'] : [])].map(label =>
      <th key={label} scope="col">{label}</th>)}</tr></thead>
    {groups.map(group => <StoreGroup key={group.store} group={group} showFinancial={showFinancial} initiallyExpanded={initiallyExpanded}/>)}
  </table></div>;
}
