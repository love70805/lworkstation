import { useState } from 'react';
import { Download } from 'lucide-react';
import { downloadSupportLog } from '../lib/supportLog';
import { Button, useToast } from './UI';

export default function SupportLogButton({ caseId }) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  async function save() {
    setSaving(true);
    try {
      const message = await downloadSupportLog(caseId);
      if (toast) toast.notify(message, 'info');
      else setStatus(message);
    } catch {
      const message = '排错日志未能导出。请检查可用空间后重试。';
      if (toast) toast.notify(message, 'error');
      else setStatus(message);
    } finally { setSaving(false); }
  }
  return <>
    <Button type="button" icon={Download} loading={saving} disabled={saving} onClick={save}
      title="保存本机近期错误和操作步骤，不含原表或店名，不会自动上传">导出排错日志</Button>
    {!toast && status && <p role="status">{status}</p>}
  </>;
}
