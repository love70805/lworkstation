import { expect, it } from 'vitest';
import { compareSalesDates, comparisonDates, trendAmount } from './salesDateComparison';
import { salesStoreKey } from './salesChartModel';
import { selectedDayScope } from './salesChartScope';

const current = '2026-03-01', reference = '2026-02-01';
const month = (date, value, props = {}) => ({
  coverage:'complete', accountingMode:'weighted', monthlySegments:[{store:'A'},{store:'B'}],
  daily:[{date, status:'data', profitExact:value, revenueExact:value, quantityExact:value, segments:[]}], ...props,
});
const check = (value, base, props = {}) => compareSalesDates(month(current,value),current,month(reference,base,props),reference,'profitExact');

it('uses calendar dates across year and month boundaries without rolling a missing date into the next month', () => {
  expect(comparisonDates('2026-01-01').map(row=>row.date)).toEqual(['2025-12-31','2025-12-01']);
  expect(comparisonDates('2024-03-01')[0].date).toBe('2024-02-29');
  expect(comparisonDates('2026-03-31')[1].date).toBeNull();
  expect(compareSalesDates(month(current,'2'),current,null,null,'profitExact').reason).toBe('上月无此日');
});

it('calculates changes from exact figures, suppressing misleading rates on zero and negative bases', () => {
  expect(check('129.05','100')).toMatchObject({direction:'up',rate:'29.1%',difference:'29.05'});
  expect(check('-20','100')).toMatchObject({direction:'down',rate:'120.0%',difference:'-120'});
  expect(check('2','0')).toMatchObject({rate:'基数为零',difference:'2'});
  expect(check('-3','-5')).toMatchObject({rate:'基数为负',difference:'2',direction:'up'});
  expect(check('1.00000001','1')).toMatchObject({rate:'<0.1%'});
  expect(check('1','1')).toMatchObject({direction:'flat',difference:'0'});
  expect(trendAmount('-1234.565','revenueExact')).toBe('−¥1,234.57');
  expect(trendAmount('0.0001','profitExact')).toBe('<¥0.01');
  expect(trendAmount('1234','quantityExact')).toBe('1,234 件');
});

it('uses matching scope and keeps partial, unknown, missing and known zero separate', () => {
  expect(check('2','1',{coverage:'partial'})).toMatchObject({partial:true,rate:'100.0%'});
  expect(check('2','1',{missingStore:true})).toEqual({reason:'店铺无记录'});
  expect(check('2','1',{missingLedger:true})).toEqual({reason:'未导入账本'});
  expect(check('2','1',{accountingMode:'lowest'})).toEqual({reason:'核算方式不同'});
  expect(check('2','1',{hasDispatch:true})).toEqual({reason:'代发登记范围不同'});
  expect(check('2',null)).toEqual({reason:'成本待核'});
  expect(check('2','0',{daily:[{date:reference,status:'uncovered',profitExact:'0'}]})).toEqual({reason:'日期未覆盖'});
  expect(check('2','0',{daily:[{date:reference,status:'known_zero',profitExact:'0'}]})).toMatchObject({rate:'基数为零'});
  const keys = ['A','B'].map(salesStoreKey);
  const shops = stores => selectedDayScope(month(reference,'8',{monthlySegments:stores.map(store => ({store}))}),keys);
  expect(compareSalesDates(month(current,'12'),current,shops(['B','C']),reference,'revenueExact'))
    .toEqual({reason:'部分店铺无记录'});
  expect(compareSalesDates(month(current,'12'),current,shops(['C']),reference,'revenueExact'))
    .toEqual({reason:'店铺无记录'});
  expect(compareSalesDates(month(current,'12'),current,shops(['B','A']),reference,'revenueExact'))
    .toMatchObject({rate:'50.0%'});
  const scoped = (date,amount) => selectedDayScope(month(date,'90',{daily:[{date,status:'data',segments:[
    {store:'A',revenueExact:amount},{store:'B',revenueExact:'1000'}]}]}),[salesStoreKey('A')]);
  expect(compareSalesDates(scoped(current,'12'),current,scoped(reference,'8'),reference,'revenueExact'))
    .toMatchObject({difference:'4',previous:'8',rate:'50.0%'});
});
