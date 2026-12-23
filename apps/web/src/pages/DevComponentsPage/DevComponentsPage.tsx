import { useState } from 'react';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { DataList } from '../../components/DataList/DataList.tsx';
import { EmptyState } from '../../components/EmptyState/EmptyState.tsx';
import { ErrorState } from '../../components/ErrorState/ErrorState.tsx';
import { Modal } from '../../components/Modal/Modal.tsx';
import { MoneyInput } from '../../components/MoneyInput/MoneyInput.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { SegmentChoice } from '../../components/SegmentChoice/SegmentChoice.tsx';
import { Select } from '../../components/Select/Select.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { Spinner } from '../../components/Spinner/Spinner.tsx';
import { StatusChip } from '../../components/StatusChip/StatusChip.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { Toast } from '../../components/Toast/Toast.tsx';
import './DevComponentsPage.css';

const vehicles = [
  { value: 'veh-1', label: 'CA 123-456' },
  { value: 'veh-2', label: 'CA 987-654' },
];

/**
 * WHY: this catalogue is a development page. It shows every shared control in each
 * state so a later screen can copy a working example. Production must not ship it.
 */
export function DevComponentsPage() {
  const [amount, setAmount] = useState('1250.50');
  const [fuel, setFuel] = useState('diesel');
  const [vehicle, setVehicle] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [toast, setToast] = useState<string | undefined>();

  return (
    <div className="dev-components">
      <OfflineBanner />
      <h1>Components</h1>

      <section>
        <h2>Buttons</h2>
        <div className="dev-components__row">
          <Button type="button" variant="primary">
            Primary
          </Button>
          <Button type="button" variant="secondary">
            Secondary
          </Button>
          <Button type="button" variant="danger">
            Danger
          </Button>
          <Button type="button" variant="primary" loading>
            Saving
          </Button>
          <Button type="button" variant="secondary" disabled>
            Disabled
          </Button>
        </div>
      </section>

      <section>
        <h2>Fields</h2>
        <TextField id="dev-name" label="Driver" hint="As printed on the slip." />
        <TextField id="dev-error" label="Slip number" error="Enter the slip number." />
        <MoneyInput id="dev-amount" label="Amount" value={amount} onChange={setAmount} />
        <SegmentChoice
          label="Fuel"
          name="dev-fuel"
          value={fuel}
          options={[
            { value: 'petrol', label: 'Petrol' },
            { value: 'diesel', label: 'Diesel' },
          ]}
          onChange={setFuel}
        />
        <Select
          id="dev-vehicle"
          label="Vehicle"
          value={vehicle}
          options={vehicles}
          onChange={setVehicle}
        />
      </section>

      <section>
        <h2>Messages</h2>
        <Alert tone="info">The slip is waiting to send.</Alert>
        <Alert tone="error">The slip could not be sent.</Alert>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setToast('Slip saved on this phone.');
          }}
        >
          Show toast
        </Button>
        {toast ? (
          <Toast
            message={toast}
            onDismiss={() => {
              setToast(undefined);
            }}
          />
        ) : null}
      </section>

      <section>
        <h2>Status</h2>
        <div className="dev-components__row">
          <StatusChip status="submitted" />
          <StatusChip status="verified" />
          <StatusChip status="queried" />
          <StatusChip status="voided" />
        </div>
        <Spinner />
        <Skeleton />
        <EmptyState title="No slips yet">Submit a slip to see it here.</EmptyState>
        <ErrorState
          title="Could not load slips"
          message="Check the signal and try again."
          onRetry={() => undefined}
        />
      </section>

      <section>
        <h2>List</h2>
        <DataList
          caption="Recent slips"
          columns={[
            { key: 'date', header: 'Date' },
            { key: 'amount', header: 'Amount' },
            { key: 'status', header: 'Status' },
          ]}
          rows={[
            {
              id: '1',
              cells: {
                date: '23 Dec 2026',
                amount: 'R 1 250.50',
                status: <StatusChip status="submitted" />,
              },
            },
          ]}
        />
      </section>

      <section>
        <h2>Modal</h2>
        <Button
          type="button"
          variant="primary"
          onClick={() => {
            setModalOpen(true);
          }}
        >
          Open modal
        </Button>
        <Modal
          open={modalOpen}
          title="Void this slip?"
          onClose={() => {
            setModalOpen(false);
          }}
        >
          <p>The slip stays on the audit log.</p>
          <Button
            type="button"
            variant="danger"
            onClick={() => {
              setModalOpen(false);
            }}
          >
            Void slip
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setModalOpen(false);
            }}
          >
            Cancel
          </Button>
        </Modal>
      </section>
    </div>
  );
}
