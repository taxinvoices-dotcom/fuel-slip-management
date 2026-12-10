import './Skeleton.css';

/**
 * WHY: this is the loading state for every route. The page chunk is still downloading,
 * and a blank screen on a slow connection looks like the app has failed.
 */
export function Skeleton() {
  return (
    <div className="skeleton" aria-busy="true" aria-live="polite">
      <span className="skeleton__block skeleton__block--title" />
      <span className="skeleton__block" />
      <span className="skeleton__block" />
      <p className="skeleton__label">Loading</p>
    </div>
  );
}
