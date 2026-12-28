import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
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
import './AdminVehiclesPage.css';

type ManagedVehicle = {
  id: string;
  registration: string;
  description: string | null;
  isActive: boolean;
};

type VehiclePage = {
  vehicles: ManagedVehicle[];
  nextCursor: string | null;
};

/**
 * WHY: a plate that has been used on a slip cannot be deleted. Deactivate hides it from
 * the submit form and leaves the old slips pointing at it. The confirmation stops a tap
 * from removing a vehicle the drivers still need today.
 */
export function AdminVehiclesPage() {
  const [extra, setExtra] = useState<ManagedVehicle[]>([]);
  const [loadedCursor, setLoadedCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [registration, setRegistration] = useState('');
  const [description, setDescription] = useState('');
  const [edit, setEdit] = useState<ManagedVehicle | null>(null);
  const [editDescription, setEditDescription] = useState('');
  const [deactivate, setDeactivate] = useState<ManagedVehicle | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | undefined>();

  const list = useQuery({
    queryKey: ['admin-vehicles'],
    queryFn: async () => {
      const response = await apiRequest('/api/admin/vehicles?limit=50');
      return (await response.json()) as VehiclePage;
    },
  });

  const vehicles = [...(list.data?.vehicles ?? []), ...extra];
  const nextCursor = loadedCursor === undefined ? (list.data?.nextCursor ?? null) : loadedCursor;

  async function refresh() {
    setExtra([]);
    setLoadedCursor(undefined);
    await list.refetch();
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const response = await apiRequest(
        `/api/admin/vehicles?limit=50&cursor=${encodeURIComponent(nextCursor)}`,
      );
      const page = (await response.json()) as VehiclePage;
      setExtra((current) => [...current, ...page.vehicles]);
      setLoadedCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }

  async function createVehicle(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFormError(undefined);
    try {
      await apiRequest('/api/admin/vehicles', {
        method: 'POST',
        body: JSON.stringify({
          registration: registration.trim(),
          description: description.trim() === '' ? null : description.trim(),
        }),
      });
      setAddOpen(false);
      setRegistration('');
      setDescription('');
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function saveDescription(event: FormEvent) {
    event.preventDefault();
    if (!edit) {
      return;
    }
    setBusy(true);
    setFormError(undefined);
    try {
      await apiRequest(`/api/admin/vehicles/${edit.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          description: editDescription.trim() === '' ? null : editDescription.trim(),
        }),
      });
      setEdit(null);
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeactivate() {
    if (!deactivate) {
      return;
    }
    setBusy(true);
    setFormError(undefined);
    try {
      await apiRequest(`/api/admin/vehicles/${deactivate.id}/deactivate`, {
        method: 'POST',
        body: '{}',
      });
      setDeactivate(null);
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (list.isPending) {
    return (
      <PageFrame title="Vehicles" className="admin-vehicles-page">
        <OfflineBanner />
        <Skeleton />
      </PageFrame>
    );
  }

  if (list.isError) {
    return (
      <PageFrame title="Vehicles" className="admin-vehicles-page">
        <OfflineBanner />
        <ErrorState
          title="Could not load vehicles"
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
      title="Vehicles"
      className="admin-vehicles-page"
      empty={vehicles.length === 0 ? 'No vehicles yet.' : undefined}
    >
      <OfflineBanner />
      <Button
        type="button"
        variant="primary"
        onClick={() => {
          setFormError(undefined);
          setAddOpen(true);
        }}
      >
        Add vehicle
      </Button>
      {vehicles.length > 0 ? (
        <DataList
          caption="Vehicles"
          columns={[
            { key: 'registration', header: 'Registration' },
            { key: 'description', header: 'Description' },
            { key: 'status', header: 'Status' },
            { key: 'actions', header: 'Actions' },
          ]}
          rows={vehicles.map((vehicle) => ({
            id: vehicle.id,
            cells: {
              registration: vehicle.registration,
              description: vehicle.description ?? '—',
              status: vehicle.isActive ? 'Active' : 'Inactive',
              actions: (
                <div className="admin-vehicles-page__actions">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setFormError(undefined);
                      setEditDescription(vehicle.description ?? '');
                      setEdit(vehicle);
                    }}
                  >
                    Edit description
                  </Button>
                  {vehicle.isActive ? (
                    <Button
                      type="button"
                      variant="danger"
                      onClick={() => {
                        setFormError(undefined);
                        setDeactivate(vehicle);
                      }}
                    >
                      Deactivate
                    </Button>
                  ) : null}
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

      <Modal open={addOpen} title="Add vehicle" onClose={() => setAddOpen(false)}>
        <form className="admin-vehicles-page__form" onSubmit={(event) => void createVehicle(event)}>
          {formError ? <Alert tone="error">{formError}</Alert> : null}
          <TextField
            id="new-vehicle-registration"
            label="Registration"
            value={registration}
            onChange={(event) => setRegistration(event.target.value)}
            required
          />
          <TextField
            id="new-vehicle-description"
            label="Description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <Button type="submit" variant="primary" loading={busy}>
            Create vehicle
          </Button>
        </form>
      </Modal>

      <Modal open={edit !== null} title="Edit description" onClose={() => setEdit(null)}>
        <form
          className="admin-vehicles-page__form"
          onSubmit={(event) => void saveDescription(event)}
        >
          {formError ? <Alert tone="error">{formError}</Alert> : null}
          <TextField
            id="edit-vehicle-description"
            label="Description"
            value={editDescription}
            onChange={(event) => setEditDescription(event.target.value)}
          />
          <Button type="submit" variant="primary" loading={busy}>
            Save description
          </Button>
        </form>
      </Modal>

      <Modal
        open={deactivate !== null}
        title="Deactivate this vehicle"
        onClose={() => setDeactivate(null)}
      >
        {formError ? <Alert tone="error">{formError}</Alert> : null}
        <p>Drivers will no longer see this plate on the submit form. Old slips keep the plate.</p>
        <Button
          type="button"
          variant="danger"
          loading={busy}
          onClick={() => void confirmDeactivate()}
        >
          Confirm deactivate
        </Button>
      </Modal>
    </PageFrame>
  );
}
