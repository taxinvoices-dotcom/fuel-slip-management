import { lazy, Suspense, type ComponentType } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { RequireRole } from '../auth/RequireRole.tsx';
import { AppShell } from '../components/AppShell/AppShell.tsx';
import { Skeleton } from '../components/Skeleton/Skeleton.tsx';

function lazyNamed(loadModule: () => Promise<ComponentType>) {
  return lazy(() => loadModule().then((component) => ({ default: component })));
}

const LoginPage = lazyNamed(() =>
  import('../pages/LoginPage/LoginPage.tsx').then((module) => module.LoginPage),
);
const ChangePasswordPage = lazyNamed(() =>
  import('../pages/ChangePasswordPage/ChangePasswordPage.tsx').then(
    (module) => module.ChangePasswordPage,
  ),
);
const MfaSetupPage = lazyNamed(() =>
  import('../pages/MfaSetupPage/MfaSetupPage.tsx').then((module) => module.MfaSetupPage),
);
const MfaChallengePage = lazyNamed(() =>
  import('../pages/MfaChallengePage/MfaChallengePage.tsx').then(
    (module) => module.MfaChallengePage,
  ),
);
const SubmitPage = lazyNamed(() =>
  import('../pages/SubmitPage/SubmitPage.tsx').then((module) => module.SubmitPage),
);
const MySlipsPage = lazyNamed(() =>
  import('../pages/MySlipsPage/MySlipsPage.tsx').then((module) => module.MySlipsPage),
);
const MySlipDetailPage = lazyNamed(() =>
  import('../pages/MySlipDetailPage/MySlipDetailPage.tsx').then(
    (module) => module.MySlipDetailPage,
  ),
);
const FinancePage = lazyNamed(() =>
  import('../pages/FinancePage/FinancePage.tsx').then((module) => module.FinancePage),
);
const FinanceSlipsPage = lazyNamed(() =>
  import('../pages/FinanceSlipsPage/FinanceSlipsPage.tsx').then(
    (module) => module.FinanceSlipsPage,
  ),
);
const FinanceCreditPage = lazyNamed(() =>
  import('../pages/FinanceCreditPage/FinanceCreditPage.tsx').then(
    (module) => module.FinanceCreditPage,
  ),
);
const AdminUsersPage = lazyNamed(() =>
  import('../pages/AdminUsersPage/AdminUsersPage.tsx').then((module) => module.AdminUsersPage),
);
const AdminVehiclesPage = lazyNamed(() =>
  import('../pages/AdminVehiclesPage/AdminVehiclesPage.tsx').then(
    (module) => module.AdminVehiclesPage,
  ),
);
const AdminAuditPage = lazyNamed(() =>
  import('../pages/AdminAuditPage/AdminAuditPage.tsx').then((module) => module.AdminAuditPage),
);
// WHY: the catalogue is for building screens. A production deploy must not ship a page
// that lists every control, and the route is left out of that build.
const DevComponentsPage = import.meta.env.DEV
  ? lazyNamed(() =>
      import('../pages/DevComponentsPage/DevComponentsPage.tsx').then(
        (module) => module.DevComponentsPage,
      ),
    )
  : undefined;

function load(Page: ComponentType) {
  return (
    <Suspense fallback={<Skeleton />}>
      <Page />
    </Suspense>
  );
}

function guarded(Page: ComponentType, roles?: readonly ('driver' | 'finance' | 'admin')[]) {
  return <RequireRole roles={roles}>{load(Page)}</RequireRole>;
}

/**
 * WHY: each page is its own chunk under 1 kB gzipped. The first download is React and the
 * router, about 100 kB gzipped, because every screen shares that runtime. Opening Sign in
 * does not also download the finance and admin screens.
 */
export const routes = [
  {
    element: <AppShell />,
    children: [
      { path: '/', element: <Navigate to="/login" replace /> },
      { path: '/login', element: load(LoginPage) },
      { path: '/change-password', element: guarded(ChangePasswordPage) },
      { path: '/mfa/setup', element: guarded(MfaSetupPage, ['finance', 'admin']) },
      { path: '/mfa/challenge', element: guarded(MfaChallengePage, ['finance', 'admin']) },
      { path: '/submit', element: guarded(SubmitPage, ['driver']) },
      { path: '/my-slips', element: guarded(MySlipsPage, ['driver']) },
      { path: '/my-slips/:id', element: guarded(MySlipDetailPage, ['driver']) },
      { path: '/finance', element: guarded(FinancePage, ['finance', 'admin']) },
      { path: '/finance/slips', element: guarded(FinanceSlipsPage, ['finance', 'admin']) },
      { path: '/finance/slips/:id', element: guarded(FinanceSlipsPage, ['finance', 'admin']) },
      { path: '/finance/credit', element: guarded(FinanceCreditPage, ['finance', 'admin']) },
      { path: '/admin', element: <Navigate to="/admin/users" replace /> },
      { path: '/admin/users', element: guarded(AdminUsersPage, ['admin']) },
      { path: '/admin/vehicles', element: guarded(AdminVehiclesPage, ['admin']) },
      { path: '/admin/audit', element: guarded(AdminAuditPage, ['admin']) },
      ...(DevComponentsPage ? [{ path: '/dev/components', element: load(DevComponentsPage) }] : []),
    ],
  },
];

export function AppRouter() {
  return <RouterProvider router={createBrowserRouter(routes)} />;
}
