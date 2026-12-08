import { useEffect, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Modal, SearchInput } from './UI';
import SupplierFilterTable from './SupplierFilterTable';
import { readSupplierGroups, matchImportNumberRule } from '../lib/importSupplierGroups';
import { expandSupplierScopeGroupEntries } from '../domain/supplierFilterPreview';

function SupplierMultiSelect({ options, selection, storeSelection, onChange, workspaceId, scopeRows, store }) {
  const [open, setOpen] = useState(false), [rule, setRule] = useState(null), [groupMessage, setGroupMessage] = useState('');
  const scopeKey = JSON.stringify([workspaceId, store, options]);
  useEffect(() => { setRule(null); setGroupMessage(''); }, [scopeKey]);
  const available = useMemo(() => new Set(options), [options]);
  const selectedSet = useMemo(() => {
    const values = new Set(selection === null ? options : selection ?? []);
    return storeSelection == null ? values : new Set(storeSelection.filter(entry => (store === 'all' || entry.store === store) && values.has(entry.supplierNumber)).map(entry => entry.supplierNumber));
  }, [selection, options, storeSelection, store]);
  const selected = options.filter(value => selectedSet.has(value)), missing = (selection ?? []).filter(value => !available.has(value));
  const label = selection === null && storeSelection == null ? '全部供方货号' : selected.length === 0 ? '未选择供方货号' : selected.length === 1 ? selected[0] : `已选 ${selected.length} 个货号`;
  const groupState = useMemo(() => readSupplierGroups(workspaceId), [workspaceId, open]);
  const rows = useMemo(() => {
    const matching = new Set(matchImportNumberRule(options, rule ?? {}));
    return options.map(supplierNumber => ({ key: supplierNumber, supplierNumber, selected: selectedSet.has(supplierNumber), matched: matching.has(supplierNumber) }));
  }, [options, selectedSet, rule]);
  const select = (values, checked) => {
    setRule(null); setGroupMessage('');
    if (storeSelection != null) {
      const target = new Set(values.map(row => row.supplierNumber));
      const entryKey = row => JSON.stringify([row.store, row.supplierNumber]);
      const allowed = selection === null ? null : new Set(selection ?? []);
      const entries = new Map(storeSelection.filter(entry => !allowed || allowed.has(entry.supplierNumber)).map(entry => [entryKey(entry), entry]));
      for (const row of scopeRows) if ((store === 'all' || row.store === store) && target.has(row.supplierNumber)) {
        if (checked) entries.set(entryKey(row), { store: row.store, supplierNumber: row.supplierNumber });
        else entries.delete(entryKey(row));
      }
      const nextEntries = [...entries.values()];
      onChange([...new Set(nextEntries.map(entry => entry.supplierNumber))].sort(), nextEntries);
      return;
    }
    const next = new Set(selection === null ? options : selection ?? []);
    for (const row of values) if (checked) next.add(row.supplierNumber); else next.delete(row.supplierNumber);
    onChange(next.size === options.length && options.every(value => next.has(value)) ? null : [...next].sort());
  };
  return <div className="profit-multi-select">
    <button type="button" className="profit-multi-select-trigger" aria-label="按供方货号筛选" aria-haspopup="dialog" aria-expanded={open} disabled={!options.length && !missing.length} onClick={() => setOpen(true)}><span>{label}</span><ChevronDown size={16} /></button>
    <Modal open={open} size="large" className="profit-supplier-dialog" title="选择供方货号" description={`${store === 'all' ? '全部店铺' : store} · 当前工作区与账本；搜索和查看已选不会改变范围。`} onClose={() => setOpen(false)} footer={<Button variant="primary" onClick={() => setOpen(false)}>完成选择</Button>}>
      <div className="supplier-group-chips"><strong>常用组</strong>{groupState.groups.map(group => <Button key={group.id} aria-pressed={rule?.id === group.id} onClick={() => {
        const entries = expandSupplierScopeGroupEntries(scopeRows, group, groupState, store).filter(entry => available.has(entry.supplierNumber));
        const values = [...new Set(entries.map(entry => entry.supplierNumber))].sort();
        onChange(values, entries); setRule(group); setGroupMessage(`${group.name}：当前范围匹配 ${values.length} 个完整货号${!values.length ? '，保持空选' : ''}`);
      }}>{group.name}</Button>)}{!groupState.groups.length && <span>可在导入货号筛选中保存常用组。</span>}</div>
      <div className="supplier-scope-actions"><span role="status">已选 {selected.length} / {options.length} 个完整货号</span><Button onClick={() => { setRule(null); setGroupMessage(''); onChange(null); }}>全部货号</Button><Button onClick={() => { setRule(null); setGroupMessage(''); onChange([]); }}>清空选择</Button></div>
      {groupMessage && <p role="status">{groupMessage}</p>}
      {storeSelection != null && <p role="status">逐店范围生效，同一货号在各店的人工例外分别保留。</p>}
      {!!missing.length && <p role="status" className="profit-scope-warning">已选但当前店铺/账本未出现 {missing.length} 个：{missing.slice(0, 30).join('、')}{missing.length > 30 ? '…' : ''}。有效范围仍按原选择，未自动扩大。</p>}
      <SupplierFilterTable compact rows={rows} resetKey={`${workspaceId}/${store}`} onSelect={select} />
    </Modal>
  </div>;
}

export default function ProfitScopeFilters({ filter, stores = [], suppliers = [], onChange, showStore = true, searchCosts = false, workspaceId, scopeRows = [] }) {
  return <div className="profit-filter-bar profit-scope-filters" role="group" aria-label="台账查询范围">
    {showStore ? <label className="profit-scope-field"><span>店铺</span><select className="select-input" aria-label="查询店铺" value={filter.storeFilter} onChange={event => onChange({ storeFilter: event.target.value })}><option value="all">全部店铺</option>{stores.map(store => <option value={store} key={store}>{store}</option>)}</select></label> : null}
    <div className="profit-scope-field"><span>供方货号</span><SupplierMultiSelect options={suppliers} selection={filter.supplierSelection} storeSelection={filter.supplierStoreSelection} onChange={(supplierSelection, supplierStoreSelection) => onChange({ supplierSelection, supplierStoreSelection, supplierScopeError: undefined })} workspaceId={workspaceId} scopeRows={scopeRows} store={filter.storeFilter} /></div>
    <div className="profit-scope-field profit-scope-search"><span>SKC / SKU 搜索</span><SearchInput value={filter.query} onChange={event => onChange({ query: event.target.value })} label="在当前范围搜索 SKC、SKU" placeholder={searchCosts ? "搜索 SKC、SKU、仓库 SKU、供应商或采购单..." : "搜索 SKC、SKU、属性、供方货号或店铺..."} /></div>
    <div role="group" aria-label="明细成本状态" className="segmented-control profit-status-switch">
      <Button aria-pressed={!filter.missingOnly} onClick={() => onChange({ missingOnly: false })}>全部</Button>
      <Button aria-pressed={filter.missingOnly} onClick={() => onChange({ missingOnly: true })}>只看缺成本</Button>
    </div>
    <button className="profit-filter-reset" type="button" onClick={() => onChange({ query: '', storeFilter: 'all', supplierSelection: null, supplierStoreSelection: undefined, missingOnly: false, supplierScopeError: undefined })}>重置筛选</button>
    <p className="profit-scope-help">商品小计、明细和 ERP 采集使用当前筛选。导出包含本月全部店铺。</p>
    {filter.supplierScopeError && <p role="alert" className="profit-scope-warning">{filter.supplierScopeError}</p>}
  </div>;
}
