// Long monetary values must remain legible inside a summary card.
export default function MetricAmount({ children }) {
  if (typeof children !== 'string' || children.length < 12) return <strong>{children}</strong>;
  return <strong className="metric-amount" title={children}>
    <span style={{ '--characters': children.length }}>{children}</span>
  </strong>;
}
