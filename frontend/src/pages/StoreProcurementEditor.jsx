import { useId, useMemo, useRef, useState } from 'react';
import { Button, Modal, useToast } from '../components/UI';
import SupplementSupplierPicker, { ALL_SUPPLEMENT_MARKERS } from '../components/SupplementSupplierPicker';
import { readProcurementWorkbook } from '../lib/storeProcurementImport';
import { procurementFileStore, procurementItem, procurementSummary } from '../domain/storeProcurement';
import { displayMoney } from '../domain/profitAmounts';
import { previewSalesImports, saveSalesImports } from '../data/repositories/profitRepository';

function fileScope(source, period, defaultStore, stores) {
  const monthRows = source.records.filter(row => row.sourceAddedDate.slice(0,7) === period);
  const markers = [...new Set(monthRows.map(row => row.supplierNumber))].sort();
  const fileStore = procurementFileStore(source.fileName, stores);
  return { source, monthRows, markers, fileStore, store: fileStore || (defaultStore === 'all' ? '' : defaultStore), search: '',
    selection: markers.length === 1 ? markers : [] };
}

function StoreTotals({ shop, priced }) {
  const current = priced && priced.quantity === shop.quantity && priced.revenue === shop.revenue;
  return <div><p><strong>{shop.store}</strong> · {shop.count} 行 · {shop.quantity} 件 · 货款 ¥{displayMoney(shop.revenue)}</p>
    {current ? <p>仓储费 ¥{displayMoney(priced.warehouse)} · {priced.missing
      ? priced.missing + ' 个 SKU 待补成本，代采利润待核算'
      : '商品成本 ¥' + displayMoney(priced.cost) + ' · 代采利润 ¥' + displayMoney(priced.profit)}</p>
      : <p>代采成本与利润待核算</p>}</div>;
}

