import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useAuth } from '../../auth/AuthProvider.tsx';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { DataList } from '../../components/DataList/DataList.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { Modal } from '../../components/Modal/Modal.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { loadAllUsers, type ManagedUser, type UserPage } from '../../lib/adminUsers.ts';
import { activeAdminCount, canChangeRole, canDisableUser } from './userActions.ts';
import './AdminUsersPage.css';

type Role = ManagedUser['role'];

type SecretNotice = {
  title: string;
  password: string;
};

/**
 * WHY: the one-time password is shown in this dialog and then dropped. Closing the dialog
 * clears it from state, so a later glance at the screen cannot copy a password that was
 * meant to be handed over once.
 */
export function AdminUsersPage() {
  const { user } = useAuth();
  const actorId = user?.id ?? '';
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [extra, setExtra] = useState<ManagedUser[]>([]);
  const [loadedCursor, setLoadedCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<Role>('driver');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const [secret, setSecret] = useState<SecretNotice | null>(null);
  const [copied, setCopied] = useState(false);
  const [roleUser, setRoleUser] = useState<ManagedUser | null>(null);
  const [nextRole, setNextRole] = useState<Role>('driver');
  const [confirm, setConfirm] = useState<{
    user: ManagedUser;
    kind: 'disable' | 'enable' | 'reset-password' | 'reset-mfa';
  } | null>(null);

  const directory = useQuery({
    queryKey: ['admin-users-all'],
    queryFn: loadAllUsers,
  });
  const list = useQuery({
    queryKey: ['admin-users', search],
    queryFn: async () => {
      const params = new URLSearchParams({ limit: '50' });
      if (search !== '') {
        params.set('q', search);
      }
      const response = await apiRequest(`/api/admin/users?${params.toString()}`);
      return (await response.json()) as UserPage;
    },
  });

  const users = [...(list.data?.users ?? []), ...extra];
  const nextCursor = loadedCursor === undefined ? (list.data?.nextCursor ?? null) : loadedCursor;
  const adminCount = activeAdminCount(directory.data ?? users);

  async function refresh() {
    setExtra([]);
    setLoadedCursor(undefined);
    await Promise.all([list.refetch(), directory.refetch()]);
  }

  function applySearch(event: FormEvent) {
    event.preventDefault();
    setSearch(draft.trim());
    setExtra([]);
    setLoadedCursor(undefined);
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: '50', cursor: nextCursor });
      if (search !== '') {
        params.set('q', search);
      }
      const response = await apiRequest(`/api/admin/users?${params.toString()}`);
      const page = (await response.json()) as UserPage;
      setExtra((current) => [...current, ...page.users]);
      setLoadedCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }

  function closeSecret() {
    setSecret(null);
    setCopied(false);
  }

  async function copySecret() {
    if (!secret) {
      return;
    }
    await navigator.clipboard.writeText(secret.password);
    setCopied(true);
  }

  async function createUser(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFormError(undefined);
    try {
      const response = await apiRequest('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          phone: phone.trim() === '' ? null : phone.trim(),
          role,
        }),
      });
      const body = (await response.json()) as { password: string };
      setAddOpen(false);
      setName('');
      setEmail('');
      setPhone('');
      setRole('driver');
      setSecret({ title: 'One-time password', password: body.password });
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function saveRole(event: FormEvent) {
    event.preventDefault();
    if (!roleUser) {
      return;
    }
    setBusy(true);
    setFormError(undefined);
    try {
      await apiRequest(`/api/admin/users/${roleUser.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: nextRole }),
      });
      setRoleUser(null);
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function runConfirm() {
    if (!confirm) {
      return;
    }
    setBusy(true);
    setFormError(undefined);
    setActionError(undefined);
    try {
      if (confirm.kind === 'disable' || confirm.kind === 'enable') {
        await apiRequest(`/api/admin/users/${confirm.user.id}/${confirm.kind}`, {
          method: 'POST',
          body: '{}',
        });
      } else if (confirm.kind === 'reset-password') {
        const response = await apiRequest(`/api/admin/users/${confirm.user.id}/reset-password`, {
          method: 'POST',
          body: '{}',
        });
        const body = (await response.json()) as { password: string };
        setSecret({ title: 'One-time password', password: body.password });
      } else {
        await apiRequest(`/api/admin/users/${confirm.user.id}/reset-mfa`, {
          method: 'POST',
          body: '{}',
        });
      }
      setConfirm(null);
      await refresh();
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'Try again.';
      setFormError(message);
      setActionError(message);
    } finally {
      setBusy(false);
    }
  }

  if (list.isPending || directory.isPending) {
    return (
      <PageFrame title="Users" className="admin-users-page">
        <OfflineBanner />
        <Skeleton />
      </PageFrame>
    );
  }

  if (list.isError) {
    return (
      <PageFrame title="Users" className="admin-users-page">
        <OfflineBanner />
        <ErrorState
          title="Could not load users"
          message={list.error instanceof ApiError ? list.error.message : 'Try again.'}
          onRetry={() => {
            void list.refetch();
          }}
        />
      </PageFrame>
    );
  }

  return (
    <PageFrame
      title="Users"
      className="admin-users-page"
      empty={users.length === 0 ? 'No users match that search.' : undefined}
    >
      <OfflineBanner />
      {actionError && !confirm ? <Alert tone="error">{actionError}</Alert> : null}
      <form className="admin-users-page__search" onSubmit={applySearch}>
        <TextField
          id="user-search"
          label="Search"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>
      <Button
        type="button"
        variant="primary"
        onClick={() => {
          setFormError(undefined);
          setAddOpen(true);
        }}
      >
        Add user
      </Button>
      {users.length > 0 ? (
        <DataList
          caption="Users"
          columns={[
            { key: 'name', header: 'Name' },
            { key: 'email', header: 'Email' },
            { key: 'role', header: 'Role' },
            { key: 'status', header: 'Status' },
            { key: 'actions', header: 'Actions' },
          ]}
          rows={users.map((row) => ({
            id: row.id,
            cells: {
              name: row.name,
              email: row.email,
              role: row.role,
              status: row.isActive ? 'Active' : 'Disabled',
              actions: (
                <div className="admin-users-page__actions">
                  {canDisableUser(row, actorId, adminCount) ? (
                    <Button
                      type="button"
                      variant="danger"
                      onClick={() => {
                        setFormError(undefined);
                        setConfirm({ user: row, kind: 'disable' });
                      }}
                    >
                      Disable
                    </Button>
                  ) : null}
                  {!row.isActive ? (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setFormError(undefined);
                        setConfirm({ user: row, kind: 'enable' });
                      }}
                    >
                      Enable
                    </Button>
                  ) : null}
                  {canChangeRole(row, actorId, adminCount) ? (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setFormError(undefined);
                        setNextRole(row.role);
                        setRoleUser(row);
                      }}
                    >
                      Change role
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setFormError(undefined);
                      setConfirm({ user: row, kind: 'reset-password' });
                    }}
                  >
                    Reset password
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setFormError(undefined);
                      setConfirm({ user: row, kind: 'reset-mfa' });
                    }}
                  >
                    Reset two-factor
                  </Button>
                </div>
              ),
            },
          }))}
        />
      ) : null}
      {nextCursor ? (
        <Button
          type="button"
          variant="secondary"
          loading={loadingMore}
          onClick={() => void loadMore()}
        >
          Load more
        </Button>
      ) : null}

      <Modal open={addOpen} title="Add user" onClose={() => setAddOpen(false)}>
        <form className="admin-users-page__form" onSubmit={(event) => void createUser(event)}>
          {formError ? <Alert tone="error">{formError}</Alert> : null}
          <TextField
            id="new-user-name"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
          />
          <TextField
            id="new-user-email"
            label="Email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
          <TextField
            id="new-user-phone"
            label="Phone"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
          />
          <label className="admin-users-page__filter" htmlFor="new-user-role">
            Role
            <select
              id="new-user-role"
              value={role}
              onChange={(event) => setRole(event.target.value as Role)}
            >
              <option value="driver">Driver</option>
              <option value="finance">Finance</option>
              <option value="admin">Admin</option>
            </select>
          </label>
          <Button type="submit" variant="primary" loading={busy}>
            Create user
          </Button>
        </form>
      </Modal>

      <Modal
        open={secret !== null}
        title={secret?.title ?? 'One-time password'}
        onClose={closeSecret}
      >
        <div className="admin-users-page__secret">
          <p>This is shown only once</p>
          <p className="admin-users-page__password">{secret?.password}</p>
          <Button type="button" variant="primary" onClick={() => void copySecret()}>
            Copy
          </Button>
          {copied ? <Alert tone="info">Copied</Alert> : null}
        </div>
        <Button type="button" variant="secondary" onClick={closeSecret}>
          Close
        </Button>
      </Modal>

      <Modal
        open={roleUser !== null}
        title="Change role"
        onClose={() => {
          setRoleUser(null);
        }}
      >
        <form className="admin-users-page__form" onSubmit={(event) => void saveRole(event)}>
          {formError ? <Alert tone="error">{formError}</Alert> : null}
          <p>Changing the role signs this user out. They must sign in again.</p>
          <label className="admin-users-page__filter" htmlFor="change-user-role">
            Role
            <select
              id="change-user-role"
              value={nextRole}
              onChange={(event) => setNextRole(event.target.value as Role)}
            >
              <option value="driver">Driver</option>
              <option value="finance">Finance</option>
              <option value="admin">Admin</option>
            </select>
          </label>
          <Button type="submit" variant="primary" loading={busy}>
            Confirm role change
          </Button>
        </form>
      </Modal>

      <Modal
        open={confirm !== null}
        title={confirmTitle(confirm?.kind)}
        onClose={() => {
          setConfirm(null);
        }}
      >
        {formError ? <Alert tone="error">{formError}</Alert> : null}
        <p>{confirmCopy(confirm?.kind)}</p>
        <Button type="button" variant="primary" loading={busy} onClick={() => void runConfirm()}>
          {confirmAction(confirm?.kind)}
        </Button>
      </Modal>
    </PageFrame>
  );
}

function confirmTitle(
  kind: 'disable' | 'enable' | 'reset-password' | 'reset-mfa' | undefined,
): string {
  if (kind === 'disable') {
    return 'Disable this user';
  }
  if (kind === 'enable') {
    return 'Enable this user';
  }
  if (kind === 'reset-password') {
    return 'Reset password';
  }
  return 'Reset two-factor';
}

function confirmCopy(
  kind: 'disable' | 'enable' | 'reset-password' | 'reset-mfa' | undefined,
): string {
  if (kind === 'disable') {
    return 'This user will be signed out and cannot sign in until the account is enabled.';
  }
  if (kind === 'enable') {
    return 'This user can sign in again.';
  }
  if (kind === 'reset-password') {
    return 'A new one-time password will be shown once. This user will be signed out.';
  }
  return 'This user will be signed out and must set up the authenticator again.';
}

function confirmAction(
  kind: 'disable' | 'enable' | 'reset-password' | 'reset-mfa' | undefined,
): string {
  if (kind === 'disable') {
    return 'Confirm disable';
  }
  if (kind === 'enable') {
    return 'Confirm enable';
  }
  if (kind === 'reset-password') {
    return 'Confirm reset password';
  }
  return 'Confirm reset two-factor';
}
