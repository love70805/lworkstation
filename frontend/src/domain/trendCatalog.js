import { canonicalPlatformSkc, canonicalPlatformSku } from './identifiers';
import { catalogVariantLabels } from './catalogAttributes';

export const trendSearchTerm = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();

// Derive labels before filtering to keep style disambiguation across siblings.
// Never index unrelated variants against a sales row from another store.
export function trendCatalog(links) {
  const products = new Map();
  for (const [key, product] of links ?? []) {
    if (!product || typeof product !== 'object') continue;
    const variants = [...(product.variants ?? [])].map(([platformSku, attribute]) => ({ platformSku, attribute }));
    const labels = catalogVariantLabels(variants);
    const options = new Map(variants.map(({platformSku, attribute}, index) => [platformSku,
      { label: labels[index], search: trendSearchTerm([platformSku, attribute, labels[index]].join(' ')) }]));
    const skc = product.skc || key, name = product.name || '';
    products.set(key, { key, skc, id: product.id, name, options, search: trendSearchTerm(skc + ' ' + name) });
  }
  return products;
}

export function linkTrendRow(row, products) {
  if (!row.platformSkc?.trim() || !products?.size) return row;
  const product = products.get(canonicalPlatformSkc(row.platformSkc));
  if (!product?.options) return row;
  const variants = (row.platformSku ? [row.platformSku] : row.platformSkus ?? []).filter(sku => sku?.trim())
    .map(sku => product.options.get(canonicalPlatformSku(sku))).filter(Boolean);
  const labels = [...new Set(variants.map(option => option.label).filter(Boolean))];
  return { ...row, productId: product.id, productName: product.name,
    specifications: labels.join('、'), archiveSearch: [product.search, ...variants.map(option => option.search)].join(' ') };
}

export function findTrendProducts(products, text) {
  const term = trendSearchTerm(text);
  const hits = [];
  for (const product of products.values()) {
    const variant = term && [...product.options].find(([,option]) => option.search.includes(term));
    if (term && !product.search.includes(term) && !variant) continue;
    const exact = term && (trendSearchTerm(product.skc) === term || product.options.has(term.toUpperCase()));
    hits.push({ product, variant, exact });
  }
  return hits.sort((a,b) => Number(b.exact) - Number(a.exact));
}
