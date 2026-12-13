import { expect, it } from 'vitest';
import { marginAxis, marginTop, marginPath } from './salesMarginPlot';

const row = marginExact => ({ marginExact });

it('makes close margins distinguishable but keeps constant and tiny changes in context', () => {
  const near = ['51.23','51.75','51.22'].map(row);
  const axis = marginAxis(near);
  expect(axis.range).toBeCloseTo(2);
  expect(axis.lowest).toBe(near[2]);
  expect(axis.highest).toBe(near[1]);
  expect(marginTop(near[0], axis) - marginTop(near[1], axis)).toBeCloseTo(26);
  for (const value of ['-145', '123.45', '0', '1.000000000000000000001']) {
    const same = row(value);
    expect(marginTop(same, marginAxis([same,same]))).toBeCloseTo(50);
  }
});

it('does not clamp losses or returns, invent a zero or interpolate across unavailable data', () => {
  expect(marginAxis([null,row(null),row(undefined)])).toBeNull();
  const rows = ['-183', '0', null, '141', '-12'].map((value,i) => ({
    date:'2026-11-0'+(i+1), marginExact:value,
  }));
  const axis = marginAxis(rows);
  expect(marginTop(rows[2],axis)).toBeNull();
  expect(marginTop(rows[0],axis)).toBeLessThan(100);
  expect(marginTop(rows[3],axis)).toBeGreaterThan(0);
  expect(marginTop(rows[0],axis)).toBeGreaterThan(marginTop(rows[1],axis));
  expect(marginPath(rows,axis).split(' ').map(command => command.split(',')[0]))
    .toEqual(['M10.0000','L30.0000','M70.0000','L90.0000']);
});

it('joins adjacent dates across a year or leap day, with a break for an absent ledger', () => {
  for (const [key, dates] of [
    ['date', ['2023-12-31','2024-01-01','2024-02-28','2024-02-29','2024-03-01']],
    ['period', ['2023-12','2024-01','2024-03','2024-04','2024-05']],
  ]) {
    const rows = dates.map((date,i)=>({[key]:date,marginExact:String(i)}));
    expect(marginPath(rows,marginAxis(rows)).match(/[ML]/g)).toEqual(['M','L','M','L','L']);
  }
});
