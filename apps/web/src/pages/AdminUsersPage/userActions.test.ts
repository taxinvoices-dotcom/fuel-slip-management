import { describe, expect, it } from 'vitest';
import type { ManagedUser } from '../../lib/adminUsers.ts';
import { activeAdminCount, canChangeRole, canDisableUser } from './userActions.ts';

const admin: ManagedUser = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'Admin One',
  email: 'admin.one@example.com',
  phone: null,
  role: 'admin',
  isActive: true,
  mustChangePassword: false,
  totpEnabled: true,
};

const driver: ManagedUser = {
  ...admin,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  name: 'Driver One',
  email: 'driver.one@example.com',
  role: 'driver',
};

describe('user actions', () => {
  it('hides disable and change role on the signed-in account and the last admin', () => {
    expect(canDisableUser(admin, admin.id, 2)).toBe(false);
    expect(canChangeRole(admin, admin.id, 2)).toBe(false);
    expect(canDisableUser(admin, driver.id, 1)).toBe(false);
    expect(canChangeRole(admin, driver.id, 1)).toBe(false);
    expect(canDisableUser(driver, admin.id, 1)).toBe(true);
    expect(activeAdminCount([admin, driver])).toBe(1);
  });
});
