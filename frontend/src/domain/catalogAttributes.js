import { canonicalPlatformSku } from './identifiers';

const text = value => String(value ?? '').normalize('NFKC').trim();
const named = /^(颜色|色号|尺码|尺寸|规格|型号|款式)\s*:\s*(.+)$/u;
const generic = /^(?:多色|均码|默认|默认款|通用)$/u;
const letterCode = /^[A-Za-z][A-Za-z0-9]{0,7}$/;
const size = /^(?:均码|[XSML]{1,4}|[2-9]XL|[大中小]号|\d+(?:\.\d+)?(?:mm|cm|ml|厘米|毫米|毫升))$/i;

function role(part) {
  if (part === '多色') return 'palette';
  if (size.test(part)) return 'size';
  if (generic.test(part)) return 'default';
  if (/^[\p{Script=Han}]{1,6}色$|^(?:透明|Black|White|Pink|Blue|Red|Green|Yellow|Purple|Grey|Gray)$/iu.test(part)) return 'color';
  if (/^\d+\s*(?:pcs?|sets?|件|个|套)(?:装)?$/i.test(part)) return 'pack';
  if (/^[A-Za-z0-9]+$/.test(part)) return 'code';
  if (/\p{Script=Han}/u.test(part)) return 'description';
  return null;
}

// Never sort a range, two real colours, duplicate axes, or free prose.
// A platform may place the specific colour in its "size" field and export
// the parent label 多色 before or after that field.
function dimensions(raw) {
  let parts = raw.split(/\s*[-;|]\s*/).map(text);
  // An empty option can sit between a colour and a style, or at the end.
  // Never collapse numeric ranges, model punctuation or repeated axes.
  if (parts.length === 3 && parts.includes('') && !raw.startsWith('-') && !/[;|]/.test(raw)) {
    const filled = parts.filter(Boolean);
    if (filled.length === 2 && filled.some(part => role(part) === 'color') && filled.some(value => isStyle({ value }))) parts = filled;
  }
  if (parts.length < 2 || parts.length > 4 || !parts.every(Boolean)) return null;
  const fields = parts.map(part => named.exec(part));
  if (fields.some(Boolean)) {
    if (!fields.every(Boolean) || new Set(fields.map(field => field[1])).size !== parts.length) return null;
    return fields.map(([, key, value]) => ({ key, value: value.trim() }));
  }
  if (parts.some(part => part.includes(':'))) return null;
  const roles = parts.map(role);
  if (!roles.every(Boolean) || new Set(roles).size !== parts.length) return null;
  if (parts.length === 4 && !(parts.includes('均码') && roles.includes('pack')
    && parts.some(value => isStyle({ value })) && roles.some(key => ['color', 'palette', 'description'].includes(key)))) return null;
  const hasDefault = parts.some(part => generic.test(part));
  const numeric = parts.some(part => /^\d+$/.test(part));
  if (numeric && (parts.length === 3 || parts.every(part => /^\d/.test(part)))) return null;
  const packLabel = parts.length === 2 && roles.includes('pack');
  if (roles.includes('description') && !hasDefault && !packLabel && !parts.some(part => letterCode.test(part))) return null;
  if (parts.length === 3 && !hasDefault && !roles.includes('color')) return null;
  return parts.map(value => ({ key: '', value }));
}

export function catalogAttributeKey(value) {
  const raw = text(value);
  const fields = dimensions(raw);
  if (!fields) return JSON.stringify(['literal', raw]);
  // A bare 默认 is an optional placeholder after the same pack. An
  // explicitly labelled field, a size or a second colour remains material.
  const comparable = fields.length === 3 && fields.every(field => !field.key)
    && fields.some(field => role(field.value) === 'pack')
    && fields.some(field => ['color', 'description'].includes(role(field.value)))
    ? fields.filter(field => field.value !== '默认') : fields;
  return JSON.stringify(['dimensions', ...comparable.map(field => field.key ? field.key + ':' + field.value : field.value).sort()]);
}

function isStyle({ key, value }) {
  return /^[a-z]$/i.test(value) && (key === '款式' || (!key && !size.test(value)));
}

function duplicates(values) {
  const seen = new Set(), repeated = new Set();
  for (const value of values) {
    const label = text(value);
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return repeated;
}

// Derive reading labels for the entire SKC before filtering or collapsing rows.
// A single common style may occur at either end. Keep the specific option,
// including its size, model and pack, without changing the saved fields.
export function catalogVariantLabels(variants, edits = {}) {
  const styles = new Set();
  const options = variants.map(variant => {
    const raw = String(variant.attribute ?? '');
    const fields = dimensions(text(raw));
    if (!fields) return { raw };
    const style = fields.find(isStyle)?.value;
    if (style) styles.add(style);
    const key = variant.canonicalPlatformSku || (text(variant.platformSku) && canonicalPlatformSku(variant.platformSku));
    if (edits?.[key]?.attribute || variant.manualAttribute || variant.attributeConflict || variant.platformSkcConflict) return { raw };
    const concrete = fields.filter(field => !generic.test(field.value) && !isStyle(field));
    // Keep colour before size/count even when the ledger supplied it last.
    const order = field => ['size', 'pack'].includes(role(field.value)) ? 1 : 0;
    const label = concrete.sort((a, b) => order(a) - order(b)).map(field => field.value).join('-');
    return { raw, style, label: label || style || raw };
  });
  const short = options.map(option => option.label ?? option.raw);
  const ambiguous = duplicates(short);
  const labels = options.map(({ style }, i) =>
    style && style !== short[i] && (styles.size > 1 || ambiguous.has(text(short[i])))
      ? style + '-' + short[i] : short[i]);
  // A restored original can itself be another SKU's short label.
  const repeated = duplicates(labels);
  const originals = new Set(options.map(option => text(option.raw)));
  return labels.map((label, i) =>
    repeated.has(text(label)) || originals.has(text(label)) ? options[i].raw : label);
}
