import { useLayoutEffect, useRef } from 'react';
import { Touchpad } from 'lucide-react';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const zoomStep = Math.log(1.25);

// Preserve the fractional scale from pinch events, but draw whole calendar columns.
function visible(state, count, min, max) {
  const span = clamp(state?.size ?? max, min, max);
  const size = Math.round(span);
  const start = clamp(count - size - (state?.offset ?? 0), 0, count - size);
  return { span, size, start };
}

const columnAt = (ratio, size) => Math.min(size - 1, Math.floor(ratio * size));
function columnUnderPointer(plot, x, y) {
  const bar = plot.ownerDocument.elementFromPoint?.(x, y)?.closest('[data-trend-index]');
  return bar && plot.contains(bar) ? Number(bar.dataset.trendIndex) : null;
}

// Chromium reports touchpad pinch as Ctrl + wheel. Small deltas represent
// successive scale changes; keep them instead of treating each as a notch.
function listenToGestures(panel, { zoom, slide, reset, canSlide }) {
  let frame = 0, pending, remainder = 0, lastSlide = 0;
  function cancel() {
    cancelAnimationFrame(frame);
    frame = 0; pending = null; remainder = 0;
  }
  function flush() {
    if (!pending) return;
    const { type, amount, x, y } = pending;
    cancelAnimationFrame(frame);
    frame = 0; pending = null;
    if (type === 'zoom') zoom(amount, x, y);
    else remainder = slide(amount, remainder);
  }
  function queue(type, amount, event) {
    if (pending && pending.type !== type) flush();
    pending = { type, amount: amount + (pending?.amount ?? 0), x: event.clientX, y: event.clientY };
    if (!frame) frame = requestAnimationFrame(flush);
  }
  function wheel(event) {
    if (event.altKey || event.metaKey || event.defaultPrevented) return;
    const pixels = event.deltaMode === 2 ? panel.clientWidth : event.deltaMode === 1 ? 40 : 1;
    if (event.ctrlKey && event.deltaY) {
      event.preventDefault();
      remainder = 0;
      const delta = event.deltaY * pixels / 100;
      if (Math.abs(delta) < zoomStep) queue('zoom', delta, event);
      else {
        flush();
        zoom(Math.sign(delta) * zoomStep, event.clientX, event.clientY, true);
      }
    } else if (!event.ctrlKey && canSlide() && Math.abs(event.deltaX) > Math.abs(event.deltaY) * 1.25) {
      // Leave vertical scrolling (including small diagonal drift) to the page.
      event.preventDefault();
      if (event.timeStamp - lastSlide > 200) remainder = 0;
      lastSlide = event.timeStamp;
      queue('slide', event.deltaX * pixels, event);
    } else return;
    // Keep Ctrl+0 available immediately after a gesture, without scrolling.
    if (panel.ownerDocument.activeElement !== panel) panel.focus({ preventScroll: true });
  }
  function keydown(event) {
    if (!event.ctrlKey || event.altKey || event.metaKey || !['+', '=', '-', '0'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === '0') {
      cancel(); reset();
      panel.focus({ preventScroll: true });
    } else {
      flush();
      const rect = event.target.closest('[data-trend-index]')?.getBoundingClientRect();
      zoom(event.key === '-' ? zoomStep : -zoomStep, rect ? rect.left + rect.width / 2 : null, null, true);
    }
  }
  panel.addEventListener('wheel', wheel, { passive:false });
  panel.addEventListener('keydown', keydown);
  panel.addEventListener('pointerdown', cancel);
  window.addEventListener('blur', cancel);
  return () => {
    cancel();
    panel.removeEventListener('wheel', wheel);
    panel.removeEventListener('keydown', keydown);
    panel.removeEventListener('pointerdown', cancel);
    window.removeEventListener('blur', cancel);
  };
}

export function useTrendWindow({ root, count, capacity = count, monthly = false, pin = -1, chartWindow, onWindowChange }) {
  const max = Math.min(count, capacity);
  const min = Math.min(max, monthly ? 1 : 7);
  const { size, start } = visible(chartWindow, count, min, max);
  const currentSize = useRef(size);
  const lastPin = useRef(-1);
  const pointer = useRef(null);

  useLayoutEffect(() => {
    // Chromium rounds hit boxes to device pixels. Correct for a one-day
    // difference between the actual hit and the ratio on a dense annual chart.
    currentSize.current = size;
    const hit = pointer.current;
    pointer.current = null;
    if (!hit || size === count) return;
    const current = columnUnderPointer(hit.plot, hit.x, hit.y);
    if (current == null) return;
    const first = clamp(start + hit.index - current, 0, count - size);
    if (first !== start) onWindowChange(old => ({ ...old, offset: count - size - first }));
  }, [chartWindow, count, size, start, onWindowChange]);

  useLayoutEffect(() => {
    // Reveal a pin on return from details, without constraining subsequent gestures.
    if (pin === lastPin.current) return;
    lastPin.current = pin;
    if (pin < 0 || (pin >= start && pin < start + size)) return;
    const first = clamp(pin - Math.floor(size / 2), 0, count - size);
    onWindowChange?.(old => ({ ...old, offset: count - size - first }));
  }, [pin, count, start, size, onWindowChange]);

  useLayoutEffect(() => {
    const panel = root.current, plot = panel?.querySelector('.sales-chart-plot');
    if (!plot || !onWindowChange || !count) return;
    function zoom(power, x, y, stepped) {
      if (max === min) return;
      const rect = plot.getBoundingClientRect();
      const ratio = rect.width && x != null ? clamp((x - rect.left) / rect.width, 0, 1) : 0.5;
      const index = y == null ? null : columnUnderPointer(plot, x, y);
      pointer.current = index == null ? null : { index, plot, x, y };
      onWindowChange(old => {
        const view = visible(old, count, min, max);
        let span = clamp(view.span * Math.exp(power), min, max);
        if (stepped && Math.round(span) === view.size) span = clamp(view.size + Math.sign(power), min, max);
        if (span === view.span) return old;
        const next = Math.round(span);
        const target = index ?? view.start + columnAt(ratio, view.size);
        const first = next === view.size ? view.start : clamp(target - columnAt(ratio, next), 0, count - next);
        return { size: span === max ? null : span, offset: count - next - first };
      });
    }
    function slide(pixels, remainder) {
      pointer.current = null;
      const pitch = clamp(plot.getBoundingClientRect().width / currentSize.current, 4, 80);
      const moved = pixels / pitch + remainder, step = Math.round(moved);
      if (step) onWindowChange(old => {
        const view = visible(old, count, min, max);
        const first = clamp(view.start + step, 0, count - view.size);
        return first === view.start ? old : { size: old?.size, offset: count - view.size - first };
      });
      return moved - step;
    }
    const reset = () => { pointer.current = null; onWindowChange(null); };
    return listenToGestures(panel, { zoom, slide, reset, canSlide: () => currentSize.current < count });
  }, [root, count, min, max, onWindowChange]);

  function pan(first) {
    pointer.current = null;
    onWindowChange({ size: chartWindow?.size, offset: count - size - first });
  }
  return { count, size, start, max, enabled: !!onWindowChange && min < max, pan, monthly };
}

export default function TrendChartWindow({ view, first, last }) {
  const { count, size, start, enabled, pan, monthly } = view;
  const partial = size < count;
  if (!enabled && !partial) return null;
  const unit = monthly ? '月份' : '日期';
  const range = first === last ? first : first + ' 至 ' + last;
  return <div className="sales-window">
    {partial && <input type="range" aria-label={unit + '显示范围'} aria-valuetext={range}
      style={{ '--visible-share': (size / count * 100) + '%' }}
      min={0} max={count - size} value={start} step={1} onChange={event => pan(Number(event.target.value))} />}
    <span>图中 {range} · {size} {monthly ? '个月' : '天'}</span>
    <span className="sales-gesture-hint" title="双指张开放大、捏合缩小。也可按住 Ctrl 上下滑动或滚动滚轮。图表获得焦点时，可用 Ctrl 和加减键缩放，Ctrl + 0 复位。">
      <Touchpad size={15} aria-hidden="true" />
      {partial ? <>双指横移 · <kbd>Ctrl + 0</kbd> 复位</> : <>双指缩放或 <kbd>Ctrl</kbd> + 滚轮</>}
    </span>
  </div>;
}
