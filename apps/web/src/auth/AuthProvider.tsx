import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ApiError, setApiErrorListener } from '../lib/api.ts';
import { fetchMe, fetchMfaVerified, logoutRequest } from './api.ts';
import type { AuthUser } from './types.ts';

type AuthContextValue = {
  user: AuthUser | null;
  mfaVerified: boolean;
  loading: boolean;
  sessionEnded: boolean;
  mfaRedirect: '/mfa/setup' | '/mfa/challenge' | undefined;
  lastSeenAt: number;
  setSession: (user: AuthUser, mfaVerified: boolean) => void;
  markMfaVerified: () => void;
  clearSessionEnded: () => void;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  touch: () => void;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

const ME_QUERY = ['auth', 'me'] as const;

/**
 * WHY: GET /api/auth/me runs once through react-query so every screen shares one
 * profile. A second copy would drift after a password change or a sign-out.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [mfaVerified, setMfaVerified] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [mfaRedirect, setMfaRedirect] = useState<'/mfa/setup' | '/mfa/challenge' | undefined>();
  const [lastSeenAt, setLastSeenAt] = useState(() => Date.now());

  const meQuery = useQuery({
    queryKey: ME_QUERY,
    queryFn: async () => {
      const user = await fetchMe();
      if (!user) {
        setMfaVerified(false);
        return null;
      }
      const verified = await fetchMfaVerified(user);
      setMfaVerified(verified);
      setLastSeenAt(Date.now());
      return user;
    },
    retry: false,
    staleTime: Infinity,
  });

  const user = meQuery.data ?? null;

  const touch = useCallback(() => {
    setLastSeenAt(Date.now());
  }, []);

  const setSession = useCallback(
    (next: AuthUser, verified: boolean) => {
      queryClient.setQueryData(ME_QUERY, next);
      setMfaVerified(verified);
      setSessionEnded(false);
      setMfaRedirect(undefined);
      setLastSeenAt(Date.now());
    },
    [queryClient],
  );

  const markMfaVerified = useCallback(() => {
    setMfaVerified(true);
    setMfaRedirect(undefined);
    setLastSeenAt(Date.now());
  }, []);

  const clearSessionEnded = useCallback(() => {
    setSessionEnded(false);
  }, []);

  const logout = useCallback(async () => {
    await logoutRequest();
    queryClient.setQueryData(ME_QUERY, null);
    setMfaVerified(false);
    setSessionEnded(false);
  }, [queryClient]);

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ME_QUERY });
    setLastSeenAt(Date.now());
  }, [queryClient]);

  useEffect(() => {
    setApiErrorListener((error: ApiError, path: string) => {
      // WHY: a wrong password or a wrong authenticator code is also 401. Only an ended
      // session uses UNAUTHENTICATED or SESSION_EXPIRED, and /me already means signed out.
      if (
        (error.code === 'UNAUTHENTICATED' || error.code === 'SESSION_EXPIRED') &&
        path !== '/api/auth/me'
      ) {
        queryClient.setQueryData(ME_QUERY, null);
        setMfaVerified(false);
        setSessionEnded(true);
      }
      if (error.code === 'MFA_ENROLMENT_REQUIRED') {
        setMfaRedirect('/mfa/setup');
      }
      if (error.code === 'MFA_CHALLENGE_REQUIRED') {
        setMfaVerified(false);
        setMfaRedirect('/mfa/challenge');
      }
    });
    return () => {
      setApiErrorListener(undefined);
    };
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      mfaVerified,
      loading: meQuery.isPending,
      sessionEnded,
      mfaRedirect,
      lastSeenAt,
      setSession,
      markMfaVerified,
      clearSessionEnded,
      logout,
      refresh,
      touch,
    }),
    [
      user,
      mfaVerified,
      meQuery.isPending,
      sessionEnded,
      mfaRedirect,
      lastSeenAt,
      setSession,
      markMfaVerified,
      clearSessionEnded,
      logout,
      refresh,
      touch,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) {
    throw new Error('useAuth must be used inside AuthProvider.');
  }
  return value;
}
