import { canonicalPlatformSkc, canonicalPlatformSku } from './identifiers';

const text = value => String(value ?? '').normalize('NFKC').trim();
const PACK = 1, COLOR = 2, SIZE = 4, STYLE = 8;
const colors = /随机(?:颜)?色|半透明(?:色)?|透明(?:色)?|(?:深|浅|亮|暗|纯|磨砂|哑光)?(?:玫瑰金|玫红|胡桃木|胡桃|原木|橡木|榉木|柚木|复古|原|黑|白|红|蓝|绿|黄|紫|粉|灰|棕|橙|米|银|金|咖|杏|橘|彩){1,3}色/gu;
const sizes = /(?<![A-Za-z0-9])(?:X{0,4}[SL]|M|mini)\s*(?:码|号)|(?:加大|特大|超大|迷你|小|中|大)号/giu;
const bareSize = /(?<![A-Za-z0-9])(?:X{0,4}[SL]|M|mini)(?![A-Za-z0-9]|型|形|系列)/giu;
const pack = /(?<![A-Za-z0-9.])\d+\s*(?:pcs?|个|件|只|枚|对|双|条|片|支)(?:装)?(?![A-Za-z]|装|套|组合)/giu;
const measurement = /(?<![A-Za-z0-9.])\d+(?:\.\d+)?(?:\s*(?:cm|mm|厘米|毫米|米)?\s*[x×*]\s*\d+(?:\.\d+)?){0,2}\s*(?:cm|mm|ml|厘米|毫米|米|毫升)(?![a-z])/giu;
// A counted mix such as “2白色+2黑色” can prefix a title. Only try
// removing the complete mix, never a bare numeral or part of a model.
// The extension imports the workbook reader only. Keep this initialization
// removable when catalog title inference is absent from the bundle.
const colorMix = /* @__PURE__ */ (() => {
  const countedColor = String.raw`[1-9]\d?\s*(?:深|浅)?[黑白红蓝绿黄紫粉灰棕橙米银金杏]{1,3}色`;
  return new RegExp(String.raw`^(?:${countedColor}\s*\+\s*){1,5}${countedColor}`, 'u');
})();
const style = /[单双](?:[\p{Script=Han}]{1,2}?款|座)|(?<![A-Za-z0-9])[A-Z]\s*款(?!式)/gu;
const axes = [PACK, COLOR, SIZE, STYLE];
const protectedValue = /配件|替换|备用|底座|套装|组合|型号|系列|版本|适配|接口|[A-Za-z]\d|\d[A-Za-z]/i;
const edgeSeparator = /[\s,，、;；·:：/_+|()-]/u;
const isSubject = name => /[\p{Script=Han}A-Za-z]{2}/u.test(name)
  && !/^(?:均码|通用|默认|多色|随机|套装|组合|款式|型号|颜色|规格|尺码|尺寸)$/u.test(name);

// Open-ended labels (such as a pattern or a named finish) must come from this
// SKU's structured option. Never treat a supplier's arbitrary description as a facet.
const optionLabel = /^(颜色|色号|花色|图案|印花|主题|尺码|尺寸|规格|款式|型号)\s*[:：]\s*(.+)$/u;
const hue = /(?:透明|玫瑰金|黑|白|红|蓝|绿|黄|紫|粉|灰|棕|橙|米|银|金|咖|杏|橘)(?:色)?$/u;
const optionWord = /^[\p{Script=Han}]{2,12}$/u;

// Optional editor action only. A missing ERP name never authorises an
// automatic write. Different options must share the same descriptive words.
export function titleFromOptionLabels(labels = []) {
  if (!labels.length) return '';
  const description = /^[\p{Script=Han}]{4,24}$/u;
  const usable = value => description.test(value) && !/色$|款$|尺码|均码|随机|默认|通用|混装|混色|未填写|待确认|无属性|暂无/u.test(value);
  if (labels.length === 1) {
    const value = text(labels[0]);
    const color = value.match(colors)?.[0];
    const subject = color && value.startsWith(color) ? value.slice(color.length) : value;
    return subject.length >= 3 && usable(value) && !variantOnly(value, { values: new Map() }) ? value : '';
  }
  const subjects = new Set();
  for (const label of labels) {
    const value = text(label);
    const color = value.match(colors)?.[0];
    if (!color || !value.startsWith(color)) return '';
    const subject = value.slice(color.length).replace(/\s*\d{1,4}\s*(?:pcs?|件|个)(?:\/\d{1,3}sets?)?$/iu, '').trim();
    if (!usable(subject) || protectedValue.test(subject)) return '';
    subjects.add(subject);
    if (subjects.size > 1) return '';
  }
  return [...subjects][0];
}

