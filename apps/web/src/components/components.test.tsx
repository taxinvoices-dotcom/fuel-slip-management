import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Alert } from './Alert/Alert.tsx';
import { Button } from './Button/Button.tsx';
import { DataList } from './DataList/DataList.tsx';
import { EmptyState } from './EmptyState/EmptyState.tsx';
import { ErrorState } from './ErrorState/ErrorState.tsx';
import { Modal } from './Modal/Modal.tsx';
import { MoneyInput } from './MoneyInput/MoneyInput.tsx';
import { OfflineBanner } from './OfflineBanner/OfflineBanner.tsx';
import { SegmentChoice } from './SegmentChoice/SegmentChoice.tsx';
import { Select } from './Select/Select.tsx';
import { Skeleton } from './Skeleton/Skeleton.tsx';
import { Spinner } from './Spinner/Spinner.tsx';
import { StatusChip } from './StatusChip/StatusChip.tsx';
import { TextField } from './TextField/TextField.tsx';
import { Toast } from './Toast/Toast.tsx';

expect.extend(toHaveNoViolations);

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function expectNoAxeViolations(container: HTMLElement) {
  expect(await axe(container)).toHaveNoViolations();
}

function MoneyHarness({ initial = '' }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return <MoneyInput id="amount" label="Amount" value={value} onChange={setValue} />;
}

function FuelHarness() {
  const [value, setValue] = useState('petrol');
  return (
    <SegmentChoice
      label="Fuel"
      name="fuel"
      value={value}
      options={[
        { value: 'petrol', label: 'Petrol' },
        { value: 'diesel', label: 'Diesel' },
      ]}
      onChange={setValue}
    />
  );
}

describe('shared components', () => {
  it.each([
    [
      'Button',
      <Button type="button" variant="primary">
        Save
      </Button>,
    ],
    ['TextField', <TextField id="driver" label="Driver" hint="As printed on the slip." />],
    ['MoneyInput', <MoneyHarness initial="12.50" />],
    ['SegmentChoice', <FuelHarness />],
    [
      'Select',
      <Select
        id="vehicle"
        label="Vehicle"
        value="veh-1"
        options={[{ value: 'veh-1', label: 'CA 123-456' }]}
        onChange={() => undefined}
      />,
    ],
    ['Alert error', <Alert tone="error">Could not save.</Alert>],
    ['Alert info', <Alert tone="info">Waiting to send.</Alert>],
    ['Toast', <Toast message="Saved." onDismiss={() => undefined} />],
    ['Spinner', <Spinner />],
    ['Skeleton', <Skeleton />],
    ['EmptyState', <EmptyState title="No slips yet" />],
    [
      'ErrorState',
      <ErrorState title="Could not load" message="Try again." onRetry={() => undefined} />,
    ],
    ['StatusChip', <StatusChip status="submitted" />],
    [
      'DataList',
      <DataList
        caption="Slips"
        columns={[{ key: 'amount', header: 'Amount' }]}
        rows={[{ id: '1', cells: { amount: 'R 12.50' } }]}
      />,
    ],
    [
      'Modal',
      <Modal open title="Void this slip?" onClose={() => undefined}>
        <Button type="button" variant="secondary">
          Cancel
        </Button>
      </Modal>,
    ],
    ['OfflineBanner', <OfflineBanner />],
  ] as const)('%s passes axe checks', async (name, ui) => {
    if (name === 'OfflineBanner') {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    }
    const { container } = render(<main>{ui}</main>);
    await expectNoAxeViolations(container);
  });

  it('converts a comma decimal and rejects a third decimal or letters', async () => {
    render(<MoneyHarness />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '12,5' } });
    expect((input as HTMLInputElement).value).toBe('12.5');

    fireEvent.change(input, { target: { value: '12.345' } });
    expect(screen.getByText('Use at most two decimal places.')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'abc' } });
    expect(screen.getByText('Enter an amount in rand, for example 1250.50.')).toBeTruthy();
  });

  it('traps focus inside the modal and returns it to the opener', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Button
            type="button"
            variant="primary"
            onClick={() => {
              setOpen(true);
            }}
          >
            Open
          </Button>
          <Modal
            open={open}
            title="Void this slip?"
            onClose={() => {
              setOpen(false);
            }}
          >
            <Button type="button" variant="danger">
              Void
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
          </Modal>
        </>
      );
    }

    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    opener.click();
    const dialog = await screen.findByRole('dialog', { name: 'Void this slip?' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Void' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('moves the fuel choice with the keyboard', () => {
    render(<FuelHarness />);
    const petrol = screen.getByRole('radio', { name: 'Petrol' });
    petrol.focus();
    fireEvent.keyDown(petrol, { key: 'ArrowRight' });
    const diesel = screen.getByRole('radio', { name: 'Diesel' });
    expect(diesel.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(diesel);
  });

  it('preselects the last vehicle stored on this phone', () => {
    localStorage.setItem('fsms.lastVehicleId', 'veh-2');
    function Harness() {
      const [value, setValue] = useState('');
      return (
        <Select
          id="vehicle"
          label="Vehicle"
          value={value}
          options={[
            { value: 'veh-1', label: 'CA 123-456' },
            { value: 'veh-2', label: 'CA 987-654' },
          ]}
          onChange={setValue}
        />
      );
    }
    render(<Harness />);
    expect((screen.getByLabelText('Vehicle') as HTMLSelectElement).value).toBe('veh-2');
  });

  it('shows the offline banner when the browser goes offline', () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    render(<OfflineBanner />);
    window.dispatchEvent(new Event('offline'));
    expect(screen.getByRole('status').textContent).toContain('You are offline');
  });
});
