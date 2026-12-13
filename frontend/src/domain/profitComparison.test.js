import { describe, expect, it } from 'vitest';
import { byMagnitude, explainProfit, saleFacts, sum, zero } from './profitDrivers';
import { previousPeriod } from './profitComparison';
import { findProducts, growth, matchMovement, productActivity, sortMovements, trackedProducts } from './productMovement';

function sale(sku, quantity, amount, unit = 1, store = '20', skc = 'sh-A', rate = 0) {
  return saleFacts({ key:sku, platformSku:sku, quantityExact:String(quantity), revenueExact:String(amount), store, platformSkc:skc },
    { unitCosts:{ [sku]:unit }, warehouseRate:rate });
}
const complete = { current:{partial:false}, partial:false };

describe('profit movements', () => {
  it('keeps fractions exact even with recurring unit costs, fractional rates and mixed quantities', () => {
    const a = sale('I',3,'1.239',['1','3'],'甲','sh-A','0.00001');
    const b = sale('i',7,'3.0123456789012345678901',['2','7'],'甲','SH-a','0.00002');
    const {total,products} = explainProfit([a],[b]);
    expect(products).toHaveLength(1);
    expect(total.effects.cost.pair()).toEqual(['1','3']);
    expect(total.delta.decimal()).toBe('0.7732356789012345678901');
    expect(Object.values(total.effects).reduce(sum,zero)).toEqual(total.delta);
    expect(byMagnitude(total.delta,null)).toBeLessThan(0);
  });
  it('keeps changes to the variant mix out of average price or purchase price', () => {
    const prior = [sale('S',20,60),sale('M',4,40,2)];
    const current = [sale('s',4,12),sale('M',20,200,2)];
    const {products,total} = explainProfit(prior,current);
    expect(products).toHaveLength(1);
    expect(total.unitsChange.n).toBe(0n);
    expect(total.effects.price.n).toBe(0n);
    expect(total.effects.cost.n).toBe(0n);
    expect(total.effects.volume.decimal()).toBe('96');
  });
  it('preserves offsetting effects and counts a moved product once across shops', () => {
    const pairs = explainProfit([sale('S',2,8),sale('M',1,3)],[sale('S',2,10,2),sale('M',1,3,1,'27')]);
    expect(pairs.total.delta.n).toBe(0n);
    expect(pairs.total.main).toBeNull();
    expect(pairs.total.effects.cost.decimal()).toBe('-2');
    expect(pairs.total.effects.price.decimal()).toBe('2');
    expect(pairs.shops).toHaveLength(2);
    expect(productActivity(pairs.products[0],complete)).toBe('both');
    expect(pairs.products[0].lines).toHaveLength(3);
    expect(()=>explainProfit([], [sale('M',1,3),sale('m',1,3)])).toThrow('重复');
  });
  it('ignores fully offset activity, retains real net changes and never invents a price', () => {
    const neutral = sale('S',0,0), adjustment = sale('M',0,'-2.45');
    expect(explainProfit([], [neutral]).total.lines).toHaveLength(0);
    const {total} = explainProfit([sale('M',1,4)], [adjustment,neutral]);
    expect(total.lines).toHaveLength(1);
    expect(total.effects.adjustments.decimal()).toBe('-5.45');
    expect(total.effects.price).toBeUndefined();
    expect(explainProfit([sale('M',-1,-4)], [adjustment]).total.delta.decimal()).toBe('0.55');
    expect(explainProfit([sale('S',0,0,null)],[]).total.delta).toBeNull();
  });
  it('joins by parent rather than by display name and does not merge ambiguous parents', () => {
    const products = explainProfit([], [sale('A',1,6,1,'20','A、B'), sale('B',1,2,1,'20',''),sale('C',2,9)]).products;
    const catalog = new Map([
      ['SH-A',{name:'洗衣袋',variants:new Map([['C','杏色']])}],
      ['SH-B',{name:'洗衣袋',variants:new Map([['D','蓝色']])}],
    ]);
    const rows = trackedProducts(products,catalog);
    expect(products).toHaveLength(3);
    expect(rows).toHaveLength(4);
    expect(findProducts(rows,'洗衣袋',catalog)).toHaveLength(2);
    expect(findProducts(rows,'杏色',catalog)[0].skc).toBe('sh-A');
    expect(findProducts(rows,' ｄ ',catalog)[0].archiveOnly).toBe(true);
    expect(matchMovement(rows.at(-1),complete,'stopped')).toBe(false);
  });
  it('ranks whole products, keeps unavailable percentages last and finds volume growth with profit loss', () => {
    const a=sale('A',3,18), b=sale('B',4,20,2,'27','sh-B'), c=sale('C',2,6,1,'27','sh-C');
    const rows=explainProfit([a,b],[sale('A',5,15),c]).products;
    const ids=(sort,comparison=complete)=>sortMovements(rows,sort,null,comparison).map(row=>row.sku);
    expect(ids('profitFall')).toEqual(['B','A','C']);
    expect(ids('revenueRate')).toEqual(['A','B','C']);
    expect(ids('growth')).toEqual(['A','B','C']);
    expect(ids('volumeFall',{current:{partial:true}})[0]).toBe('A');
    expect(rows.filter(row=>matchMovement(row,complete,'squeezed')).map(row=>row.sku)).toEqual(['A']);
    expect(rows.some(row=>matchMovement(row,{access:'无同日'},'stopped'))).toBe(false);
    expect(growth(a.profit,zero)).toBeNull();
    expect(growth(a.profit,zero.minus(5))).toBeNull();
  });
  it('uses summed margin fractions, ranks percentage points and preserves unavailable values',()=>{
    const rows=trackedProducts(explainProfit([
      sale('A',1,10,2),sale('B',1,90,78),sale('C',1,5,2,'27','C'),sale('D',1,12,1,'20','D'),
    ],[
      sale('A',3,30,2),sale('B',1,90,80),sale('C',1,5,5,'27','C'),sale('D',1,0,1,'20','D'),
      sale('E',1,7,null,'20','E'),
    ]).products);
    const a=rows.find(r=>r.productKey==='SH-A');
    expect(a.margin.prior.decimal()).toBe('20');
    expect(a.margin.change.pair()).toEqual(['25','3']);
    expect(matchMovement(a,complete,'costRise')).toBe(true);
    expect(matchMovement(a,complete,'marginDrop')).toBe(false);
    expect(rows.find(r=>r.sku==='C').margin.current.n).toBe(0n);
    for(const row of rows.filter(r=>['D','E'].includes(r.sku))) expect(row.margin.change).toBeNull();
    expect(sortMovements(rows,'marginDown',null,complete).slice(0,2).map(r=>r.productKey)).toEqual(['C','SH-A']);
    expect(sortMovements(rows,'marginUp',null,complete)[0]).toBe(a);
  });

  it('counts overlapping alerts once and excludes missing comparisons or a change in variant mix alone',()=>{
    const old = [sale('X',1,10,4),sale('C',5,30,2,'20','C'),sale('D',1,9,6,'20','C')];
    const now = [sale('X',2,10,6),sale('C',1,6,2,'20','C'),sale('D',5,45,6,'20','C')];
    const rows=trackedProducts(explainProfit(old,now).products);
    const item=rows.find(r=>r.sku==='X');
    for (const filter of ['turnedLoss','squeezed','marginDrop','costRise','alerts']) {
      expect(matchMovement(item,complete,filter)).toBe(true);
      expect(matchMovement(item,{...complete,reason:'两期成本口径不同'},filter)).toBe(false);
    }
    const mixed=rows.find(r=>r.productKey==='C');
    expect(matchMovement(mixed,complete,'costRise')).toBe(false);
    expect(matchMovement(mixed,complete,'marginDrop')).toBe(true);
    expect(rows.filter(r=>matchMovement(r,complete,'alerts'))).toHaveLength(2);
    const pending=trackedProducts(explainProfit(old,[sale('X',3,10,null)]).products);
    expect(pending.filter(r=>matchMovement(r,complete,'alerts'))).toHaveLength(0);
  });

  it('uses calendar boundaries and does not substitute a different day', () => {
    expect(previousPeriod('2026-01')).toBe('2025-12');
    expect(previousPeriod('2026-01-01')).toBe('2025-12-31');
    expect(previousPeriod('2024-03-29','lastMonth')).toBe('2024-02-29');
    expect(previousPeriod('2025-03-29','lastMonth')).toBeNull();
    expect(previousPeriod('2025-03-29','custom','2024-12-01')).toBe('2024-12-01');
  });
});
