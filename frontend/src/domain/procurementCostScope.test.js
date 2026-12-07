import { expect, it } from 'vitest';
import { procurementCostScopes } from './procurementCostScope';

it('holds only SKUs covered by a pending delivery and separates identity conflicts and accepted zero costs',()=>{
  const skus=['A','B','C','D'];
  const source={id:'file',store:'27',skus};
  const lines=skus.map(platformSku=>({store:'27',platformSku,platformSkc:'P',
    decision:{eligibleForExactProfit:platformSku==='D'},costIdentityIssue:platformSku==='C' ? {code:'ledger_sku_skc_conflict'} : null}));
  lines.push({...lines[1],store:'627',decision:{eligibleForExactProfit:true}});
  const request={platformSkcs:['P'],expectedSkus:[{platformSku:'A',platformSkc:'P',store:'27'}]};
  const batches=[{platformSkcs:['P'],deliveryId:'receipt'}];
  const [current]=procurementCostScopes([source],lines,{request,batches});
  expect(current).toMatchObject({missing:3,conflicts:1,awaiting:1,loading:false,scope:{expectedSkus:[{platformSku:'B'}]}});
  const [expired]=procurementCostScopes([source],lines,{request,batches,inboxes:[{deliveryId:'receipt',status:'rejected'}]});
  expect(expired.scope.expectedSkus.map(row=>row.platformSku)).toEqual(['A','B']);
  expect(procurementCostScopes([source],lines.slice(0,2))[0].loading).toBe(true);
});
