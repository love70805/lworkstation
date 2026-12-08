import MetricAmount from './MetricAmount';

export default function SummaryMetric({ label, value, detail, icon: Icon, tone, className = '' }) {
  return <section className={`summary-metric ${className}`}>
    <div className="summary-metric-label"><Icon size={16} aria-hidden="true" data-tone={tone} /><span>{label}</span></div>
    <MetricAmount>{value}</MetricAmount>
    {detail && <small>{detail}</small>}
  </section>;
}
