import { useEffect } from 'react';
import './Toast.css';

type ToastProps = {
  message: string;
  durationMs?: number;
  onDismiss: () => void;
};

/**
 * WHY: a toast confirms a save without moving focus. aria-live polite announces it
 * after the current speech. It dismisses itself so a driver is not left with a banner
 * covering the next field.
 */
export function Toast({ message, durationMs = 4000, onDismiss }: ToastProps) {
  useEffect(() => {
    const timer = window.setTimeout(onDismiss, durationMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [durationMs, onDismiss]);

  return (
    <div className="toast" role="status" aria-live="polite">
      {message}
    </div>
  );
}
