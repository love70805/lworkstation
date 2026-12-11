import { describe, expect, it } from 'vitest';
import { marginPeriods, shopMarginOverview } from './salesMarginOverview';
import { salesMarginText } from './shopProfitBreakdown';

const amounts = (revenueExact, profitExact, extra = {}) => ({ revenueExact, profitExact, quantityExact:'1', hasPriced:profitExact != null, ...extra });
const main = amounts('90','9'), procurement = amounts('10','8');
const a = amounts('100','24',{store:'甲',key:'甲',salesProfitExact:'17',dispatchAmountExact:'7',salesSources:{main,procurement}});
const b = amounts('100','-10',{store:'乙',key:'乙'});
const month = {ledgerId:'L',period:'2026-08',coverage:'partial',today:'2026-09-01',monthlySegments:[a,b],
  monthTotalsExact:amounts('200','14',{salesProfitExact:'7',dispatchAmountExact:'7'}),daily:[
    {date:'2026-08-01',status:'data',segments:[a,b],revenueExact:'200'},
    {date:'2026-08-02',status:'uncovered',segments:[],revenueExact:null}]};

describe('source-scoped shop margins', () => {
  it('weights sales and strips dispatch from combined and ordinary sales profit', () => {
    const [all,one,two] = shopMarginOverview([month],['甲','乙']);
    expect([all,one,two].map(row=>row.hasProcurement)).toEqual([true,true,false]);
    expect([all.all,all.main,all.procurement,one.all,one.main,one.procurement,two.all].map(salesMarginText))
      .toEqual(['3.50%','-0.53%','80.00%','17.00%','10.00%','80.00%','-10.00%']);
    expect(two.procurement).toBeNull();
    expect(marginPeriods([month],{shop:'甲',source:'procurement'},true)).toMatchObject([
      {date:'2026-08-02',status:'未覆盖'}, {date:'2026-08-01',record:{revenueExact:'10',profitExact:'8'}}]);
  });
  it('keeps legacy totals unattributed, zero sales undefined, and missing product cost pending', () => {
    const other=amounts('0','-1',{key:'乙',store:'乙'});
    const only=amounts('10',null,{key:'甲',store:'甲',salesSources:{procurement:amounts('10',null)}});
    const [all,one,two] = shopMarginOverview([{...month,monthlySegments:[only,other],monthTotalsExact:amounts('10',null)}],['甲','乙']);
    expect([all.all,one.procurement,two.main].map(salesMarginText)).toEqual(['待核','待核','—']);
    expect(one.main).toBeNull();
    const legacy={...month,monthlySegments:[{key:'legacy-total',store:'店铺合计',revenueExact:'10'}]};
    const [total]=shopMarginOverview([legacy],[]);
    expect(total.hasProcurement).toBe(false);
    expect(total.main.revenueExact).toBeNull();
    expect(marginPeriods([legacy],{shop:null,source:'procurement'},false)[0].status).toBe('来源待查');
  });
});
