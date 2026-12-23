import { useSyncExternalStore } from 'react';
import './OfflineBanner.css';

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/**
 * WHY: the banner follows the browser online and offline events. A driver at a pump
 * needs to know the slip is waiting on this phone, not that the page has failed.
 */
export function OfflineBanner() {
  const online = useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );

  if (online) {
    return null;
  }

  return (
    <p className="offline-banner" role="status">
      You are offline. Your slip is saved on this phone and will send when you have signal.
    </p>
  );
}