export default function StoreProcurementEditor({ state, defaultStore = 'all', profits, onImported, onClose }) {
  const { ledger, stores, procurement } = state;
  const period = ledger.period, shopList = 'procurement-stores-' + useId().replace(/:/g,''), { notify } = useToast();
  const [files,setFiles] = useState([]), [plan,setPlan] = useState(null);
  const [busy,setBusy] = useState(false), [error,setError] = useState('');
  const working = useRef(false);
  const draft = useMemo(() => {
    if (!files.length) return { issue: '请选择代采记账文件。' };
    try {
      const items = files.map(f => procurementItem(f.source, { store: f.store, period,
        suppliers: f.selection === ALL_SUPPLEMENT_MARKERS ? f.markers : f.selection }));
      return { items, summary: procurementSummary(items.flatMap(item => item.rows)) };
    } catch (e) { return { issue: e.message }; }
  },[files,period]);

  function update(index, changes) {
    setFiles(current => current.map((file,i) => index === i ? { ...file, ...changes } : file));
    setPlan(null);
    setError('');
  }
  async function run(action) {
    if (working.current) return;
    working.current = true;
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(e.message); setPlan(null); }
    finally { working.current = false; setBusy(false); }
  }
  function selectFiles(event) {
    const selected = Array.from(event.target.files);
    event.target.value = '';
    if (!selected.length) return;
    void run(async () => {
      const next = [];
      for (const file of selected) {
        const source = await readProcurementWorkbook(file);
        if ([...files,...next].some(f => f.source.fileHash === source.fileHash)) throw new Error(file.name + ' 已在本次选择中。');
        next.push({ ...fileScope(source, period, defaultStore, stores), file });
      }
      setFiles([...files,...next]); setPlan(null);
    });
  }
  function submit() {
    void run(async () => {
      if (draft.issue) throw new Error(draft.issue);
      const input = { workspaceId: ledger.workspaceId, period, targetLedgerId: ledger.id, items: draft.items };
      if (!plan) { setPlan(await previewSalesImports(input)); return; }
      const sourceFiles = new Map(files.map(entry => [entry.source.fileHash, entry.file]));
      const result = await saveSalesImports({ ...input, sourceFiles, preview:plan,
        overwriteSignature:plan.requiresOverwrite ? plan.targetSignature : null });
      onImported?.({workspaceId:ledger.workspaceId, ledgerId:ledger.id, batchIds:result.items.map(item => item.batchId).filter(Boolean),
        previousVersion:result.items.some(item => item.status !== 'skipped_duplicate') ? procurement?.version : null});
      notify(result.items.every(item => item.status === 'skipped_duplicate') ? '这些代采明细已登记。' : '代采已导入，正在核对本批 SKU 的成本。');
      onClose();
    });
  }
  return <Modal open size="large" className="report-import" title={period+' · 店铺代采'}
    description="按实际结算月份计入客户货款，并按店铺核算商品成本和仓储费。"
    onClose={() => !working.current && onClose()} footer={<>
      {draft.issue && <p role="status">{draft.issue}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="report-import-buttons"><Button disabled={busy} onClick={onClose}>关闭</Button>
        <Button variant="primary" loading={busy} disabled={busy || Boolean(draft.issue)} onClick={submit}>
          {plan ? plan.requiresOverwrite ? '确认更新代采明细' : '确认导入代采' : '预览代采导入'}</Button></div>
    </>}>
    {procurement?.count > 0 && <details open><summary>本月已导入的代采</summary>{procurement.stores.map(shop =>
      <StoreTotals key={shop.store} shop={shop} priced={profits?.get(shop.store)} />)}</details>}
    <label>选择代采记账表<input type="file" multiple accept=".xlsx" disabled={busy} onChange={selectFiles} /></label>
    <datalist id={shopList}>{stores.map(store => <option key={store} value={store} />)}</datalist>
    {files.map((file,index) => <fieldset key={file.source.fileHash} className="report-source" disabled={busy}>
      <legend>{file.source.fileName}</legend>
      <div className="report-source-scope"><label>归属店铺<input list={shopList} value={file.store} placeholder="选择或输入店铺"
        onChange={event => update(index, { store:event.target.value })} /></label>
        {file.fileStore && <span className="report-source-status">文件名识别为 {file.fileStore}
          {defaultStore !== 'all' && defaultStore !== file.fileStore ? '，当前页筛选的是 '+defaultStore : ''}</span>}</div>
      <p>本月实际结算 {file.monthRows.length} / 文件 {file.source.recordCount} 行
        {file.source.unsettled ? ' · 缺实际结算日期 '+file.source.unsettled+' 行' : ''}
        {file.source.otherTypes ? ' · 其他收支 '+file.source.otherTypes+' 行' : ''}</p>
      {file.markers.length > 0 && <SupplementSupplierPicker markers={file.markers} search={file.search} selection={file.selection}
        groupLabel="选择代采货号" disabled={busy} onSearch={search => update(index,{search})} onChange={selection => update(index,{selection})} />}
      <Button onClick={() => {setFiles(files.filter((_,i) => i !== index));setPlan(null);setError('');}}>移除此文件</Button>
    </fieldset>)}
    {draft.summary && <p role="status">本次选中 {draft.summary.stores.length} 家店 · {draft.summary.count} 行 · {draft.summary.quantity} 件 · 货款 ¥{displayMoney(draft.summary.revenue)}</p>}
    {draft.summary && <p className="report-source-status">确认导入后自动核对所选 SKU 的成本。缺成本时，可在利润核算页只补采这份文件的缺项。</p>}
    {plan && <div aria-label="代采导入预览">{plan.items.map(item => <p key={item.itemId}>{item.storeName} · {item.fileName} · {
      item.status === 'skipped_duplicate' ? '已登记，重复文件将跳过' : '新增 '+item.addedGroupCount+' 组交易，更新 '+item.replacedGroupCount+' 组已有交易'
    }</p>)}</div>}
  </Modal>;
}
