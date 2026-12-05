import { useLayoutEffect, useRef } from 'react';
import { ZoomIn, ZoomOut } from 'lucide-react';

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

// Counts are whole calendar columns. Walking the same list in either direction
// makes zooming reversible even for short months and partial ledgers.
function sizes(max, min, preset) {
  const result = [max];
  for (const end of [preset, min]) {
    const start = result.at(-1);
    if (start <= end) continue;
    const steps = Math.max(1, Math.round(Math.log(start / end) / Math.log(1.25)));
    for (let i = 1; i <= steps; i++) {
      const size = Math.round(start * (end / start) ** (i / steps));
      if (size < result.at(-1)) result.push(size);
    }
  }
  return result;
}

// The offset counts back from the cutoff. A null size tracks available width.
function visible(state, count, min, max) {
  const size = clamp(state?.size ?? max, min, max);
  const start = clamp(count - size - (state?.offset ?? 0), 0, count - size);
  return { size, start };
}

const columnAt = (ratio, size) => Math.min(size - 1, Math.floor(ratio * size));
function columnUnderPointer(plot, x, y) {
  const bar = plot.ownerDocument.elementFromPoint?.(x, y)?.closest('[data-trend-index]');
  return bar && plot.contains(bar) ? Number(bar.dataset.trendIndex) : null;
}

export function useTrendWindow({ root, count, capacity = count, monthly = false, pin = -1, chartWindow, onWindowChange }) {
  const max = Math.min(count, capacity);
  const min = Math.min(max, monthly ? 1 : 7);
  const preset = Math.max(min, !monthly && max > 62 ? 62 : Math.ceil(max / 2));
  const { size, start } = visible(chartWindow, count, min, max);
  const enabled = !!onWindowChange && min < max;
  const lastPin = useRef(-1);
  const pointer = useRef(null);

  useLayoutEffect(() => {
    // Chromium rounds hit boxes to device pixels. On a year of narrow daily
    // bars the nearest hit may differ by a day from the nominal ratio.
    const hit = pointer.current;
    pointer.current = null;
    if (!hit || size === count) return;
    const current = columnUnderPointer(hit.plot, hit.x, hit.y);
    if (current == null) return;
    const first = clamp(start + hit.index - current, 0, count - size);
    if (first !== start) onWindowChange(old => ({ ...old, offset: count - size - first }));
  }, [count, size, start, onWindowChange]);

  useLayoutEffect(() => {
    // Reveal the date when returning from details. Subsequent zooms follow
    // the cursor even when the pinned date moves off screen.
    if (pin === lastPin.current) return;
    lastPin.current = pin;
    if (pin < 0 || (pin >= start && pin < start + size)) return;
    const first = clamp(pin - Math.floor(size / 2), 0, count - size);
    onWindowChange?.(old => ({ ...old, offset: count - size - first }));
  }, [pin, count, start, size, onWindowChange]);

  useLayoutEffect(() => {
    const panel = root.current;
    const plot = panel?.querySelector('.sales-chart-plot');
    if (!plot || !onWindowChange) return;
    const stops = sizes(max, min, preset);
    function zoom(inward, clientX, clientY) {
      const rect = plot.getBoundingClientRect();
      const ratio = rect.width && clientX != null ? clamp((clientX - rect.left) / rect.width, 0, 1) : 0.5;
      const index = clientY == null ? null : columnUnderPointer(plot, clientX, clientY);
      pointer.current = index == null ? null : { index, plot, x:clientX, y:clientY };
      onWindowChange(old => {
        const view = visible(old, count, min, max);
        const next = inward ? stops.find(n => n < view.size) : stops.findLast(n => n > view.size);
        if (next == null) return old;
        const target = index ?? view.start + columnAt(ratio, view.size);
        const first = clamp(target - columnAt(ratio, next), 0, count - next);
        return { size: next === max ? null : next, offset: count - next - first };
      });
    }
    // One notch is one step. Coalesce small, closely spaced touchpad deltas.
    let carry = 0, direction = 0, lastWheel = -Infinity;
    function wheel(event) {
      if (!event.ctrlKey || event.altKey || event.metaKey || !event.deltaY) return;
      event.preventDefault();
      if (!enabled) return;
      const sign = Math.sign(event.deltaY);
      const fresh = sign !== direction || event.timeStamp - lastWheel > 180;
      direction = sign;
      lastWheel = event.timeStamp;
      carry += Math.abs(event.deltaY) * (event.deltaMode === 0 ? 1 : 40);
      if (!fresh && carry < 36) return;
      carry = 0;
      zoom(sign < 0, event.clientX, event.clientY);
    }
    function keydown(event) {
      if (!event.ctrlKey || event.altKey || event.metaKey || !['+', '=', '-', '0'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === '0') { pointer.current = null; onWindowChange(null); return; }
      const bar = event.target.closest('[data-date], [data-period-key]');
      const rect = bar?.getBoundingClientRect();
      zoom(event.key !== '-', rect ? rect.left + rect.width / 2 : null);
    }
    // React delegates wheel as passive. Cancel page zoom only on this chart.
    panel.addEventListener('wheel', wheel, { passive: false });
    panel.addEventListener('keydown', keydown);
    return () => {
      panel.removeEventListener('wheel', wheel);
      panel.removeEventListener('keydown', keydown);
    };
  }, [root, count, enabled, min, max, preset, onWindowChange]);

  function toggle() {
    pointer.current = null;
    if (size < max) { onWindowChange(null); return; }
    const first = pin < 0 ? start + size - preset : clamp(pin - Math.floor(preset / 2), 0, count - preset);
    onWindowChange({ size: preset, offset: count - preset - first });
  }
  function pan(first) {
    pointer.current = null;
    onWindowChange({ size: size < max ? size : null, offset: count - size - first });
  }
  return { count, size, start, max, enabled, toggle, pan, monthly };
}

export default function TrendChartWindow({ view, first, last }) {
  const { count, size, start, max, enabled, toggle, pan, monthly } = view;
  if (!enabled && size === count) return null;
  const unit = monthly ? '月份' : '日期';
  const range = first === last ? first : first + ' 至 ' + last;
  return <div className="sales-day-window">
    <span>图中 {range} · {size} {monthly ? '个月' : '天'}</span>
    {size < count && <input type="range" aria-label={unit + '显示范围'} aria-valuetext={range}
      min={0} max={count - size} value={start} step={1} onChange={event => pan(Number(event.target.value))} />}
    {enabled && <div className="sales-zoom-actions">
      <span title="向上滚动加宽，向下滚动收窄。聚焦图表后也可用 Ctrl 和加减键缩放，Ctrl + 0 恢复。缩放不影响合计。"><kbd>Ctrl</kbd> + 滚轮缩放</span>
      <button type="button" onClick={toggle}>
        {size < max ? <><ZoomOut size={15}/>{max === count ? '查看全段' : '恢复宽度'}</> : <><ZoomIn size={15}/>放大查看</>}
      </button>
    </div>}
  </div>;
}
