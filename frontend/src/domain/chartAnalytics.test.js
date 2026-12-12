import { expect, it } from 'vitest';
import { aggregateDailySales } from './salesAnalytics';
import { buildChartAnalytics, buildSalesMonth, marginChartMonths, salesScale, salesSegments, salesGroupedSegments, salesGroupedScale } from './salesChartModel';

it('keeps chart summaries equal to a separate exact daily rollup including late, undated and missing rows', () => {
  const period = '2026-11', today = '2026-12-11';
  const sale = { store:'A', platformSkc:'A-1', quantityExact:'3', amountExact:'1.00000009999', batchId:'B', sourceAddedDate:'2026-11-01' };
  const mixed = [sale, { ...sale, store:'B', platformSkc:'B-1', amountExact:'10000' },
    { ...sale, amountExact:'-0.23', quantityExact:'-1', movementType:'退货' }, { ...sale, sourceAddedDate:'bad' },
    { ...sale, sourceAddedDate:'2026-10-11', sourceSheet:'甲', sourceRow:8 }, { ...sale, isDeduction:true },
    { ...sale, sourceAddedDate:'2026-11-11', quantityExact:'0' }];
  for (const rows of [[],mixed,[sale]]) for (const platformSkc of [undefined,'A-1','UNKNOWN']) {
    const input = { period, today, platformSkc, fullBatches:[{id:'B',storeKey:'A',count:rows.length}] };
    const chartMonth = buildSalesMonth({ period, sourceRows:rows },input);
    const result = aggregateDailySales(rows.filter(row => !platformSkc || row.platformSkc === platformSkc), { period, includeSkuStats:false });
    const days = chartMonth.daily.filter(day => ['data','known_zero'].includes(day.status)).map(day => day.date);
    expect(buildChartAnalytics({ ...input, rows })).toEqual({ ...result, chartMonth,
      daily:days.map(date=>result.daily.find(day=>day.date===date) ?? {date,sourceRowCount:0,quantityExact:'0',revenueExact:'0'}),
      coverage:{...result.coverage,status:chartMonth.coverage} });
  }
});

it('shows one weighted daily margin, keeps store losses and skips zero revenue or unpriced sales', () => {
  const a = { key:'a',store:'A',revenueExact:'100',profitExact:'-10' };
  const b = { key:'b',store:'B',revenueExact:'300',profitExact:'90' };
  const both = { revenueExact:'400',profitExact:'125',dispatchAmountExact:'45',salesProfitExact:'80' };
  const [month] = marginChartMonths([{ monthTotalsExact:both,monthlySegments:[a,b],daily:[
    {...both,segments:[a,b]}, {revenueExact:'0',profitExact:'30',segments:[]}, {revenueExact:'12',profitExact:null,segments:[]},
    {...a,segments:[a]}, {revenueExact:'50',profitExact:'0',segments:[]},
  ] }],true);
  expect(month.monthTotalsExact.marginExact).toBe('20');
  expect(month.daily.map(day=>day.marginExact)).toEqual(['20',null,null,'-10','0']);
  expect(month.daily[0].marginStores).toEqual([a,b]);
  const scale = salesScale([month],'marginExact');
  expect(salesSegments(month.daily[0],'marginExact',scale)).toMatchObject([{ marginExact:'20',percent:null }]);
  expect(salesSegments(month.daily[3],'marginExact',scale)[0].top).toBe(scale.zero);
  const bars = salesGroupedSegments({ segments:month.monthlySegments,marginExact:null },'marginExact',salesGroupedScale([month],'marginExact',{monthly:true}));
  expect(bars.map(bar=>bar.marginExact)).toEqual(['-10','30']);
  expect(bars.every(bar=>bar.percent===null && bar.top>=0 && bar.top+bar.height<=100)).toBe(true);
});
