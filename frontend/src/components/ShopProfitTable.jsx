import { groupedCurrency } from '../domain/profitAmounts';
import { shopProfitRate } from '../domain/shopProfitBreakdown';

export default function ShopProfitTable({groups, showFinancial=false, profitLabel='未扣款利润'}) {
  return <div className="report-preview-rows shop-profit-table"><table aria-label="店铺利润率">
    <thead><tr>{['核算范围','销售额',profitLabel,profitLabel+'率',...(showFinancial ? ['扣后利润','扣后利润率'] : [])].map(label =>
      <th key={label} scope="col">{label}</th>)}</tr></thead>
    {groups.map(group => <tbody key={group.store}>{(group.hasProcurement ? [...group.sections,group.total] : group.sections).map(section =>
      <tr key={section.kind} className={'shop-profit-'+section.kind}>
        <th scope="row">{section.kind === 'main' && group.hasProcurement ? group.store+' 主店' : section.label}</th>
        <td>{groupedCurrency(section.revenueExact)}</td>
        <td>{section.profitExact == null ? '待补成本' : groupedCurrency(section.profitExact)}</td>
        <td>{shopProfitRate(section.profitExact,section.revenueExact)}</td>
        {showFinancial && <><td>{section.deductionExact == null ? '扣款待齐' : section.financialProfitExact == null ? '待补成本' : groupedCurrency(section.financialProfitExact)}</td>
          <td>{shopProfitRate(section.financialProfitExact,section.revenueExact)}</td></>}
      </tr>)}</tbody>)}
  </table></div>;
}
