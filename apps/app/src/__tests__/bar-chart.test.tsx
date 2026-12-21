import type { StatsPoint } from '@unbiased/shared';
import { render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { BarChart } from '@/admin/BarChart';

const point = (start: string, ok: number, failed: number): StatsPoint => ({
  start,
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  articlesScored: 0,
  activeUsers: 0,
  fetchesOk: ok,
  fetchesFailed: failed,
  fetchesSkipped: 0,
});

// No fetches, 0% success, 50% success.
const points = [point('2026-12-09', 0, 0), point('2026-12-10', 0, 4), point('2026-12-11', 2, 2)];
const rate = (p: StatsPoint) =>
  p.fetchesOk + p.fetchesFailed > 0 ? p.fetchesOk / (p.fetchesOk + p.fetchesFailed) : null;
const style = (start: string) => StyleSheet.flatten(screen.getByTestId(`bar-${start}`).props.style);

describe('BarChart', () => {
  it('draws a bucket with no data as a muted outline, unlike a bucket at 0', async () => {
    await render(
      <BarChart
        points={points}
        label="Fetches"
        value={(p) => rate(p) ?? 0}
        format={(v) => String(v)}
        empty={(p) => rate(p) === null}
      />,
    );

    const none = style('2026-12-09');
    expect(none.borderStyle).toBe('dashed');
    expect(none.height).toBe('100%');
    expect(none.backgroundColor).toBeUndefined();

    const zero = style('2026-12-10');
    expect(zero.borderStyle).toBeUndefined();
    expect(zero.height).toBe(0);
    expect(zero.backgroundColor).toBeDefined();

    expect(style('2026-12-11').height).toBe(120);
  });

  it('draws every bucket as a solid bar when no empty check is given', async () => {
    await render(
      <BarChart points={points} label="Fetches" value={(p) => rate(p) ?? 0} format={String} />,
    );

    for (const p of points) {
      expect(style(p.start).borderStyle).toBeUndefined();
      expect(style(p.start).backgroundColor).toBeDefined();
    }
    expect(style('2026-12-09').height).toBe(0);
  });
});
