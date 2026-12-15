const { isAllowedWorkspaceUrl } = require('./workspace-navigation.cjs');
const { checkBackupFile,createBackupSaver,validateBackupRequest } = require('./workspace-backup.cjs');
const { createWorkspaceSafety } = require('./workspace-safety.cjs');
const { createBackupTransfers } = require('./workspace-backup-stream.cjs');

function isTrustedWorkspaceSender(event, contents, devUrl) {
  return Boolean(contents && !contents.isDestroyed() && event.sender === contents
    && event.senderFrame === contents.mainFrame
    && isAllowedWorkspaceUrl(event.senderFrame?.url, devUrl));
}

function registerWorkspaceSystemIpc({ ipcMain, getContents, getWindow, getLifecycle, dialog, devUrl, operations, backupDirectory, manualBackupDirectory, transferDirectory, productName, getInboxService, diagnostics }) {
  let activeEvent;
  const trusted = event => isTrustedWorkspaceSender(event, getContents(), devUrl);
  const transfers = createBackupTransfers(transferDirectory, operations);
  if (transferDirectory) void transfers.cleanInterrupted().catch(() => {});
  ipcMain.handle('workspace:backup-chunk', async (event,input) => {
    if (!trusted(event)) return {ok:false,error:'无效的工作站请求。'};
    if (!transferDirectory) return {ok:false,error:'本机备份目录未就绪。'};
    try { return await transfers.transfer(event.senderFrame,input); }
    catch (error) { return {ok:false,error:error.message}; }
  });
  ipcMain.handle('workspace:read-runtime-diagnostics', event => {
    if (!trusted(event) || !diagnostics) return { ok:false };
    try { return { ok:true, report:diagnostics.snapshot() }; }
    catch { return { ok:false }; }
  });
  let safetyEvent;
  const safety=backupDirectory&&getInboxService?createWorkspaceSafety({directory:backupDirectory,getInboxService,operations,isTrusted:()=>trusted(safetyEvent||{}),saveBackup:input=>save(input)}):null;
  async function runSafety(event,method,...args) {
    if(!trusted(event))return {ok:false,status:'failed',error:'无效的工作站请求。'};
    if(safetyEvent)return {ok:false,status:'failed',error:'已有本机备份或恢复正在进行。'};
    safetyEvent=event;
    try {
      if(!safety)throw new Error('完整备份接口尚未就绪，请升级并重启工作站。');
      const result=await safety[method](...args);
      if(!trusted(event))throw Object.assign(new Error('工作站已离开当前页面，请重新打开并检查操作结果。'),{clearStarted:method==='clear'});
      return result;
    }catch(e){return {ok:false,status:'failed',error:e.message,clearStarted:e.clearStarted===true};}
    finally{safetyEvent=null;}
  }
  ipcMain.handle('workspace:clear-inbox-data', async (event,input) => {
    if (!trusted(event)) return { ok: false, error: '无效的工作站请求。' };
    return runSafety(event,'clear',input);
  });
  ipcMain.handle('workspace:prepare-inbox-restore', async (event,input) => {
    if (!trusted(event)) return {ok:false,error:'无效的工作站请求。'};
    try {
      return await transfers.use(event.senderFrame, input?.currentWorkspace, currentWorkspace =>
        transfers.use(event.senderFrame, input?.targetWorkspace, targetWorkspace =>
          runSafety(event,'prepareRestore',{snapshot:input?.snapshot,currentWorkspace,targetWorkspace})));
    } catch (error) { return {ok:false,status:'failed',error:error.message}; }
  });
  for(const [channel,method] of Object.entries({'recover-inbox-restore':'recoverRestore','finish-inbox-restore':'finishRestore'})) {
    ipcMain.handle(`workspace:${channel}`,async(event,input)=>{
      return runSafety(event,method,input);
    });
  }
  const save = createBackupSaver({
    defaultDirectory: manualBackupDirectory, productName,
    // The IPC handler validates incoming JSON. Recheck the size and filename
    // after appending the desktop snapshot without reparsing the entire file.
    validateRequest: checkBackupFile,
    showSaveDialog: options => dialog.showSaveDialog(getWindow(), options),
    isTrusted: () => trusted(activeEvent || {}), operations,
  });
  ipcMain.handle('workspace:save-backup', async (event, input, captureId) => {
    if (!trusted(event)) return { status: 'failed', error: '无效的工作站请求。' };
    // A single sender can have only one active native save dialog.
    if (activeEvent) return { status: 'failed', error: '已有备份正在保存，请完成后再试。' };
    activeEvent = event;
    try {
      return await transfers.use(event.senderFrame, input, async request => {
        const {payload}=validateBackupRequest(request);
        if(payload.format!=='shopeers-local-backup')return save(request);
        const onCaptured=Number.isSafeInteger(captureId)?()=>{
          if(trusted(event))event.senderFrame.send('workspace:backup-captured',captureId);
        }:undefined;
        return runSafety(event,'exportBackup',request,payload,onCaptured);
      });
    }catch(error){return {status:'failed',error:error.message};}
    finally { activeEvent = null; }
  });
  ipcMain.handle('workspace:get-close-behavior', event => {
    if (!trusted(event)) return { ok: false, error: '无效的工作站请求。' };
    const state = getLifecycle()?.getState();
    return state ? { ok: true, closeBehavior: state.closeBehavior, trayAvailable: state.trayAvailable } : { ok: false, error: '桌面设置尚未就绪。' };
  });
  ipcMain.handle('workspace:set-close-behavior', (event, behavior) => {
    if (!trusted(event)) return { ok: false, error: '无效的工作站请求。' };
    try {
      const lifecycle = getLifecycle();
      if (!lifecycle) throw Error('桌面设置尚未就绪。');
      lifecycle.setCloseBehavior(behavior);
      const state = lifecycle.getState();
      return { ok: true, closeBehavior: state.closeBehavior, trayAvailable: state.trayAvailable };
    } catch (error) { return { ok: false, error: error.message }; }
  });
}

module.exports = { isTrustedWorkspaceSender, registerWorkspaceSystemIpc };