function evidenceValues(attribute, specs) {
  const values = new Map(), bracketed = new Set();
  function remember(value, axis) {
    if (value && !protectedValue.test(value)) values.set(value,axis);
  }
  for (const source of [attribute,...specs]) {
    for (const part of text(source).split(/[;；\n|,，、/·]+|<\^>|\s+(?=[\p{Script=Han}]{1,8}\s*[:：])/u)) {
      const labelled = optionLabel.exec(part.trim());
      if (labelled?.[1] === '型号') continue;
      const tokens = (labelled?.[2] ?? part).split(/[\s()+-]+/u).filter(Boolean);
      for (const [index,piece] of tokens.entries()) {
        // Color and quantity are frequently exported in one option, e.g. 米白色2pcs.
        const token = piece.replace(/[.。]+$/u, '').replace(/(?<=[\p{Script=Han}])\d+\s*(?:pcs?|个|件|只)(?:装)?$/iu, '');
        if (!token || /^(?:默认|均码|多色|通用)$/u.test(token)) continue;
        // A label applies to its value. Parenthetical prose or a second
        // option in "颜色: ... (防滑)" is not another color.
        const label = index === 0 ? labelled?.[1] : null;
        if (optionWord.test(token)) {
          if (['图案','花色','印花','主题'].includes(label) || /(?:图案|印花|花纹|纹样)$/u.test(token)) {
            remember(token,STYLE);
          } else if (label === '颜色' || label === '色号' || token.length <= 7 && (hue.test(token) || token.endsWith('色'))) {
            remember(token,COLOR);
            if (token.length >= 3 && token.endsWith('色')) remember(token.slice(0,-1),COLOR);
          }
          if (source === attribute && !protectedValue.test(token)) {
            bracketed.add(token);
            // Platform colorways sometimes attach the print name directly to
            // a color. The remainder must be corroborated by sibling titles.
            const color = token.match(colors)?.[0];
            const print = color && token.startsWith(color) ? token.slice(color.length) : '';
            if (optionWord.test(print)) remember(print,STYLE);
          }
        }
        const sizeText = token.replace(/\d+\s*(?:pcs?|个|件|只)(?:装)?$/iu,'');
        for (const match of sizeText.matchAll(bareSize)) values.set(match[0],SIZE);
        for (const match of token.matchAll(measurement)) values.set(match[0],SIZE);
      }
    }
  }
  return {values,bracketed};
}

export function titleEvidence(row) {
  const sku = text(row.platformSku), skc = text(row.platformSkc);
  const purchases = row.erpCatalogPurchases ?? [];
  const own = purchases.filter(purchase => sku && text(purchase.platformSku)
    && canonicalPlatformSku(purchase.platformSku) === canonicalPlatformSku(sku)
    && (!purchase.platformSkc || !skc || canonicalPlatformSkc(purchase.platformSkc) === canonicalPlatformSkc(skc))
    && (!purchase.workspaceId || !row.workspaceId || purchase.workspaceId === row.workspaceId));
  const specs = [...new Set(own.map(p => text(p.purchaseCatalog?.purchaseSpecificationAndModel1688 || p.purchaseCatalog?.model1688)).filter(Boolean))];
  const attribute = !row.attributeConflict && text(row.attribute);
  // A wrong SKU/model field must never substantiate a stripped title.
  const unrelated = purchases.some(p => p.purchaseCatalog && (text(p.purchaseCatalog.purchaseSpecificationAndModel1688)
    || text(p.purchaseCatalog.model1688) || text(p.purchaseCatalog.specificationAndModel)));
  return { specs, ...evidenceValues(attribute || '',specs), comparable: Boolean(attribute || specs.length || !unrelated) };
}

