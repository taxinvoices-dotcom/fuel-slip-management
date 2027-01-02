import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { MoneyInput } from '../../components/MoneyInput/MoneyInput.tsx';
import { moneyInputError } from '../../components/MoneyInput/money-input.ts';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { SegmentChoice } from '../../components/SegmentChoice/SegmentChoice.tsx';
import { Select } from '../../components/Select/Select.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { apiRequest } from '../../lib/api.ts';
import { CompressImageError, compressImage } from '../../lib/compressImage.ts';
import {
  enqueueAndSend,
  getQueueItem,
  queueProgress,
  startSendQueue,
  subscribeQueue,
  type FuelType,
  type QueueItem,
} from '../../lib/sendQueue.ts';
import { clearSubmitDraft, loadSubmitDraft, saveSubmitDraft } from '../../lib/submitDraft.ts';
import './SubmitPage.css';

const LAST_FUEL_KEY = 'fsms.lastFuelType';

type VehicleOption = { id: string; registration: string };

type FieldErrors = {
  amount?: string;
  fuelType?: string;
  litres?: string;
  slipNumber?: string;
};

/**
 * WHY: the driver is often at a pump with one hand free. The first screen only
 * asks for the photo, and compression starts at once so it finishes while the
 * amount is typed. The idempotency key is created when the screen opens and kept
 * until this slip is sent or thrown away, so a second tap cannot create a second row.
 */
