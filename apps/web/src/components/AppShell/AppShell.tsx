import { NavLink, Outlet } from 'react-router';
import './AppShell.css';

const links = [
  ['/login', 'Sign in'],
  ['/submit', 'Submit'],
  ['/my-slips', 'My slips'],
  ['/finance', 'Finance'],
  ['/finance/slips', 'Finance slips'],
  ['/finance/credit', 'Credit'],
  ['/admin/users', 'Users'],
  ['/admin/vehicles', 'Vehicles'],
  ['/admin/audit', 'Audit'],
  ...(import.meta.env.DEV ? ([['/dev/components', 'Components']] as const) : []),
] as const;

export function AppShell() {
  return (
    <>
      <nav className="app-nav" aria-label="Pages">
        {links.map(([to, label]) => (
          <NavLink key={to} to={to} className="app-nav__link">
            {label}
          </NavLink>
        ))}
      </nav>
      <main>
        <Outlet />
      </main>
    </>
  );
}
