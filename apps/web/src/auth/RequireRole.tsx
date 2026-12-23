import type { UserRole } from '@fsms/shared';
import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { Skeleton } from '../components/Skeleton/Skeleton.tsx';
import { useAuth } from './AuthProvider.tsx';
import { afterAuthPath, homeForRole } from './paths.ts';

type RequireRoleProps = {
  roles?: readonly UserRole[];
  children: ReactNode;
};

/**
 * WHY: this guard only chooses the next screen. The server still checks the session,
 * the role, and the authenticator on every API call. Hiding a route is a convenience.
 */
export function RequireRole({ roles, children }: RequireRoleProps) {
  const { user, mfaVerified, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return <Skeleton />;
  }
  if (!user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }

  const required = afterAuthPath(user, mfaVerified);
  if (required !== homeForRole(user.role) && location.pathname !== required) {
    return <Navigate to={required} replace />;
  }
  if (roles && !roles.includes(user.role)) {
    return <Navigate to={homeForRole(user.role)} replace />;
  }
  return children;
}
