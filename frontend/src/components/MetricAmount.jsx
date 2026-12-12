// The caller owns the precision. Labels and counts are not monetary values.
export default function MetricAmount({ children }) {
  const amount = typeof children === 'string' && /^(-?¥|¥-)[\d,]+(?:\.\d+)?$/.test(children);
  const kind = amount ? (children.includes('-') ? 'negative' : 'amount') : undefined;
  if (typeof children !== 'string' || children.length < 12) return <strong data-money={kind}>{children}</strong>;
  return <strong className="metric-amount" data-money={kind} title={children}>
    <span style={{ '--characters': children.length }}>{children}</span>
  </strong>;
}
