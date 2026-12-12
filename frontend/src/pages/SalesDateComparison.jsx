import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo } from 'react';
import { readWorkspaceSalesMonths } from '../data/repositories/salesAnalyticsRepository';
import { readSalesProfitAnalysis } from '../data/repositories/salesProfitAnalysisRepository';
import { withChartProfit } from '../domain/salesProfitAnalysis';
import { selectedDayScope } from '../domain/salesChartScope';
import { comparisonDates, compareSalesDates, trendAmount } from '../domain/salesDateComparison';

function Change({ label, date, result, metric }) {
  const { direction, previous, difference, rate, reason } = result;
  const verb = {up:'增加',down:'减少',flat:'持平'}[direction];
  return <div className="sales-change" data-direction={direction}>
    <span>{label}{date && <time dateTime={date}> {date.slice(5)}</time>}</span>
    {reason ? <strong className="sales-change-unavailable">{reason}</strong> : <>
      <strong>{verb}{direction !== 'flat' && (result.points ? ' ' + result.points + ' 个百分点' : ' ' + trendAmount(difference.replace(/^-/, ''),metric))}
        {direction !== 'flat' && rate && <small>（{rate}）</small>}</strong>
      <span>原值 {trendAmount(previous,metric)}</span>
    </>}
  </div>;
}

// The only potentially off-screen data is last month's ledger. Read it on
// selection, without expanding the chart's range or delaying the home screen.
export default function SalesDateComparison({ date, metric, workspaceId, store, months, calendar, keys, platformSkc }) {
  const targets = comparisonDates(date);
  const period = date.slice(0,7);
  const priorPeriod = targets.find(item => item.date && !item.date.startsWith(period))?.date.slice(0,7);
  const current = months.find(month => month.period === period);
  const prior = priorPeriod && months.find(month => month.period === priorPeriod);
  const slot = !prior && priorPeriod ? calendar.find(month => month.period === priorPeriod) : null;
  const ledgerId = slot && !slot.missingLedger ? slot.ledgerId : null;
  const profit = metric === 'profitExact' || metric === 'marginExact';
  const scope = JSON.stringify([workspaceId,store,ledgerId,priorPeriod,profit,platformSkc]);
  const extra = useLiveQuery(async () => {
    if (!ledgerId) return null;
    try {
      const product = platformSkc ? {platformSkc} : {};
      const [[month],analysis] = await Promise.all([
        readWorkspaceSalesMonths({workspaceId,store,ledgerIds:[ledgerId],...product}),
        profit ? readSalesProfitAnalysis({workspaceId,store,ledgerId,daily:true,...product}) : null,
      ]);
      if (month?.period !== priorPeriod || month.ledgerId !== ledgerId) return {scope,error:true};
      return {scope,month:withChartProfit(month,analysis)};
    } catch { return {scope,error:true}; }
  }, [scope]);
  const previous = prior || (extra?.scope === scope ? extra.month : null);
  const selected = JSON.stringify(keys);
  const [today,last] = useMemo(() => [selectedDayScope(current,keys),selectedDayScope(previous,keys)], [current,previous,selected]);
  if (!today) return null;
  const comparisons = targets.map(target => {
    const same = target.date?.startsWith(period);
    if (target.date && !same && ledgerId && !last) return {reason:extra?.scope === scope ? '读取失败' : '正在读取…'};
    return compareSalesDates(today,date,same ? today : last,target.date,metric);
  });
  const name = metric === 'marginExact' ? '商品利润率' : profit ? (today.hasDispatch ? '利润贡献' : '商品利润') : metric === 'quantityExact' ? '销量' : '销售原额';
  return <div className="sales-date-comparison" role="group" aria-label={name + '日对比'}>
    {targets.map((target,i)=><Change key={target.label} {...target} metric={metric} result={comparisons[i]}/>)}
    {comparisons.some(result=>result.partial) && <small className="sales-comparison-note">仅比较已导入且有日期的记录</small>}
  </div>;
}
