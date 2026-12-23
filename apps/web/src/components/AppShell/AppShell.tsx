import { lazy, Suspense, useEffect } from 'react';
import { NavLink, Outlet } from 'react-router';
import { IdleWarning } from '../../auth/IdleWarning.tsx';
import { SessionEndedRedirect } from '../../auth/SessionEndedRedirect.tsx';
import { useAuth } from '../../auth/AuthProvider.tsx';
import { Button } from '../Button/Button.tsx';
import './AppShell.css';

// WHY: the slip queue uses IndexedDB and is only needed after a driver signs in.
// Loading it with the shell would add that code to the first download for every role.
const PendingQueue = lazy(() =>
  import('../PendingQueue/PendingQueue.tsx').then((module) => ({ default: module.PendingQueue })),
);

/**
 * WHY: the menu hides screens a role cannot use. That is a convenience. The server
 * still refuses the API call if someone types the address.
 */
function linksFor(role: 'driver' | 'finance' | 'admin' | undefined) {
  if (role === 'driver') {
    return [
      ['/submit', 'Submit'],
      ['/my-slips', 'My slips'],
    ] as const;
  }
  if (role === 'finance') {
    return [
      ['/finance', 'Finance'],
      ['/finance/slips', 'Finance slips'],
      ['/finance/credit', 'Credit'],
    ] as const;
  }
  if (role === 'admin') {
    return [
      ['/admin/users', 'Users'],
      ['/admin/vehicles', 'Vehicles'],
      ['/admin/audit', 'Audit'],
    ] as const;
  }
  return [['/login', 'Sign in']] as const;
}

export function AppShell() {
  const { user, logout } = useAuth();
  const links = [
    ...linksFor(user?.role),
    ...(import.meta.env.DEV ? ([['/dev/components', 'Components']] as const) : []),
  ];

  useEffect(() => {
    if (user?.role !== 'driver') {
      return;
    }
    void import('../../lib/sendQueue.ts').then((module) => {
      module.startSendQueue();
    });
  }, [user?.role]);

  return (
    <>
      <SessionEndedRedirect />
      <IdleWarning />
      <nav className="app-nav" aria-label="Pages">
        {links.map(([to, label]) => (
          <NavLink key={to} to={to} className="app-nav__link">
            {label}
          </NavLink>
        ))}
        {user?.role === 'driver' ? (
          <Suspense fallback={null}>
            <PendingQueue />
          </Suspense>
        ) : null}
        {user ? (
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              void logout();
            }}
          >
            Sign out
          </Button>
        ) : null}
      </nav>
      <main>
        <Outlet />
      </main>
    </>
  );
}