export function SubmitPage() {
  const [draftKey, setDraftKey] = useState<string>(() => crypto.randomUUID());
  const [step, setStep] = useState<'photo' | 'details' | 'sent' | 'queued'>('photo');
  const [photo, setPhoto] = useState<Blob | undefined>();
  const [previewUrl, setPreviewUrl] = useState<string | undefined>();
  const [compressing, setCompressing] = useState(false);
  const [photoError, setPhotoError] = useState<string | undefined>();
  const [amount, setAmount] = useState('');
  const [fuelType, setFuelType] = useState<FuelType | ''>(() => readLastFuel());
  const [vehicleId, setVehicleId] = useState('');
  const [vehicles, setVehicles] = useState<VehicleOption[]>([]);
  const [vehicleError, setVehicleError] = useState<string | undefined>();
  const [vehiclesLoading, setVehiclesLoading] = useState(false);
  const [litres, setLitres] = useState('');
  const [slipNumber, setSlipNumber] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [sendError, setSendError] = useState<string | undefined>();
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const sendingLock = useRef(false);
  const previewUrlRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    startSendQueue();
    let cancelled = false;
    // WHY: the first paint must wait for the saved draft. Showing an empty form first
    // would overwrite the stored slip with blank fields before the restore finished.
    loadSubmitDraft()
      .then((draft) => {
        if (cancelled || !draft) {
          return;
        }
        setDraftKey(draft.draftKey);
        setStep(draft.step);
        setAmount(draft.amount);
        setFuelType(draft.fuelType);
        setVehicleId(draft.vehicleId);
        setLitres(draft.litres);
        setSlipNumber(draft.slipNumber);
        if (draft.photo) {
          const nextUrl = URL.createObjectURL(draft.photo);
          revokePreview(previewUrlRef.current);
          previewUrlRef.current = nextUrl;
          setPreviewUrl(nextUrl);
          setPhoto(draft.photo);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setDraftReady(true);
        }
      });
    return () => {
      cancelled = true;
      revokePreview(previewUrlRef.current);
    };
  }, []);

  useEffect(() => {
    if (!draftReady || (step !== 'photo' && step !== 'details')) {
      return;
    }
    void saveSubmitDraft(
      { draftKey, step, amount, fuelType, vehicleId, litres, slipNumber },
      photo,
    ).catch(() => undefined);
  }, [draftReady, draftKey, step, amount, fuelType, vehicleId, litres, slipNumber, photo]);

  useEffect(() => {
    if (step !== 'details') {
      return;
    }
    let cancelled = false;
    setVehiclesLoading(true);
    setVehicleError(undefined);
    loadVehicles()
      .then((list) => {
        if (!cancelled) {
          setVehicles(list);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setVehicleError('Could not load vehicles. You can still send without one.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setVehiclesLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [step]);

  useEffect(() => {
    if (!sending) {
      return;
    }
    const unsubscribe = subscribeQueue(() => {
      setProgress(queueProgress());
    });
    return unsubscribe;
  }, [sending]);

  async function onPhotoChosen(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    setPhotoError(undefined);
    setCompressing(true);
    try {
      const compressed = await compressImage(file);
      const nextUrl = URL.createObjectURL(compressed);
      revokePreview(previewUrlRef.current);
      previewUrlRef.current = nextUrl;
      setPreviewUrl(nextUrl);
      setPhoto(compressed);
    } catch (caught) {
      const message =
        caught instanceof CompressImageError
          ? caught.message
          : 'Could not prepare this photo. Take the photo again.';
      setPhotoError(message);
    } finally {
      setCompressing(false);
    }
  }

  function retake() {
    revokePreview(previewUrlRef.current);
    previewUrlRef.current = undefined;
    setPreviewUrl(undefined);
    setPhoto(undefined);
    setPhotoError(undefined);
  }

  function startAnother() {
    void clearSubmitDraft();
    retake();
    setDraftKey(crypto.randomUUID());
    setStep('photo');
    setAmount('');
    setLitres('');
    setSlipNumber('');
    setErrors({});
    setSendError(undefined);
    setSending(false);
    sendingLock.current = false;
    setProgress(0);
  }

  async function onSend() {
    if (sendingLock.current || !photo) {
      return;
    }
    const nextErrors = validateDetails({ amount, fuelType, litres, slipNumber });
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0 || fuelType === '') {
      return;
    }
    sendingLock.current = true;
    setSending(true);
    setSendError(undefined);
    localStorage.setItem(LAST_FUEL_KEY, fuelType);
    try {
      await enqueueAndSend({
        id: draftKey,
        photoBlob: photo,
        fields: {
          amount,
          fuelType,
          vehicleId: vehicleId === '' ? undefined : vehicleId,
          litres: litres.trim() === '' ? undefined : litres.trim(),
          slipNumber: slipNumber.trim() === '' ? undefined : slipNumber.trim(),
        },
      });
      const leftover = await waitForDraft(draftKey);
      if (!leftover) {
        void clearSubmitDraft();
        setStep('sent');
        return;
      }
      if (leftover.state === 'failed') {
        setSendError(leftover.lastError ?? 'Could not send this slip. Try again.');
        sendingLock.current = false;
        setSending(false);
        return;
      }
      if (leftover.state === 'needs_confirm') {
        sendingLock.current = false;
        setSending(false);
        return;
      }
      void clearSubmitDraft();
      setStep('queued');
    } catch {
      setSendError('Could not save this slip on the phone. Try again.');
      sendingLock.current = false;
      setSending(false);
    }
  }

  useEffect(() => {
    // WHY: a 503 queues the slip and the retry can succeed a few seconds later. The
    // listener used to stop when the queued screen opened, so the driver stayed on
    // "Saved on your phone" after the slip had already been stored.
    if (step !== 'details' && step !== 'queued') {
      return;
    }
    const unsubscribe = subscribeQueue((event) => {
      if (event.type === 'sent' && event.id === draftKey) {
        void clearSubmitDraft();
        setStep('sent');
      }
      if (event.type === 'queued' && event.id === draftKey) {
        void clearSubmitDraft();
        setStep('queued');
      }
      if (event.type === 'failed' && event.id === draftKey) {
        setSendError(event.message);
        setStep('details');
        sendingLock.current = false;
        setSending(false);
      }
      if (event.type === 'duplicate' && event.id === draftKey) {
        setStep('details');
        sendingLock.current = false;
        setSending(false);
      }
    });
    return unsubscribe;
  }, [draftKey, step]);

  if (!draftReady) {
    return (
      <PageFrame title="Send a slip" className="submit-page">
        <OfflineBanner />
        <p>Loading the slip.</p>
      </PageFrame>
    );
  }

  if (step === 'sent') {
    return (
      <PageFrame title="Sent" className="submit-page">
        <OfflineBanner />
        <Alert tone="info">Sent. The slip was saved.</Alert>
        <Button type="button" variant="primary" onClick={startAnother}>
          Dismiss
        </Button>
      </PageFrame>
    );
  }

  if (step === 'queued') {
    return (
      <PageFrame title="Saved on your phone" className="submit-page">
        <OfflineBanner />
        <Alert tone="info">Saved on your phone. It will send when you have signal.</Alert>
        <Button type="button" variant="primary" onClick={startAnother}>
          Dismiss
        </Button>
      </PageFrame>
    );
  }

  if (step === 'photo') {
    return (
      <PageFrame title="Send a slip" className="submit-page">
        <OfflineBanner />
        <SubmitHelp open={helpOpen} onToggle={() => setHelpOpen((current) => !current)} />
        {photoError ? <Alert tone="error">{photoError}</Alert> : null}
        {compressing ? <Alert tone="info">Preparing the photo.</Alert> : null}
        {previewUrl ? (
          <img className="submit-page__preview" src={previewUrl} alt="Slip preview" />
        ) : null}
        <label className="submit-page__photo-button">
          Take photo of slip
          <input
            className="submit-page__file"
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(event) => {
              void onPhotoChosen(event);
            }}
          />
        </label>
        <label className="submit-page__gallery">
          Choose from gallery
          <input
            className="submit-page__file"
            type="file"
            accept="image/*"
            onChange={(event) => {
              void onPhotoChosen(event);
            }}
          />
        </label>
        {previewUrl ? (
          <Button type="button" variant="secondary" onClick={retake}>
            Retake
          </Button>
        ) : null}
        {photo ? (
          <Button
            type="button"
            variant="primary"
            onClick={() => {
              setStep('details');
            }}
          >
            Next
          </Button>
        ) : (
          <p className="submit-page__field-error">Take a photo of the slip before you continue.</p>
        )}
      </PageFrame>
    );
  }

  return (
    <PageFrame title="Slip details" className="submit-page">
      <OfflineBanner />
      <SubmitHelp open={helpOpen} onToggle={() => setHelpOpen((current) => !current)} />
      {sendError ? <Alert tone="error">{sendError}</Alert> : null}
      {vehicleError ? <Alert tone="error">{vehicleError}</Alert> : null}
      {vehiclesLoading ? <Alert tone="info">Loading vehicles.</Alert> : null}
      {sending ? (
        <label className="submit-page__progress">
          Sending
          <progress max={1} value={progress} />
        </label>
      ) : null}
      <form
        className="submit-page__form"
        onSubmit={(event) => {
          event.preventDefault();
          void onSend();
        }}
      >
        <MoneyInput
          id="amount"
          label="Amount"
          value={amount}
          error={errors.amount}
          autoFocus
          onChange={(next) => {
            setAmount(next);
            setErrors((current) => ({ ...current, amount: undefined }));
          }}
        />
        <div>
          <SegmentChoice
            label="Fuel"
            name="fuel"
            value={fuelType}
            options={[
              { value: 'petrol', label: 'Petrol' },
              { value: 'diesel', label: 'Diesel' },
            ]}
            onChange={(value) => {
              if (value === 'petrol' || value === 'diesel') {
                setFuelType(value);
              }
            }}
          />
          {errors.fuelType ? <p className="submit-page__field-error">{errors.fuelType}</p> : null}
        </div>
        <Select
          id="vehicle"
          label="Vehicle (optional)"
          value={vehicleId}
          emptyLabel="No vehicle"
          options={vehicles.map((vehicle) => ({
            value: vehicle.id,
            label: vehicle.registration,
          }))}
          onChange={setVehicleId}
        />
        <details className="submit-page__more">
          <summary>Add more details</summary>
          <TextField
            id="litres"
            label="Litres"
            inputMode="decimal"
            value={litres}
            error={errors.litres}
            onChange={(event) => {
              setLitres(event.target.value);
            }}
          />
          <TextField
            id="slip-number"
            label="Slip number"
            value={slipNumber}
            error={errors.slipNumber}
            onChange={(event) => {
              setSlipNumber(event.target.value);
            }}
          />
        </details>
        <Button type="submit" variant="primary" loading={sending}>
          Send slip
        </Button>
      </form>
    </PageFrame>
  );
}

/**
 * WHY: a driver at the pump may not remember the order. Five short lines stay on
 * the send screen, and the Help control keeps them closed until they are needed.
 */
function SubmitHelp({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <div className="submit-page__help">
      <button type="button" className="submit-page__help-link" onClick={onToggle}>
        Help
      </button>
      {open ? (
        <ol>
          <li>Take a photo of the slip.</li>
          <li>Tap Next.</li>
          <li>Type the amount in rand.</li>
          <li>Choose petrol or diesel.</li>
          <li>Tap Send slip.</li>
        </ol>
      ) : null}
    </div>
  );
}

function validateDetails(input: {
  amount: string;
  fuelType: FuelType | '';
  litres: string;
  slipNumber: string;
}): FieldErrors {
  const errors: FieldErrors = {};
  if (input.amount.trim() === '') {
    errors.amount = 'Enter the amount in rand, for example 850.50';
  } else {
    const moneyError = moneyInputError(input.amount);
    if (moneyError) {
      errors.amount = moneyError;
    }
  }
  if (input.fuelType === '') {
    errors.fuelType = 'Choose petrol or diesel.';
  }
  const litres = input.litres.trim();
  if (litres !== '' && !/^\d+(\.\d{1,2})?$/.test(litres)) {
    errors.litres = 'Enter litres with at most two decimal places, for example 45.20.';
  }
  if (input.slipNumber.trim().length > 40) {
    errors.slipNumber = 'The slip number must be 40 characters or fewer.';
  }
  return errors;
}

function readLastFuel(): FuelType | '' {
  const stored = localStorage.getItem(LAST_FUEL_KEY);
  return stored === 'petrol' || stored === 'diesel' ? stored : '';
}

function revokePreview(url: string | undefined): void {
  if (url) {
    URL.revokeObjectURL(url);
  }
}

async function waitForDraft(id: string): Promise<QueueItem | undefined> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const item = await getQueueItem(id);
    if (!item || item.state !== 'sending') {
      return item;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return getQueueItem(id);
}

async function loadVehicles(): Promise<VehicleOption[]> {
  const vehicles: VehicleOption[] = [];
  let cursor: string | null = null;
  do {
    const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    const response = await apiRequest(`/api/vehicles/active${query}`);
    const body = (await response.json()) as {
      vehicles?: VehicleOption[];
      nextCursor?: string | null;
    };
    vehicles.push(...(body.vehicles ?? []));
    cursor = body.nextCursor ?? null;
  } while (cursor !== null);
  return vehicles;
}
