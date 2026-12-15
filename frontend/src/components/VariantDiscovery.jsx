import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { liveQuery } from 'dexie';
import { ScanSearch, CheckCircle2 } from 'lucide-react';
import { Badge, Button, Modal } from './UI';
import { useErpCollectionTasks } from '../hooks/useErpCollectionTasks';
import { db } from '../data/db/clientDatabase';
import { controlErpCollectionTask } from '../lib/erpInboxTransport';
import { discoveryKey, prepareProductArchiveCollection, requestPrestorageCatalog } from '../data/repositories/erpCatalogRepository';
import { confirmVariantDiscovery, readVariantDiscovery } from '../data/repositories/variantDiscoveryRepository';
import { erpCollectionPresentation, catalogTaskScope } from '../domain/erpCollectionStatus';
import '../styles/variantDiscovery.css';

const label = { existing:'已登记', excluded:'已排除', traffic:'引流', new:'新增', conflict:'待核对' };
const token = (group, row) => JSON.stringify([group.batchId, group.productId, row.id]);

function VariantRow({row, group, chosen, toggle}) {
  const checked = chosen.get(token(group,row)) ?? row.kind === 'new';
  return <label className="variant-discovery-row">
    <input type="checkbox" aria-label={`加入 ${row.platformSku}`} disabled={!row.selectable}
      checked={row.selectable && checked} onChange={e=>toggle(token(group,row),e.target.checked)} />
    <span><strong>{row.attribute || row.productName || '规格未填写'}</strong>
      <small>{row.productName || 'ERP 未提供品名'}{row.hasSalesRows ? ' · 有销售记录' : ' · 未查到销售记录'}</small>
      {row.issue && <small className="variant-warning">{row.issue}</small>}
      {row.manual && !row.issue && row.kind==='existing' && <small>已人工保留</small>}
      {row.kind==='excluded' && <small>原选择保留，可在商品详情中恢复。</small>}
      {row.kind==='new' && <small>加入后可补取资料，售价和参考成本待核对。</small>}
    </span>
    <span className="variant-discovery-code">平台 {row.platformSku}<small>仓库 {row.warehouseSkus.join('、')}</small>
      <small>{row.platform || '平台待核'} · {row.storeName || row.storeId || '店铺待核'}</small>
    </span>
    <Badge tone={row.issue ? 'warning' : row.kind === 'new' ? 'success' : 'neutral'}>{label[row.kind]}{row.traffic && row.kind !== 'traffic' ? ' · 引流' : ''}</Badge>
  </label>;
}

function VariantGroup({group, chosen, toggle, retry, disabled}) {
  const visible = group.rows.filter(row=>!row.traffic || row.issue);
  const traffic = group.rows.filter(row=>row.traffic && !row.issue);
  const rowView = row => <VariantRow key={row.id} {...{row,group,chosen,toggle}}/>;
  const normal = visible.filter(row=>row.kind==='new').length;
  const issues = group.rows.filter(row=>row.issue).length;
  return <section className="variant-discovery-group">
    <header><span><strong>{group.name || group.platformSkc}</strong>
      <small>店铺 {group.store} · {group.platformSkc} {group.generatedAt && ' · ERP 映射 ' + new Date(group.generatedAt).toLocaleString('zh-CN')}</small></span>
      {group.complete ? <Badge tone="success">整款映射已查完</Badge> :
        <Button variant="ghost" disabled={disabled} onClick={()=>retry(group.productId)}>重查此款</Button>}
    </header>
    {group.stale ? <p className="variant-warning">档案已变化，请重新查询。</p> : <>
      <p>已登记匹配 {group.matched}/{group.registeredCount}　平台 SKU {group.rows.length} 个　仓库 SKU {group.warehouseCount} 个　新增正常规格 {normal} 个{issues>0 && `　待核对 ${issues} 个`}</p>
      {!group.complete && <p className="variant-warning">{group.rows.length ? '目录或映射未查完' : '未取得本款映射'}，重查成功后才能加入。</p>}
      {group.missing.length>0 && <p className="variant-warning">本次未找到 {group.missing.join('、')}，原规格保留。</p>}
      {visible.map(rowView)}
      {traffic.length>0 && <details><summary>引流规格（{traffic.length}） · 默认保留原选择</summary>{traffic.map(rowView)}</details>}
    </>}
  </section>;
}

