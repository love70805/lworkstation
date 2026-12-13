// Margins are already percentages. Only convert to screen coordinates here.
// Keep a little space for point labels and at least two percentage points
// of context even when the visible values are almost identical.
export function marginAxis(rows) {
  let low = Infinity, high = -Infinity, lowest, highest;
  for (const row of rows) {
    if (row?.marginExact == null) continue;
    const rate = Number(row.marginExact);
    if (!Number.isFinite(rate)) continue;
    if (rate < low) { low = rate; lowest = row; }
    if (rate > high) { high = rate; highest = row; }
  }
  if (low > high) return null;
  const span = high - low;
  const padding = Math.max(span * 0.32, (2 - span) / 2, Math.abs(high) * 0.001);
  const min = low - padding, max = high + padding;
  return { min, max, range: max - min, lowest, highest };
}

export function marginTop(row, axis) {
  if (!axis || row?.marginExact == null || !Number.isFinite(Number(row.marginExact))) return null;
  return (axis.max - Number(row.marginExact)) / axis.range * 100;
}

// A missing ledger can have no day slots at all. Check calendar adjacency
// as well as missing rates rather than drawing through gaps in the source.
function adjacent(a, b) {
  if (!a || !b) return false;
  if (a.length === 10) return Date.parse(b) - Date.parse(a) === 86400000;
  const month = period => Number(period.slice(0, 4)) * 12 + Number(period.slice(-2));
  return month(b) - month(a) === 1;
}

export function marginPath(rows, axis) {
  const commands = [];
  let previous = null;
  rows.forEach((row, index) => {
    const top = marginTop(row, axis);
    if (top == null) {
      previous = null;
      return;
    }
    const date = row.date ?? row.period;
    const left = (index + 0.5) / rows.length * 100;
    commands.push((adjacent(previous, date) ? 'L' : 'M') + left.toFixed(4) + ',' + top.toFixed(4));
    previous = date;
  });
  return commands.join(' ');
}
