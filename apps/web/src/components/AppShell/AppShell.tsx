import { lazy, Suspense, useEffect } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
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
      ['/submit', 'Send slip'],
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

/**
 * WHY: a route change leaves keyboard focus on the old link. Moving it to the new
 * heading tells a screen reader which screen opened. The heading can arrive after
 * the lazy page loads, so this waits for it instead of focusing an empty main.
 */
function FocusHeading() {
  const location = useLocation();

  useEffect(() => {
    const main = document.getElementById('main');
    if (!main) {
      return;
    }
    const focusHeading = () => {
      const heading = main.querySelector('h1');
      if (!(heading instanceof HTMLElement)) {
        return false;
      }
      heading.tabIndex = -1;
      heading.focus();
      return true;
    };
    if (focusHeading()) {
      return;
    }
    const observer = new MutationObserver(() => {
      if (focusHeading()) {
        observer.disconnect();
      }
    });
    observer.observe(main, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
    };
  }, [location.pathname]);

  return null;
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
      <FocusHeading />
      <a className="skip-link" href="#main">
        Skip to content
      </a>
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
      <main id="main">
        <Outlet />
      </main>
    </>
  );
}