function Preview({workspaceId, scope, onClose}) {
  const tasks = useErpCollectionTasks(workspaceId);
  const [data,setData] = useState(null), [error,setError] = useState('');
  const [busy,setBusy] = useState(false), lock = useRef(false);
  const [chosen,setChosen] = useState(new Map()), [message,setMessage] = useState('');
  const [added,setAdded] = useState(null), [taskId,setTaskId] = useState('');
  const [revision,reload] = useState(0);
  const runtime = window.shopeersDesktopRuntime;
  const running = tasks.tasks.some(task=>{
    const view=erpCollectionPresentation(task);
    return view.running || view.state==='queued';
  });
  const task = tasks.tasks.find(row=>row.taskId===taskId)
    ?? tasks.tasks.find(row=>row.discoverVariants && data?.requests.includes(row.requestId) && row.status!=='completed');
  const status = task && erpCollectionPresentation(task);
  const progress = task && catalogTaskScope(task);
  const login = status?.state==='waiting_login';
  const disabled = busy || running || tasks.loading || login || Boolean(tasks.error);
  useEffect(()=>{
    let current = true, serial = 0;
    const ids = scope.map(group=>group.productId);
    const subscription = liveQuery(()=>db.settings.bulkGet(ids.map(id=>discoveryKey(workspaceId,id)))).subscribe({
      next:async markers=>{
        const index=++serial;
        try {
          const result=await readVariantDiscovery(workspaceId,ids);
          if (current && serial===index) setData({...result, requests:markers.filter(Boolean).map(m=>m.requestId)});
        } catch (cause) { if(current && serial===index){setData(null);setError(cause.message);} }
      },
      error:cause=>{if(current)setError(cause.message);},
    });
    return ()=>{current=false;subscription.unsubscribe();};
  },[workspaceId,scope,revision]);

  async function perform(action, allowPause=false) {
    if (lock.current || busy || (!allowPause && disabled)) return;
    lock.current=true;setBusy(true);setError('');
    try {await action();}
    catch(cause){setError(cause.message);reload(v=>v+1);}
    finally {lock.current=false;setBusy(false);tasks.refresh();}
  }
  const control = resume=>perform(async()=>{
    if (resume) await prepareProductArchiveCollection(task);
    await controlErpCollectionTask(task.taskId, {workspaceId, action:resume?'request_resume':'pause',
      requestId:task.requestId, scopeHash:task.scopeHash, filters:task.filters,
      ...(resume ? {mode:'catalog',catalogMode:'on_demand',refreshCatalog:false} : {})});
    if (resume) {
      const result = await runtime.startErpCollection({workspaceId,ledgerId:null,requestId:task.requestId,mode:'catalog'});
      if (!result?.ok) throw new Error(result?.error || '请检查登录后继续查询。');
      setTaskId(result.taskId);
    }
  }, !resume);
  const launch = (groups,discoverVariants=true)=>perform(async()=>{
    setMessage('');
    const {request,skipped} = await requestPrestorageCatalog({workspaceId,groups,discoverVariants});
    const result=await runtime.startErpCollection({workspaceId,ledgerId:null,requestId:request.id,mode:'catalog'});
    if(!result?.ok || !result.taskId)throw new Error(result?.error || '查询未启动，请检查 ERP 登录后重试。');
    setTaskId(result.taskId);
    setMessage(`${discoverVariants?'同款查询':'补取资料'}已启动 · ${request.platformSkcs.length} 款${skipped?' · 跳过 '+skipped+' 款缺少店铺或归属依据的商品':''}`);
  });
  const selections = (data?.groups??[]).map(group=>({
    productId:group.productId, requestId:group.requestId, batchId:group.batchId, updatedAt:group.updatedAt,
    skus:group.rows.filter(r=>r.selectable && (chosen.get(token(group,r)) ?? r.kind==='new')).map(r=>r.id),
  })).filter(group=>group.skus.length);
  const count=selections.reduce((n,s)=>n+s.skus.length,0);
  const save=()=>perform(async()=>{
    const rows=await confirmVariantDiscovery(workspaceId,selections);
    setAdded(rows);setMessage('');setTaskId('');
  });
  const unavailable = error || tasks.error || task?.error;
  const absent = data?.waiting > 0 && data.groups.length > 0
    ? scope.filter(item=>!data.groups.some(group=>group.productId===item.productId)) : [];
  return <Modal open title="查找同款规格" size="large" className="variant-discovery" onClose={busy?undefined:onClose}
    description={`当前范围 ${scope.length} 款 · 按店铺和 SKC 查找 ERP 映射，未售规格也可加入。`}
    footer={<>
      <Button disabled={busy} onClick={onClose}>{added?'完成':'关闭'}</Button>
      {added ? added.length>0 && !taskId && <Button variant="primary" loading={busy} disabled={disabled} onClick={()=>launch(added,false)}>补取新增规格资料</Button> :
        <><Button variant={data?.groups.length?'secondary':'primary'} disabled={disabled} loading={busy} onClick={()=>launch(scope)}>{data?.groups.length?'重新查询':'开始查询'} · {scope.length} 款</Button>
        {data?.groups.length>0 && <Button variant="primary" disabled={disabled || !count} onClick={save}>加入 {count} 个规格</Button>}</>}
    </>}>
    {unavailable && <p role="alert" className="variant-warning">{String(unavailable.message||unavailable)}</p>}
    {message && <div role="status">{message}{task?.status==='completed' ? ' · 已结束' : ''}</div>}
    {task && task.status!=='completed' && <div className="variant-discovery-note" role="status">
      <span>{login ? '登录 ERP 后自动继续' : status.title} · 已检查 {progress.checked} / {progress.total} 款
        {task.pauseReason?.message && <small>{task.pauseReason.message}</small>}</span>
      {login && <Button onClick={()=>runtime.openErpLogin()}>登录 ERP</Button>}
      {(status.running || status.state==='queued') && <Button disabled={busy || task.status==='pausing'} onClick={()=>control(false)}>暂停查询</Button>}
      {status.canResume && !login && <Button disabled={disabled} onClick={()=>control(true)}>继续查询</Button>}
    </div>}
    {running && !status?.running && status?.state!=='queued' && <p role="status">其他 ERP 任务正在进行，结束后可查询。</p>}
    {added ? <div className="variant-discovery-note"><CheckCircle2 size={20}/>已加入 {added.reduce((n,g)=>n+g.variants.length,0)} 个规格。可继续补取图片、供应商和采购参考，缺少的售价或参考成本可稍后填写。</div> : <>
      {!data?.groups.length ? <div className="variant-discovery-note">{!data && !error ? '正在读取最近的查询…' : status?.running ? '正在查询，收到回执后显示结果。关闭窗口后可回来查看。' : '仅查询选定商品的映射。新增正常规格会默认勾选，确认前不会写入商品。'}</div> :
        <p>显示各款最近的查询结果。新增正常规格默认勾选，已保存的资料和人工选择将保留。映射查完后仍需核对资料缺项。</p>}
      {data?.waiting>0 && (taskId || data.requests.length>0) && <p role="status">{data.waiting} 款尚无已确认回执。
        {absent.length>0 && !running && <Button variant="ghost" disabled={disabled} onClick={()=>launch(absent)}>仅查这 {absent.length} 款</Button>}</p>}
      {data?.groups.map(group=><VariantGroup key={group.productId} group={group} chosen={chosen}
        toggle={(key,value)=>setChosen(prev=>new Map(prev).set(key,value))}
        disabled={disabled} retry={id=>launch(scope.filter(g=>g.productId===id))}/>)}
    </>}
  </Modal>;
}

export default function VariantDiscovery({ workspaceId, groups, disabled=false }) {
  const [scope,setScope]=useState(null);
  if(!window.shopeersDesktopRuntime?.startErpCollection || !workspaceId) return null;
  return <>
    <Button icon={ScanSearch} disabled={disabled || !groups?.length} onClick={()=>setScope(groups.map(({productId,platformSkc})=>({productId,platformSkc})))}>
      查找同款规格</Button>
    {scope && createPortal(<Preview key={workspaceId} workspaceId={workspaceId} scope={scope} onClose={()=>setScope(null)}/>,document.body)}
  </>;
}
