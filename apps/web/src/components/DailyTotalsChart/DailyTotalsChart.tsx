import { parseMoney } from '@fsms/shared';
import { useState } from 'react';
import { formatRand } from '../../lib/formatRand.ts';
import { formatBusinessDate } from '../../lib/slipDisplay.ts';
import './DailyTotalsChart.css';

export type DailyTotal = {
  start: string;
  amount: string;
};

/**
 * WHY: a chart library would add a large download for 30 bars. The bar height is a
 * ratio of integer cents, and the label stays the formatted API string.
 */
export function DailyTotalsChart({ points }: { points: DailyTotal[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const maxCents = points.reduce((max, point) => {
    const cents = parseMoney(point.amount);
    return cents > max ? cents : max;
  }, 0n);

  return (
    <figure className="daily-chart">
      <figcaption>Daily totals for the last 30 days</figcaption>
      {/* WHY: each bar is a button. role=img would hide those buttons from assistive
          technology and axe reports the nesting as a serious fault. */}
      <svg
        className="daily-chart__svg"
        viewBox="0 0 300 140"
        role="group"
        aria-label="Bar chart of daily fuel totals"
      >
        {points.map((point, index) => {
          const cents = parseMoney(point.amount);
          const height = maxCents === 0n ? 0 : Number((cents * 100n) / maxCents);
          const x = index * 10;
          const y = 110 - height;
          return (
            <g key={point.start}>
              <rect
                className="daily-chart__bar"
                x={x + 1}
                y={y}
                width={8}
                height={height}
                tabIndex={0}
                role="button"
                aria-label={`${formatBusinessDate(point.start)} ${formatRand(point.amount)}`}
                onClick={() => {
                  setSelected(point.start);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelected(point.start);
                  }
                }}
              />
            </g>
          );
        })}
      </svg>
      {selected ? (
        <p className="daily-chart__value">
          {formatBusinessDate(selected)}:{' '}
          {formatRand(points.find((point) => point.start === selected)?.amount ?? '0.00')}
        </p>
      ) : (
        <p className="daily-chart__hint">Tap a bar to see that day's total.</p>
      )}
      <table className="daily-chart__table">
        <caption>Daily totals</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Amount</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point) => (
            <tr key={point.start}>
              <td>{formatBusinessDate(point.start)}</td>
              <td>{formatRand(point.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
