import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AuthProvider } from '../auth/AuthProvider.tsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

/**
 * WHY: session state sits here so a page cannot forget it. react-query keeps one
 * GET /api/auth/me for the whole app.
 */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  );
}

/**
 * WHY: the query client lives for the page. A test that signs in after a signed-out
 * case would otherwise reuse the cached empty profile and never ask /api/auth/me again.
 */
export function resetAppQueryClientForTests(): void {
  queryClient.clear();
}
