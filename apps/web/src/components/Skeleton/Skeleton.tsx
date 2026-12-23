import './Skeleton.css';

type SkeletonProps = {
  label?: string;
};

/**
 * WHY: this is the loading state for every route. The page chunk is still downloading,
 * and a blank screen on a slow connection looks like the app has failed.
 */
export function Skeleton({ label = 'Loading' }: SkeletonProps) {
  return (
    <div className="skeleton" aria-busy="true" aria-live="polite">
      <span className="skeleton__block skeleton__block--title" />
      <span className="skeleton__block" />
      <span className="skeleton__block" />
      <p className="skeleton__label">{label}</p>
    </div>
  );
}
