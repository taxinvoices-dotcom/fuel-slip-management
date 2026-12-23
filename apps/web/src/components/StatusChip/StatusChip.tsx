import './StatusChip.css';

export type SlipChipStatus = 'submitted' | 'verified' | 'queried' | 'voided';

const LABELS: Record<SlipChipStatus, string> = {
  submitted: 'Submitted',
  verified: 'Verified',
  queried: 'Queried',
  voided: 'Voided',
};

const MARKS: Record<SlipChipStatus, string> = {
  submitted: '•',
  verified: '✓',
  queried: '?',
  voided: '×',
};

/**
 * WHY: status is a word and a mark. Colour alone is not enough on a sunlit phone,
 * and a screen reader does not see the colour at all.
 */
export function StatusChip({ status }: { status: SlipChipStatus }) {
  return (
    <span className={`status-chip status-chip--${status}`}>
      <span className="status-chip__mark" aria-hidden="true">
        {MARKS[status]}
      </span>
      {LABELS[status]}
    </span>
  );
}
