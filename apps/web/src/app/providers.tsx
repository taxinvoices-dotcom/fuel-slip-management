import type { ReactNode } from 'react';

/**
 * WHY: session and other shared state will sit here later. One wrapper means a page cannot
 * forget them, and nine pages do not each grow their own copy.
 */
export function AppProviders({ children }: { children: ReactNode }) {
  return children;
}