function segments(title, evidence, keepCommonWords) {
  const spans = [];
  const asciiFold = value => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const haystack = asciiFold(title);
  function collect(pattern, axis) {
    for (const match of title.matchAll(pattern)) spans.push({start:match.index, end:match.index+match[0].length, axis});
  }
  collect(colors,COLOR); collect(sizes,SIZE); collect(pack,PACK); collect(style,STYLE); collect(measurement,SIZE);
  for (const [token,axis] of evidence.values) {
    const needle = asciiFold(token);
    for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle,at+needle.length)) {
      const end = at+needle.length;
      if (/^[a-z\d]/i.test(token) && /[a-z\d]/i.test(title[at-1] ?? '')) continue;
      // Some ERP titles attach a single-piece marker directly to a size.
      // Treat it as one trailing option only with same-SKU evidence. The
      // caller still requires matching votes from different sibling SKUs.
      if (axis === SIZE && /^(?:X{0,4}[SL]|M|mini)$/i.test(token)
        && /^1(?:个|件|pc)$/i.test(title.slice(end)) && /\p{Script=Han}$/u.test(title.slice(0,at))
        && !protectedValue.test(title.slice(0,at))) {
        spans.push({start:at, end:title.length, axis, attested:true});
        continue;
      }
      if (/[a-z\d]$/i.test(token) && /[a-z\d]/i.test(title[end] ?? '')) continue;
      if (axis === SIZE && /^(?:型|形|系列)/u.test(title.slice(end))) continue;
      if (token.length === 1 && axis === COLOR && at > 0 && !edgeSeparator.test(title[at-1])) continue;
      const ending = axis === COLOR && keepCommonWords ? token.match(hue)?.[0] : '';
      // Suppliers also put the entire product subject in a colour field.
      // Try retaining it when siblings differ only by an attested size.
      if (axis === COLOR && keepCommonWords && !ending) {
        const finish = /^[黑白红蓝绿黄紫粉灰棕橙米银金杏]{2,4}(?=(?:整|全)(?:套|组))/u.exec(token);
        if (finish) spans.push({start:at,end:at+finish[0].length,axis,attested:true});
        continue;
      }
      const keep = ending && token.length-ending.length >= 3 ? token.length-ending.length : 0;
      spans.push({start:at+keep,end,axis,attested:true});
    }
  }
  for (const word of evidence.bracketed) {
    for (const [left,right] of [['(',')'],['[',']'],['【','】']]) {
      const literal = left+word+right, at = title.indexOf(literal);
      if (at >= 0) spans.push({start:at,end:at+literal.length,axis:STYLE});
    }
  }
  spans.sort((a,b) => a.start-b.start || b.end-a.end || Number(!!b.attested)-Number(!!a.attested));
  const selected = [];
  for (const span of spans) if (!selected.length || span.start >= selected.at(-1).end) selected.push(span);
  return selected;
}

function withoutFacets(title, spans, mask) {
  let start = 0, output = '';
  for (const span of spans) {
    if (!(span.axis & mask) && !(span.axis === COLOR && span.attested)) continue;
    output += title.slice(start,span.start) + '\0';
    start = span.end;
  }
  return (output + title.slice(start))
    .replace(/\([\s·,，、+/_\0-]*\)|\[[\s·,，、+/_\0-]*\]/gu, group => group.includes('\0') ? '\0' : group)
    .replace(/(?:[\s·,，、+:：/|_-]*\0)+[\s·,，、+:：/|_-]*/gu, (gap, at, original) =>
      /[a-z\d]/i.test(original[at-1] ?? '') && /[a-z\d]/i.test(original[at+gap.length] ?? '') ? ' ' : '')
    .trim();
}

// A color, pack or size can describe a SKU without naming the product itself.
export function variantOnly(title, evidence) {
  if (/^(?:[-—/]+|未命名商品|未建立商品档案|未维护|未填写|暂无(?:名称)?|默认(?:规格)?|均码|N\/?A|NULL)$/iu.test(title)) return true;
  // A supplier's free-form option may itself be a genuine product title.
  // Only discard an entire label when the independent format identifies it.
  const facts = segments(title,{values:new Map(),bracketed:[]},false);
  return facts.length > 0 && !withoutFacets(title,facts,PACK|COLOR|SIZE|STYLE)
    || /^(?:X{0,4}[SL]|M|mini)$/iu.test(title) && evidence.values.has(title);
}

// Try whole options and their precise color endings. Each pass considers at
// most 16 facet combinations regardless of how many sibling SKUs there are.
export function titleHypotheses(title, evidence) {
  const options = new Set([title]);
  if (!evidence.comparable || /型号/u.test(title)) return options;
  const mix = colorMix.exec(title);
  if (mix) {
    const subject = title.slice(mix[0].length).trim();
    if (isSubject(subject) && !subject.startsWith('+')) options.add(subject);
  }
  for (const keepCommonWords of [false,true]) {
    const spans = segments(title,evidence,keepCommonWords);
    const present = spans.reduce((bits,span) => bits | span.axis, 0);
    const masks = [present & PACK];
    for (const axis of axes) {
      if (axis !== PACK && (present & axis)) masks.push(...masks.map(mask => mask | axis));
    }
    for (const mask of masks) {
      const name = withoutFacets(title,spans,mask);
      if (isSubject(name)) options.add(name);
    }
  }
  return options;
}
