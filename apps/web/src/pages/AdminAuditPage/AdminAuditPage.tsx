import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Button } from '../../components/Button/Button.tsx';
import { DataList } from '../../components/DataList/DataList.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError, apiRequest } from '../../lib/api.ts';
import { loadAllUsers, type ManagedUser } from '../../lib/adminUsers.ts';
import { formatSast } from '../../lib/slipDisplay.ts';
import { snapshotPairs } from './auditDisplay.ts';
import { AUDIT_ACTIONS, auditApiQuery, emptyAuditSearch, type AuditSearch } from './auditSearch.ts';
import './AdminAuditPage.css';

type AuditEvent = {
  id: string;
  at: string;
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  reason: string | null;
};

type AuditPage = {
  events: AuditEvent[];
  nextCursor: string | null;
};

type AuditDetail = AuditEvent & {
  before: unknown;
  after: unknown;
};

/**
 * WHY: the list stays small by leaving before and after off the page. Opening one row
 * fetches that event, so an investigation can read the change without downloading every
 * snapshot. Filters stay in memory; the cursor stays out of a shared address.
 */
export function AdminAuditPage() {
  const [draft, setDraft] = useState<AuditSearch>(emptyAuditSearch);
  const [search, setSearch] = useState<AuditSearch>(emptyAuditSearch);
  const [extra, setExtra] = useState<AuditEvent[]>([]);
  const [loadedCursor, setLoadedCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const people = useQuery({
    queryKey: ['admin-users-all'],
    queryFn: loadAllUsers,
  });
  const list = useQuery({
    queryKey: ['admin-audit', auditApiQuery(search)],
    queryFn: async () => {
      const response = await apiRequest(`/api/admin/audit${auditApiQuery(search)}`);
      return (await response.json()) as AuditPage;
    },
    placeholderData: (previous) => previous,
  });
  const detail = useQuery({
    queryKey: ['admin-audit-event', openId],
    enabled: openId !== null,
    queryFn: async () => {
      const response = await apiRequest(`/api/admin/audit/${openId}`);
      return (await response.json()) as { event: AuditDetail };
    },
  });

  const events = [...(list.data?.events ?? []), ...extra];
  const nextCursor = loadedCursor === undefined ? (list.data?.nextCursor ?? null) : loadedCursor;

  function apply(event: FormEvent) {
    event.preventDefault();
    setSearch(draft);
    setExtra([]);
    setLoadedCursor(undefined);
    setOpenId(null);
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const response = await apiRequest(`/api/admin/audit${auditApiQuery(search, nextCursor)}`);
      const page = (await response.json()) as AuditPage;
      setExtra((current) => [...current, ...page.events]);
      setLoadedCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }

  if (list.isPending || people.isPending) {
    return (
      <PageFrame title="Audit log" className="admin-audit-page">
        <OfflineBanner />
        <Skeleton />
      </PageFrame>
    );
  }

  if (list.isError) {
    return (
      <PageFrame title="Audit log" className="admin-audit-page">
        <OfflineBanner />
        <ErrorState
          title="Could not load the audit log"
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
      title="Audit log"
      className="admin-audit-page"
      empty={events.length === 0 ? 'No audit events match those filters.' : undefined}
    >
      <OfflineBanner />
      <form className="admin-audit-page__filters" onSubmit={apply}>
        <FilterSelect
          id="audit-person"
          label="Person"
          value={draft.actor}
          emptyLabel="All people"
          options={(people.data ?? []).map((person: ManagedUser) => ({
            value: person.id,
            label: person.name,
          }))}
          onChange={(actor) => setDraft({ ...draft, actor })}
        />
        <FilterSelect
          id="audit-action"
          label="Action"
          value={draft.action}
          emptyLabel="All actions"
          options={AUDIT_ACTIONS.map((action) => ({ value: action, label: action }))}
          onChange={(action) => setDraft({ ...draft, action })}
        />
        <TextField
          id="audit-record"
          label="Record"
          value={draft.entity}
          onChange={(event) => setDraft({ ...draft, entity: event.target.value })}
        />
        <TextField
          id="audit-from"
          label="From"
          type="date"
          value={draft.from}
          onChange={(event) => setDraft({ ...draft, from: event.target.value })}
        />
        <TextField
          id="audit-to"
          label="To"
          type="date"
          value={draft.to}
          onChange={(event) => setDraft({ ...draft, to: event.target.value })}
        />
        <Button type="submit" variant="secondary">
          Apply filters
        </Button>
      </form>
      {events.length > 0 ? (
        <DataList
          caption="Audit events"
          columns={[
            { key: 'at', header: 'When' },
            { key: 'person', header: 'Person' },
            { key: 'action', header: 'Action' },
            { key: 'record', header: 'Record' },
            { key: 'changes', header: 'Changes' },
          ]}
          rows={events.map((event) => ({
            id: event.id,
            cells: {
              at: formatSast(event.at),
              person: event.actorName ?? 'Unknown',
              action: event.action,
              record: `${event.entityType}${event.entityId ? ` ${event.entityId}` : ''}`,
              changes: (
                <div className="admin-audit-page__changes">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setOpenId(openId === event.id ? null : event.id)}
                  >
                    {openId === event.id ? 'Hide changes' : 'Show changes'}
                  </Button>
                  {openId === event.id ? <ChangeDetail detail={detail} /> : null}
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
    </PageFrame>
  );
}

function ChangeDetail({
  detail,
}: {
  detail: {
    isPending: boolean;
    isError: boolean;
    data?: { event: AuditDetail };
  };
}) {
  if (detail.isPending) {
    return <p>Loading changes.</p>;
  }
  if (detail.isError || !detail.data) {
    return <p>Could not load the changes.</p>;
  }
  const before = snapshotPairs(detail.data.event.before);
  const after = snapshotPairs(detail.data.event.after);
  return (
    <div className="admin-audit-page__pairs">
      <PairList title="Before" pairs={before} />
      <PairList title="After" pairs={after} />
    </div>
  );
}

function PairList({ title, pairs }: { title: string; pairs: { key: string; value: string }[] }) {
  return (
    <div>
      <h2>{title}</h2>
      {pairs.length === 0 ? (
        <p>None</p>
      ) : (
        <dl>
          {pairs.map((pair) => (
            <div key={pair.key}>
              <dt>{pair.key}</dt>
              <dd>{pair.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function FilterSelect({
  id,
  label,
  value,
  emptyLabel,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  emptyLabel: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="admin-audit-page__filter" htmlFor={id}>
      {label}
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{emptyLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
