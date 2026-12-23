import './Spinner.css';

type SpinnerProps = {
  label?: string;
};

/**
 * WHY: a loading control needs a name. The spinning ring is hidden from assistive
 * technology, and the label is what a screen reader announces.
 */
export function Spinner({ label = 'Loading' }: SpinnerProps) {
  return (
    <span className="spinner" role="status">
      <span className="spinner__ring" aria-hidden="true" />
      <span className="spinner__label">{label}</span>
    </span>
  );
}
