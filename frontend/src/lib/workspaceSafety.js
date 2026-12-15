import {getDesktopRuntime,isDesktopRuntime} from './desktopRuntime';
import {withBackupRequest} from './workspaceBackupDownload';
export async function callWorkspaceSafety(method,input,{optional=false}={}) {
  const runtime=getDesktopRuntime();
  if(!isDesktopRuntime(runtime)||typeof runtime[method]!=='function') {
    if(optional)return null;
    throw new Error('完整备份保护需要新版桌面工作站，请升级并重启后重试。');
  }
  const receipt=await runtime[method](input);
  if(receipt?.ok!==true)throw new Error(receipt?.error||'完整备份或恢复未完成。');
  return receipt;
}
export async function prepareDesktopRestore(snapshot,currentPayload,targetPayload) {
  const receipt=await withBackupRequest(currentPayload,(_,current)=>
    withBackupRequest({...targetPayload,desktopInbox:undefined},(_,target)=>
      callWorkspaceSafety('prepareInboxRestore',{snapshot,currentWorkspace:{fileName:'before-restore.json',...current},
        targetWorkspace:{fileName:'restore-target.json',...target}})));
  if(!receipt?.ok||!receipt.id)throw new Error('桌面恢复保护未就绪，未恢复数据。');
  return receipt;
}
