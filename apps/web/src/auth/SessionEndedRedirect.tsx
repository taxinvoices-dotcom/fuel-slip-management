import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useAuth } from './AuthProvider.tsx';

/**
 * WHY: a 401 after the password step means the cookie is gone. Sending the person
 * to sign-in with the original path lets them continue after they sign in again.
 */
export function SessionEndedRedirect() {
  const { sessionEnded, mfaRedirect, user, loading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (loading) {
      return;
    }
    if (mfaRedirect && location.pathname !== mfaRedirect) {
      void navigate(mfaRedirect, { replace: true });
      return;
    }
    if (!sessionEnded || user) {
      return;
    }
    if (location.pathname === '/login') {
      return;
    }
    const next = `${location.pathname}${location.search}`;
    void navigate(`/login?next=${encodeURIComponent(next)}`, { replace: true });
  }, [loading, sessionEnded, mfaRedirect, user, location.pathname, location.search, navigate]);

  return null;
}
