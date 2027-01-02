const RELOAD_KEY = 'fsms.preloadReload';

/**
 * WHY: a phone can drop a stylesheet or a lazy script while a page is opening. Vite then
 * throws "Unable to preload CSS" and the route stays on the developer error screen. One
 * reload fetches the files again. A second failure is left alone so a missing file does
 * not loop.
 */
export function recoverFromPreloadError(
  reload: () => void = () => {
    window.location.reload();
  },
): () => void {
  const onError = (event: Event) => {
    if (sessionStorage.getItem(RELOAD_KEY) === '1') {
      return;
    }
    sessionStorage.setItem(RELOAD_KEY, '1');
    event.preventDefault();
    reload();
  };
  window.addEventListener('vite:preloadError', onError);
  return () => {
    window.removeEventListener('vite:preloadError', onError);
  };
}
