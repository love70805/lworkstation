import { useEffect, useState } from 'react';
import { Button } from './UI';
import { recordSupport } from '../lib/supportLog';
import { erpCollectionPresentation, hasFinishedCostAttemptWithIssues, isSettledCatalogQuery } from '../domain/erpCollectionStatus';

export default function ErpCollectionLauncher({ workspaceId, ledgerId, requestId, ready, task, onStarted, onRegistrationRetry, mode = 'cost', onStart, onRecollect, recollectReady = false, preparing = false, scopeEmpty = false, supplement = false }) {
  const runtime = globalThis.window?.shopeersDesktopRuntime;
  const [state,setState] = useState(null), [busy,setBusy] = useState(false), [error,setError] = useState('');
  useEffect(() => {
    if (!runtime?.getErpCollection) return;
    let active=true, polling=false;
    const read=async()=>{if(polling)return;polling=true;try{const result=await runtime.getErpCollection();if(active)setState(result);}catch{ /* Collection progress retains transport errors. */ }finally{polling=false;}};
    void read();const timer=setInterval(read,3000);
    return()=>{active=false;clearInterval(timer);};
  },[runtime,requestId]);
  // An acknowledged short query may finish before the desktop status poll.
  const staleProgress = mode === 'catalog' && task?.requestId === requestId && isSettledCatalogQuery(task)
    && ['starting','waiting_ack','reconnecting','ready','running'].includes(state?.status);
  const current=state?.requestId===requestId && !staleProgress ? state : null;
  const syncFailed=current?.status==='sync_error';
  useEffect(() => {
    if (syncFailed) recordSupport('erp_sync', {}, current?.error);
  }, [syncFailed,requestId]);
  if (!runtime?.startErpCollection) return null;
  const catalog = mode === 'catalog';
  const completed=task?.requestId===requestId&&task?.batches?.length&&task.batches.every(batch=>batch.deliveryId);
  const costCompleted = !catalog && !supplement && Boolean(completed);
  const terminalTask=Boolean(task)&&task.requestId===requestId&&['stopped','invalidated'].includes(task.status);
  const boundTask = task?.requestId === requestId ? task : null;
  const finishedWithIssues = !catalog && hasFinishedCostAttemptWithIssues(boundTask);
  const connecting=!finishedWithIssues && !costCompleted && ['starting','waiting_ack','reconnecting','ready'].includes(current?.status);
  const taskView=erpCollectionPresentation(boundTask);
  const actionableHandoff=!costCompleted && !terminalTask && !taskView.running && !task?.runnerId;
  const waitingLogin=actionableHandoff && (current ? current.status==='waiting_login' : taskView.state==='waiting_login');
  const retryConnection=actionableHandoff && (current ? current.status==='sync_error' : taskView.state==='sync_error');
  const running=!finishedWithIssues&&!costCompleted&&!terminalTask&&!waitingLogin&&!retryConnection&&(connecting||current?.status==='running'||taskView.running||taskView.state==='queued');
  const catalogCompleted = catalog && task?.batches?.length && task.batches.every(batch => batch.catalogStatus === 'completed');
  async function start(){
    if(busy || !ready || scopeEmpty || costCompleted || running)return;
    setBusy(true);setError('');
    try{
      let result=supplement && onStart ? await onStart() : waitingLogin ? await runtime.startErpCollection({workspaceId,ledgerId,requestId,mode,checkLogin:true}) : onStart ? await onStart() : await runtime.startErpCollection({workspaceId,ledgerId,requestId,retryFailed:true});
      if(!result?.ok){
        const request=await onRegistrationRetry?.({...result,requestId});
        if(request?.id&&request.id!==requestId) result=await runtime.startErpCollection({workspaceId,ledgerId,requestId:request.id,retryFailed:true});
        if(!result?.ok)throw new Error(result?.error||'采集尚未启动，请重试。');
      }
      setState(result);onStarted?.();
    }catch(error){recordSupport('erp_start', {}, error);setError(error.message);}finally{setBusy(false);}
  }
  return <div className="erp-workspace-launcher">
    {!(onRecollect && (costCompleted || finishedWithIssues)) && <Button variant="primary" loading={busy||preparing} disabled={scopeEmpty||busy||preparing||!ready||running||costCompleted} onClick={start}>{scopeEmpty?'当前范围无需采集':costCompleted?'成本已采集':waitingLogin?'核验登录并继续':retryConnection?'重新连接 ERP':connecting||taskView.state==='queued'?'正在连接 ERP':catalog ? running?'正在获取商品档案':catalogCompleted?'重新获取商品档案':task?.runMode==='catalog'?'继续获取商品档案':'一键获取商品档案':running?'正在采集成本':finishedWithIssues?'补采缺失成本':task?'继续成本核算':'开始成本核算'}</Button>}
    {!catalog && onRecollect ? <Button variant="ghost" disabled={busy||preparing||!recollectReady} onClick={onRecollect}>重新获取 ERP 成本</Button> : null}
    {!scopeEmpty&&connecting&&!terminalTask?<span role="status">任务已发出，正在等待 ERP 确认接收。</span>:null}
    {!scopeEmpty&&current?.status==='sync_error'&&!terminalTask&&!costCompleted?<span role="alert">{current.error||'ERP 接收暂未确认，请重新连接；已送达结果保留。'}</span>:null}
    {!scopeEmpty&&waitingLogin?<><span role="status">请在软件内 ERP 登录，登录后自动继续本次采集。</span><Button onClick={()=>runtime.openErpLogin()}>登录 ERP</Button></>:null}
    {current?.status==='session_changed'||terminalTask?<span role="status">旧任务已停止，已收到的结果保留；请登录 ERP 后重新确认{catalog ? '商品范围' : '成本核算范围'}。</span>:null}
    {error?<span role="alert">{error}</span>:null}
  </div>;
}
