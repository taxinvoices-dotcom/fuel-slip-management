import { Button } from '../Button/Button.tsx';
import './ErrorState.css';

type ErrorStateProps = {
  title: string;
  message: string;
  onRetry: () => void;
};

/**
 * WHY: a failed load offers Retry on the same screen. Sending the driver back to
 * the menu loses the place they were trying to open.
 */
export function ErrorState({ title, message, onRetry }: ErrorStateProps) {
  return (
    <div className="error-state" role="alert">
      <h2>{title}</h2>
      <p>{message}</p>
      <Button type="button" variant="secondary" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
