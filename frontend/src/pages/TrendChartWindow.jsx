import { useLayoutEffect, useRef, useState } from 'react';
import { Touchpad } from 'lucide-react';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const zoomStep = Math.log(1.25);

// Preserve the fractional scale from pinch events, but draw whole calendar columns.
function visible(state, count, min, defaultSize) {
  const span = clamp(state?.size ?? defaultSize, min, count);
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

// Capture only after a horizontal drag starts. Ordinary clicks still belong
// to individual bars, including a second click to open a pinned date.
function listenToDrag(panel, plot, { slide, canSlide, setDragging }) {
  let drag = null, suppressClick = false;
  function end(event) {
    if (!drag || (event?.pointerId != null && event.pointerId !== drag.id)) return;
    const { id, moving } = drag;
    drag = null;
    if (plot.hasPointerCapture?.(id)) plot.releasePointerCapture(id);
    if (moving) setDragging(false);
  }
  function down(event) {
    end();
    suppressClick = false;
    if (!canSlide() || !event.isPrimary || event.button !== 0 || event.ctrlKey || event.metaKey) return;
    drag = { id:event.pointerId, x:event.clientX, y:event.clientY, remainder:0 };
  }
  function move(event) {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    if (!drag.moving) {
      const dy = Math.abs(event.clientY - drag.y);
      if (Math.max(Math.abs(dx),dy) < 6) return;
      if (dy > Math.abs(dx)) return end(event);
      drag.moving = suppressClick = true;
      if (event.isTrusted) plot.setPointerCapture(event.pointerId);
      panel.focus({ preventScroll:true });
      setDragging(true);
    }
    drag.remainder = slide(-dx, drag.remainder);
    drag.x = event.clientX;
  }
  function click(event) {
    if (!suppressClick || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
  }
  const listeners = [
    [plot,'pointerdown',down], [window,'pointermove',move], [window,'pointerup',end],
    [window,'pointercancel',end], [window,'blur',end], [plot,'lostpointercapture',event => {
      if (event.target === plot) end(event);
    }], [panel,'wheel',end], [panel,'keydown',end], [plot,'click',click,true],
  ];
  listeners.forEach(([target,type,fn,capture]) => target.addEventListener(type,fn,capture));
  return () => {
    end();
    listeners.forEach(([target,type,fn,capture]) => target.removeEventListener(type,fn,capture));
  };
}

export function useTrendWindow({ root, count, monthly = false, latestSize = count, pin = -1, chartWindow, onWindowChange }) {
  const max = count;
  const min = Math.min(max, monthly ? 1 : 7);
  const defaultSize = onWindowChange ? latestSize : count;
  const { size, start } = visible(chartWindow, count, min, defaultSize);
  const [dragging, setDragging] = useState(false);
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
        const view = visible(old, count, min, defaultSize);
        let span = clamp(view.span * Math.exp(power), min, max);
        if (stepped && Math.round(span) === view.size) span = clamp(view.size + Math.sign(power), min, max);
        if (span === view.span) return old;
        const next = Math.round(span);
        const target = index ?? view.start + columnAt(ratio, view.size);
        const first = next === view.size ? view.start : clamp(target - columnAt(ratio, next), 0, count - next);
        return { size: span, offset: count - next - first };
      });
    }
    function slide(pixels, remainder) {
      pointer.current = null;
      const pitch = clamp(plot.getBoundingClientRect().width / currentSize.current, 4, 80);
      const moved = pixels / pitch + remainder, step = Math.round(moved);
      if (step) onWindowChange(old => {
        const view = visible(old, count, min, defaultSize);
        const first = clamp(view.start + step, 0, count - view.size);
        return first === view.start ? old : { size: old?.size, offset: count - view.size - first };
      });
      return moved - step;
    }
    const reset = () => { pointer.current = null; onWindowChange({ size:count, offset:0 }); };
    const canSlide = () => currentSize.current < count;
    const stopGestures = listenToGestures(panel, { zoom, slide, reset, canSlide });
    const stopDrag = listenToDrag(panel, plot, { slide, canSlide, setDragging });
    return () => { stopGestures(); stopDrag(); };
  }, [root, count, min, max, defaultSize, onWindowChange]);

  function pan(first) {
    pointer.current = null;
    onWindowChange({ size: chartWindow?.size, offset: count - size - first });
  }
  return { count, size, start, max, dragging, enabled: !!onWindowChange && min < max, pan, monthly,
    latestSize:Math.min(count,latestSize), showLatest:()=>onWindowChange?.(null), showAll:()=>onWindowChange?.({size:count,offset:0}) };
}

export default function TrendChartWindow({ view, first, last }) {
  const { count, size, start, enabled, pan, monthly } = view;
  const partial = size < count;
  if (!count) return null;
  const unit = monthly ? '月份' : '日期';
  const range = first === last ? first : first + ' 至 ' + last;
  return <div className="sales-window">
    {partial && <input type="range" aria-label={unit + '显示范围'} aria-valuetext={range}
      style={{ '--visible-share': (size / count * 100) + '%' }}
      min={0} max={count - size} value={start} step={1} onChange={event => pan(Number(event.target.value))} />}
    <span>图中 {range} · {size} {monthly ? '个月' : '天'}{partial && ' · 合计不变'}</span>
    {enabled && <div className="sales-window-actions">
      {view.latestSize<count && <button type="button" disabled={start+size===count && size===view.latestSize}
        onClick={view.showLatest}>{monthly?'最近三个月':'最近一个月'}</button>}
      <button type="button" disabled={!partial} onClick={view.showAll}>看全部</button>
      <span className="sales-gesture-hint" title="左右拖动平移。按 Ctrl 和加减键或滚轮缩放，Ctrl + 0 查看全部。"><Touchpad size={15} aria-label="支持平移和缩放" /></span>
    </div>}
  </div>;
}
