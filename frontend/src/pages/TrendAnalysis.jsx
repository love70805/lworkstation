import { useLocation, useNavigate } from 'react-router-dom';
import { ChartNoAxesCombined } from 'lucide-react';
import { Panel, Button, EmptyState } from '../components/UI';
import { useWorkspaceLedgerScope } from '../lib/useWorkspaceLedgerScope';
import { productProfitHref } from '../lib/trendNavigation';
import AppShell from '../components/AppShell';
import SalesAnalytics from './SalesAnalytics';

export default function TrendAnalysis() {
  return <AppShell pageClass="trend-page"><AnalysisContent /></AppShell>;
}

function AnalysisContent() {
  const { ready, context, retry } = useWorkspaceLedgerScope(undefined, { home: true });
  const navigate = useNavigate();
  const location = useLocation();
  if (!ready) return <Panel><p role="status">正在读取趋势范围…</p></Panel>;
  if (context.error) return <Panel><p role="alert">{context.error}</p>
    <Button onClick={retry}>重试</Button><Button onClick={()=>navigate('/ledger')}>月度账本</Button></Panel>;
  const { selected, ledgers, workspaceId, stores, store } = context;
  if (!selected) return <Panel><EmptyState icon={ChartNoAxesCombined} title="暂无趋势数据"
    description="导入销售台账后，可按日或按月对比各店铺的销售与利润。"
    action={<Button variant="primary" onClick={()=>navigate('/import-preview')}>导入月度台账</Button>} /></Panel>;

  const entry = location.state?.trendEntry ?? location.key;
  const trendOrigin = { entry, href:'/trends?' + new URLSearchParams({ledger:selected.id}), workspaceId };
  function openProduct(product, scope) {
    const params = new URLSearchParams({product,ledger:scope.ledgerId});
    if (scope.mode) params.set('mode',scope.mode);
    for (const name of scope.stores) params.append('store',name);
    navigate('/products/edit?' + params, {state:{trendOrigin}});
  }
  return <section className="trend-analysis-page" aria-label="趋势分析">
    <SalesAnalytics {...{workspaceId,ledgers,stores,store}} ledgerId={selected.id} historyEntry={entry}
      onOpenProfit={scope => navigate(productProfitHref(scope),{state:{trendOrigin}})} onOpenProduct={openProduct}/>
  </section>;
}
