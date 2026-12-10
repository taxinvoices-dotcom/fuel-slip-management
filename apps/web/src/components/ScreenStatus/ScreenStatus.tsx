import { useSyncExternalStore } from 'react';
import './ScreenStatus.css';

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

type ScreenStatusProps = {
  empty?: string;
  error?: string;
};

/**
 * WHY: every screen has an empty message, an error, and an offline notice in one place.
 * Loading stays on the route skeleton, so a page does not invent a second spinner.
 */
export function ScreenStatus({ empty, error }: ScreenStatusProps) {
  const online = useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );

  return (
    <div className="screen-status">
      {online ? null : (
        <p className="screen-status__offline" role="status">
          You are offline. Pages already opened can stay on screen. A new slip waits until the
          connection returns.
        </p>
      )}
      {error ? (
        <p className="screen-status__error" role="alert">
          {error}
        </p>
      ) : null}
      {empty ? <p className="screen-status__empty">{empty}</p> : null}
    </div>
  );
}
