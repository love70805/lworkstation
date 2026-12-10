import { canonicalPlatformSkc, canonicalPlatformSku } from "./identifiers";
import { titleEvidence, titleHypotheses, variantOnly } from "./catalogTitleVariants";

const text = value => String(value ?? "").normalize("NFKC").trim();

/** Strip only observed, bounded ERP decorations; numbers/models in a title stay intact. */
export function erpProductTitle(value) {
  let name = text(value);
  name = name.replace(/(?:\s*-\s*(?:[A-Za-z]{2,10}\s*)?sh|(?<![A-Za-z])sh)\d+[A-Za-z]*(?:\s*-\s*[A-Za-z]{2,10})?\s*$/i, "").trim();
  const quantity = /^\d+\s*(?:pcs?(?![A-Za-z])|个(?!装|套|组合)|件(?!装|套|组合))\s*/i.exec(name);
  if (quantity) {
    name = name.slice(quantity[0].length);
    name = name.replace(/^(?:(?:深|浅|亮|暗)?(?:玫红|黑|白|红|蓝|绿|黄|紫|粉|灰|棕|橙|米|银|金){1,3}色)(?!\s*\+)\s*/, "");
  }
  return name.trim();
}

// A same-SKU purchase option can explain a delimited decoration even when
// there is just one SKU. Attached or unlabeled variants require family support.
function titleFromSellingSpecs(rawName, specs) {
  const title = erpProductTitle(rawName);
  if (/^型号(?:\s|[:：])/.test(title)) return title;
  const suggestions = new Set();
  for (const spec of specs) {
    const tokens = spec.split(/[;；\n|]/).map(part => part.replace(/^\s*(?:颜色|色号|规格|型号|尺寸|款式)\s*[:：]\s*/, '').trim()).filter(Boolean);
    let name = title;
    for (const token of tokens.toSorted((a,b) => b.length-a.length)) {
      if (!/^(?:(?:深|浅|亮|暗)?(?:玫红|黑|白|红|蓝|绿|黄|紫|粉|灰|棕|橙|米|银|金){1,3}色|[大小中]号|[SMLX]{1,4}|\d+\s*(?:pcs?|个|件|只)(?:装)?)$/i.test(token)) continue;
      if (name.startsWith(token) && /^[\s\-·:：/]/.test(name.slice(token.length))) name = name.slice(token.length).replace(/^[\s\-·:：/]+/, '');
      if (name.endsWith(token) && /[\s\-·:：/]$/.test(name.slice(0,-token.length))) name = name.slice(0,-token.length).replace(/[\s\-·:：/]+$/, '');
    }
    if (name !== title && /[\p{Script=Han}A-Za-z]{2}/u.test(name)) suggestions.add(name);
  }
  return suggestions.size === 1 ? [...suggestions][0] : title;
}

function inferFamily(entries) {
  const bySku = new Map(), votes = new Map();
  for (const entry of entries) {
    if (!bySku.has(entry.sku)) bySku.set(entry.sku,[]);
    bySku.get(entry.sku).push(entry);
  }
  if (bySku.size < 2) return;
  for (const entry of entries) entry.options = titleHypotheses(entry.base, entry.evidence);
  for (const [sku, sources] of bySku) {
    for (const name of sources[0].options) {
      // Conflicting source titles from one SKU do not cast independent votes.
      if (!sources.every(source => source.options.has(name))) continue;
      if (!votes.has(name)) votes.set(name, { skus:new Set(), titles:new Set() });
      const vote = votes.get(name);
      vote.skus.add(sku);
      for (const source of sources) vote.titles.add(source.base);
    }
  }
  for (const entry of entries) {
    let support = 0, length = 0, chosen = entry.base, tied = false;
    for (const name of entry.options) {
      const vote = votes.get(name);
      if (!vote || vote.skus.size < 2 || vote.titles.size < 2) continue;
      const {skus} = vote;
      // Prefer the most broadly corroborated title. When equally supported,
      // preserve the longest one so invariant product descriptors survive.
      if (skus.size > support || skus.size === support && name.length > length) {
        support = skus.size; length = name.length; chosen = name; tied = false;
      } else if (skus.size === support && name.length === length && chosen !== name) {
        tied = true;
      }
    }
    entry.name = tied ? entry.base : chosen;
  }
}

export function suggestErpProductTitles(rows = []) {
  const entries = [], families = new Map();
  for (const row of rows) {
    const sku = text(row.platformSku) && canonicalPlatformSku(row.platformSku);
    const skc = text(row.platformSkc) && canonicalPlatformSkc(row.platformSkc);
    const rawNames = new Set((row.erpCatalogFields?.productName?.candidates ?? []).map(c => text(c.value)).filter(Boolean));
    if (!rawNames.size) continue;
    const evidence = titleEvidence(row);
    const family = JSON.stringify([row.workspaceId,skc]);
    for (const rawName of rawNames) {
      const base = titleFromSellingSpecs(rawName,evidence.specs);
      if (!base || variantOnly(base,evidence) || [row.platformSku,row.platformSkc,row.warehouseSku].some(id => text(id).toUpperCase() === base.toUpperCase())) continue;
      const entry = { sku, platformSku: row.platformSku, rawName, base, name: base, evidence };
      entries.push(entry);
      if (!sku || !skc) continue;
      if (!families.has(family)) families.set(family,[]);
      families.get(family).push(entry);
    }
  }
  for (const family of families.values()) inferFamily(family);
  const groups = new Map();
  for (const {name,rawName,sku,platformSku} of entries) {
    if (!groups.has(name)) groups.set(name, { name, rawNames: new Set(), skus: new Map() });
    const group = groups.get(name);
    group.rawNames.add(rawName);
    if (sku && !group.skus.has(sku)) group.skus.set(sku, platformSku);
  }
  const candidates = [...groups.values()]
    .map(group => ({ name: group.name, rawNames: [...group.rawNames], platformSkus: [...group.skus.values()] }))
    .sort((a, b) => b.platformSkus.length - a.platformSkus.length || a.name.localeCompare(b.name, 'zh-CN'));
  return { name:candidates.length === 1 ? candidates[0].name : '', suggestedName:candidates[0]?.name ?? '', candidates, needsChoice:candidates.length > 1 };
}
