import { expect, it } from 'vitest';
import { findTrendProducts, linkTrendRow, trendCatalog } from './trendCatalog';

it('indexes the whole parent, labels only sold variants, and never assigns a sibling to an unmatched sale', () => {
  const items = trendCatalog(new Map([
    ['OTHER',{ id: 'other', name:'LOT-001 套装', variants: new Map() }],
    ['PARENT',{ id:'a', skc:'Parent', name:'旅行水杯', variants: new Map([['LOT-001','多色-红色'],['LOT-002','蓝色-多色']]) }],
  ]));
  for (const word of ['旅行', '蓝色', 'ｌｏｔ－００１', 'Parent']) {
    expect(findTrendProducts(items,word)[0].product.id).toBe('a');
  }
  const source = {platformSkc:'parent',platformSkus:['lot-001'], revenueExact:'2.45'};
  const row = linkTrendRow(source,items);
  expect(row).toMatchObject({productId:'a',productName:'旅行水杯',specifications:'红色',revenueExact:'2.45'});
  expect(row.archiveSearch).not.toContain('蓝色');
  expect(row.archiveSearch).toContain('多色-红色');
  expect(linkTrendRow({...source,platformSkus:['bad']},items).specifications).toBe('');
  const unknown = {...source,platformSkc:'UNKNOWN'};
  expect(linkTrendRow(unknown,items)).toBe(unknown);
  expect(linkTrendRow(source,trendCatalog(null))).toBe(source);
  expect(source.productId).toBeUndefined();
});
