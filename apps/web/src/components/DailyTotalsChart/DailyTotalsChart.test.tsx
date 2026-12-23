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
});
