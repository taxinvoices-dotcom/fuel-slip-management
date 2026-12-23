import './EmptyState.css';

type EmptyStateProps = {
  title: string;
  children?: string;
};

/**
 * WHY: an empty list needs a sentence, not a blank panel. A blank panel looks like
 * the page failed to load.
 */
export function EmptyState({ title, children }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
    </div>
  );
}
