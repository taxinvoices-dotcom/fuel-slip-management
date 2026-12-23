import type { ReactNode } from 'react';
import './Alert.css';

type AlertProps = {
  tone: 'info' | 'error';
  children: ReactNode;
};

/**
 * WHY: an error uses role=alert so it is announced at once. Info uses role=status,
 * which waits for a pause. The tone is also written in the text class, not by colour alone.
 */
export function Alert({ tone, children }: AlertProps) {
  return (
    <p className={`alert alert--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </p>
  );
}
