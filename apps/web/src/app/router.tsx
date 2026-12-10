import { lazy, Suspense, type ComponentType } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { AppShell } from '../components/AppShell/AppShell.tsx';
import { Skeleton } from '../components/Skeleton/Skeleton.tsx';

function lazyNamed(loadModule: () => Promise<ComponentType>) {
  return lazy(() => loadModule().then((component) => ({ default: component })));
}

const LoginPage = lazyNamed(() =>
  import('../pages/LoginPage/LoginPage.tsx').then((module) => module.LoginPage),
);
const SubmitPage = lazyNamed(() =>
  import('../pages/SubmitPage/SubmitPage.tsx').then((module) => module.SubmitPage),
);
const MySlipsPage = lazyNamed(() =>
  import('../pages/MySlipsPage/MySlipsPage.tsx').then((module) => module.MySlipsPage),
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

function load(Page: ComponentType) {
  return (
    <Suspense fallback={<Skeleton />}>
      <Page />
    </Suspense>
  );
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
      { path: '/submit', element: load(SubmitPage) },
      { path: '/my-slips', element: load(MySlipsPage) },
      { path: '/finance', element: load(FinancePage) },
      { path: '/finance/slips', element: load(FinanceSlipsPage) },
      { path: '/finance/credit', element: load(FinanceCreditPage) },
      { path: '/admin/users', element: load(AdminUsersPage) },
      { path: '/admin/vehicles', element: load(AdminVehiclesPage) },
      { path: '/admin/audit', element: load(AdminAuditPage) },
    ],
  },
];

export function AppRouter() {
  return <RouterProvider router={createBrowserRouter(routes)} />;
}
