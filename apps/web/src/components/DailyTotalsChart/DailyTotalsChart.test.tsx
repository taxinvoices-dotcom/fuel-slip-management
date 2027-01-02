import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DailyTotalsChart } from './DailyTotalsChart.tsx';

afterEach(() => {
  cleanup();
});

describe('daily totals chart', () => {
  it('labels a bar with its amount when tapped', () => {
    render(
      <DailyTotalsChart
        points={[
          { start: '2026-12-22', amount: '100.00' },
          { start: '2026-12-23', amount: '12965.50' },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /23 Dec 2026 R 12 965.50/ }));
    expect(screen.getByText('23 Dec 2026: R 12 965.50')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Daily totals' })).toBeTruthy();
  });

  it('keeps each bar as a button inside the chart group', () => {
    render(
      <DailyTotalsChart
        points={[
          { start: '2026-12-22', amount: '100.00' },
          { start: '2026-12-23', amount: '12965.50' },
        ]}
      />,
    );
    const chart = screen.getByRole('group', { name: 'Bar chart of daily fuel totals' });
    expect(chart.querySelectorAll('[role="button"]')).toHaveLength(2);
    expect(screen.queryByRole('img', { name: 'Bar chart of daily fuel totals' })).toBeNull();
  });
});
