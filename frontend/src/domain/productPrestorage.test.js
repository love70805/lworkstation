import { expect, it } from 'vitest';
import { productPrestorageReadiness } from './productPrestorage';
const draft = { name: '商品', imageUrl: 'https://example.com/image.png', platformSkc: 'S', store: '店', sourceUrl: 'https://detail.1688.com/offer/1.html', variants: [{ platformSku: 'A', attribute: '红', salePrice: 0 }] };
const historicalRows = [{ canonicalPlatformSku: 'A', platformSku: 'A', referenceUnitCost: 0, referenceKind: 'erp_history' }];
it('treats new and cleared rows as missing, preserving valid rows and their conflicts', () => {
  const result = productPrestorageReadiness({
    draft:{...draft,variants:[...draft.variants, {platformSku:'　'}, {attribute:'S'}]},
    prefill:{conflicts:[{platformSku:'A',field:'attribute'},{platformSku:'B',field:'attribute'}]}, historicalRows,
  });
  expect(result.ready).toBe(false);
  expect(result.missing.map(issue=>issue.key)).toEqual(['sku_1','sku_2','conflict_A_attribute']);
  expect(result.references[0].unitCost).toBe(0);
});

it('distinguishes valid explicit zero and tiny costs from empty prices, and does not use a readiness percentage', () => {
  expect(productPrestorageReadiness({ draft, historicalRows }).ready).toBe(true);
  expect(productPrestorageReadiness({ draft: { ...draft, variants: [{ ...draft.variants[0], salePrice: '' }] }, historicalRows }).labels).toContain('售价');
  expect(productPrestorageReadiness({ draft, historicalRows: [{ ...historicalRows[0], referenceUnitCost: 0.00001 }] }).ready).toBe(true);
});
it('blocks placeholder titles, invalid links, unresolved sources and title choices', () => {
  const result = productPrestorageReadiness({ draft: { ...draft, name: '未命名商品', imageUrl: 'javascript:alert(1)', sourceUrl: 'abc', identityConflicts: [{ platformSku: 'A' }] }, historicalRows, prefill: { needsTitleChoice: true, conflicts: [{ platformSku: 'A', field: 'attribute' }] } });
  expect(result.labels).toEqual(expect.arrayContaining(['商品图片', '供应商来源链接', '商品身份冲突', '商品名称待选择', '资料来源冲突']));
  expect(result.labels).not.toContain('商品名称');
});
it('requires every retained variant and honors explicit source resolution', () => {
  const result = productPrestorageReadiness({ draft: { ...draft, variants: [...draft.variants, { platformSku: 'B' }] }, historicalRows });
  expect(result.missing.filter(item => item.platformSku === 'B').map(item => item.label)).toEqual(['属性/规格', '售价', '参考成本']);
  expect(productPrestorageReadiness({ draft: { ...draft, fieldEdits: { name: true, variants: { A: { attribute: true } } } }, historicalRows, prefill: { needsTitleChoice: true, conflicts: [{ platformSku: 'A', field: 'attribute' }] } }).ready).toBe(true);
});
it('accepts all retained supplier links without choosing one common URL', () => {
  const suppliers = [{ supplierName: '甲', sourceUrl: '', sourceLinks: [{ url: 'https://detail.1688.com/offer/900000000003.html' }, { url: 'https://shop-a.1688.com/' }] }, { supplierName: '乙', sourceUrl: '', sourceLinks: [{ url: 'https://shop-b.1688.com/' }] }];
  expect(productPrestorageReadiness({ draft: { ...draft, sourceUrl: '', suppliers }, historicalRows }).ready).toBe(true);
  expect(productPrestorageReadiness({ draft: { ...draft, sourceUrl: '', suppliers: [{ sourceLinks: [{ url: 'javascript:alert(1)' }] }] }, historicalRows }).labels).toContain('供应商来源链接');
});

it('uses current adopted ERP evidence only for its own shop and preserves an editable independent quote', () => {
  const source = { kind:'ledger', status:'ready', store:'店', ledgerId:'nov', value:1.16 };
  const item = { ...draft, variants:[{...draft.variants[0], salePrice:1.16, salePriceSource:source}] };
  const row = { platformSku:'A', canonicalPlatformSku:'A', platformSkc:'S', ledgerSalePrice:source,
    referenceKind:'adopted_erp', referenceUnitCost:'1.07', referenceLedgerId:'nov', referenceStore:'店' };
  const assess = (edited = item, history = row) => productPrestorageReadiness({draft:edited, historicalRows:[history]});
  expect(assess()).toMatchObject({ready:true, references:[{sourceLabel:'台账已采用 ERP'}]});
  const quote = {...item, variants:[{...item.variants[0], purchaseUnitPrice:2, purchasePackCount:1, unitsPerPack:1}]};
  expect(assess(quote).references[0]).toMatchObject({referenceKind:'supplier_landed', unitCost:2});
  expect(assess({...item, store:'另一店'}).labels).toEqual(expect.arrayContaining(['售价','参考成本']));
  expect(assess({...item, platformSkc:'另一款'}).labels).toContain('参考成本');
  expect(assess(item, {...row, ledgerSalePrice:{...source, status:'choose', value:null}}).labels).toContain('售价');
  expect(assess(item, {...row, referenceUnitCost:null}).labels).toContain('参考成本');
  expect(assess({...item, variants:[{...item.variants[0], salePrice:'', salePriceSource:{kind:'manual'}}]}).labels).toContain('售价');
});
