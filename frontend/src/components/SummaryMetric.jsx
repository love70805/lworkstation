import MetricAmount from './MetricAmount';
import { ArrowUpRight } from 'lucide-react';

export default function SummaryMetric({ label, value, detail, icon: Icon, tone, className = '', onOpen, actionLabel }) {
  const Root = onOpen ? 'button' : 'section';
  return <Root data-tone={tone} className={`summary-metric ${className}`} type={onOpen ? 'button' : undefined} onClick={onOpen} title={onOpen ? actionLabel : undefined}>
    <span className="summary-metric-label"><Icon size={16} aria-hidden="true" data-tone={tone} /><span>{label}</span>
      {onOpen && <ArrowUpRight className="metric-action" size={15} aria-hidden="true" />}
    </span>
    <MetricAmount>{value}</MetricAmount>
    {detail && <small>{detail}</small>}
  </Root>;
}
