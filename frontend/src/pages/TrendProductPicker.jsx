import { useId, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Search, X } from 'lucide-react';
import { findTrendProducts } from '../domain/trendCatalog';

export default function TrendProductPicker({ products, value, onChange, onOpen, loading, error }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const id = useId();
  const input = useRef(null);
  const hits = useMemo(() => open ? findTrendProducts(products, query) : [], [open,products,query]);
  const selected = products.get(value);
  const active = Math.min(index, hits.length - 1);
  function choose(key) {
    setQuery(''); setOpen(false); setIndex(0);
    input.current?.blur();
    onChange(key);
  }
  function handleKey(event) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { setOpen(false); return; }
    if (event.key === 'Enter' && open && hits[active]) {
      event.preventDefault();
      choose(hits[active].product.key);
    }
    if (!['ArrowDown','ArrowUp'].includes(event.key)) return;
    event.preventDefault(); setOpen(true);
    const next = Math.max(0, Math.min(11, hits.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1)));
    setIndex(next);
    document.getElementById(id + '-' + next)?.scrollIntoView?.({block:'nearest'});
  }
  return <div className="trend-product-filter">
    <div className="trend-product-search" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <Search size={16} aria-hidden="true" />
      <input ref={input} type="search" role="combobox" aria-label="按档案查整款" aria-autocomplete="list"
        aria-expanded={open} aria-controls={id} aria-activedescendant={open && active >= 0 ? id + '-' + active : undefined}
        value={query} placeholder={value ? "查商品、规格、SKC 或 SKU" : "按商品名、规格、SKC 或 SKU 查整款"} autoComplete="off"
        onFocus={() => { setOpen(true); setIndex(0); }} onClick={() => setOpen(true)} onKeyDown={handleKey}
        onChange={e => { setQuery(e.target.value); setOpen(true); setIndex(0); }} />
      {open && <div className="trend-product-hits" role="listbox" id={id} aria-label="匹配的档案">
        {hits.slice(0,12).map(({product,variant},i) =>
          <button key={product.key} type="button" tabIndex={-1} role="option" id={id+'-'+i} aria-selected={active===i}
            onMouseDown={event=>event.preventDefault()} onClick={()=>choose(product.key)}>
            <strong>{product.name || product.skc}</strong>
            <span>{product.name && product.skc}{variant ? ' · '+variant[0]+(variant[1].label ? ' · '+variant[1].label : '') : ' · '+product.options.size+' 个 SKU'}</span>
          </button>)}
        {!hits.length && <p>{loading ? '正在读取档案…' : error ? '档案暂时无法读取' : '未找到归属明确的档案'}</p>}
        {hits.length > 12 && <p>共 {hits.length} 款，输入更多关键词可缩小范围</p>}
      </div>}
    </div>
    {value ? <div className="trend-product-active">
      <button type="button" disabled={!selected} onClick={() => onOpen(selected.id, selected.skc)}
        title={[selected?.name, selected?.skc || value].filter(Boolean).join(' · ')} aria-label={'打开商品资料 ' + value}>
          <strong>{selected?.name || selected?.skc || value}</strong><ArrowUpRight size={14}/></button>
      <span>{selected ? '整款汇总 · 仅商品销售' : '按 SKC 汇总 · 档案暂不可用'}</span>
      <button type="button" aria-label="清除商品筛选" onClick={()=>choose(null)}><X size={15}/></button>
    </div> : <span>全部商品</span>}
  </div>;
}
