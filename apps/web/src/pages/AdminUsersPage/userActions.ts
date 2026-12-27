import type { ManagedUser } from '../../lib/adminUsers.ts';

/**
 * WHY: the server refuses a self-disable, a self-demotion, and removing the last active admin.
 * Hiding those actions stops a click that can only fail. The screen still shows the server
 * message if a second admin is removed between the list load and the click.
 */
export function activeAdminCount(users: readonly ManagedUser[]): number {
  return users.filter((user) => user.role === 'admin' && user.isActive).length;
}

export function canDisableUser(user: ManagedUser, actorId: string, adminCount: number): boolean {
  if (!user.isActive || user.id === actorId) {
    return false;
  }
  return !(user.role === 'admin' && adminCount <= 1);
}

export function canChangeRole(user: ManagedUser, actorId: string, adminCount: number): boolean {
  if (user.id === actorId) {
    return false;
  }
  return !(user.role === 'admin' && user.isActive && adminCount <= 1);
}
