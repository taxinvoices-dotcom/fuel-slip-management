import { apiRequest } from './api.ts';

export type ManagedUser = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: 'driver' | 'finance' | 'admin';
  isActive: boolean;
  mustChangePassword: boolean;
  totpEnabled: boolean;
};

export type UserPage = {
  users: ManagedUser[];
  nextCursor: string | null;
};

/**
 * WHY: last-admin and the person filter need every account, not the first page of a search.
 * The list is paged at 50, so this walks the cursor until the server says there is no next page.
 */
export async function loadAllUsers(): Promise<ManagedUser[]> {
  const users: ManagedUser[] = [];
  let cursor: string | null = null;
  do {
    const query = cursor === null ? '?limit=50' : `?limit=50&cursor=${encodeURIComponent(cursor)}`;
    const response = await apiRequest(`/api/admin/users${query}`);
    const page = (await response.json()) as UserPage;
    users.push(...page.users);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return users;
}
