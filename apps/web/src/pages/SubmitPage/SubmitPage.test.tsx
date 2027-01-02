import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSendQueueForTests, setSlipUploaderForTests } from '../../lib/sendQueue.ts';
import { clearSubmitDraft } from '../../lib/submitDraft.ts';
import { SubmitPage } from './SubmitPage.tsx';

vi.mock('../../lib/compressImage.ts', () => ({
  CompressImageError: class CompressImageError extends Error {},
  compressImage: async (file: Blob) => file,
}));

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  await clearSubmitDraft();
  await resetSendQueueForTests();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ vehicles: [{ id: 'v1', registration: 'CA 123-456' }], nextCursor: null }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    ),
  );
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:preview'),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await resetSendQueueForTests();
});

async function choosePhoto() {
  await screen.findByText('Take a photo of the slip before you continue.');
  const input = document.querySelector('input[capture="environment"]');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error('camera input missing');
  }
  const file = new File([new Uint8Array([1, 2, 3])], 'slip.jpg', { type: 'image/jpeg' });
  fireEvent.change(input, { target: { files: [file] } });
  expect(await screen.findByRole('button', { name: 'Next' })).toBeTruthy();
}

describe('submit page', () => {
  it('asks for a photo in plain words before the amount step', async () => {
    render(<SubmitPage />);
    expect(await screen.findByText('Take a photo of the slip before you continue.')).toBeTruthy();
  });

  it('asks for the amount in plain words when Send is tapped too early', async () => {
    render(<SubmitPage />);
    await choosePhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByLabelText('Amount')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send slip' }));
    expect(await screen.findByText('Enter the amount in rand, for example 850.50')).toBeTruthy();
  });

  it('shows the five help steps on the send screen', async () => {
    render(<SubmitPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Help' }));
    expect(screen.getByText('Take a photo of the slip.')).toBeTruthy();
    expect(screen.getByText('Tap Next.')).toBeTruthy();
    expect(screen.getByText('Type the amount in rand.')).toBeTruthy();
    expect(screen.getByText('Choose petrol or diesel.')).toBeTruthy();
    expect(screen.getByText('Tap Send slip.')).toBeTruthy();
  });

  it('keeps the Sent confirmation until Dismiss is tapped', async () => {
    setSlipUploaderForTests(async () => ({ kind: 'sent' }));
    render(<SubmitPage />);
    await choosePhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(await screen.findByLabelText('Amount'), { target: { value: '850.50' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Diesel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send slip' }));
    expect(await screen.findByRole('heading', { name: 'Sent' })).toBeTruthy();
    expect(screen.getByText('Sent. The slip was saved.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByRole('heading', { name: 'Send a slip' })).toBeTruthy();
  });

  it('keeps the slip on the phone when the upload must wait', async () => {
    setSlipUploaderForTests(async () => ({ kind: 'retry', status: 503, message: 'Busy' }));
    render(<SubmitPage />);
    await choosePhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(await screen.findByLabelText('Amount'), { target: { value: '850.50' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Petrol' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send slip' }));
    expect(
      await screen.findByText('Saved on your phone. It will send when you have signal.'),
    ).toBeTruthy();
  });

  it('shows Sent when a queued slip is stored on the next try', async () => {
    let calls = 0;
    setSlipUploaderForTests(async () => {
      calls += 1;
      if (calls === 1) {
        return { kind: 'retry', status: 503, message: 'Busy' };
      }
      return { kind: 'sent' };
    });
    render(<SubmitPage />);
    await choosePhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(await screen.findByLabelText('Amount'), { target: { value: '850.50' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Diesel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send slip' }));
    expect(
      await screen.findByText('Saved on your phone. It will send when you have signal.'),
    ).toBeTruthy();
    // WHY: the first retry waits about two seconds. The queued screen has to stay
    // subscribed, or this confirmation never replaces the saved-on-phone message.
    expect(await screen.findByRole('heading', { name: 'Sent' }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText('Sent. The slip was saved.')).toBeTruthy();
  });

  it('ignores a second Send tap while the first upload is still running', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    setSlipUploaderForTests(
      () =>
        new Promise((resolve) => {
          calls += 1;
          release = () => {
            resolve({ kind: 'sent' });
          };
        }),
    );
    render(<SubmitPage />);
    await choosePhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(await screen.findByLabelText('Amount'), { target: { value: '850.50' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Diesel' }));
    const send = screen.getByRole('button', { name: 'Send slip' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => {
      expect(calls).toBe(1);
    });
    release?.();
    expect(await screen.findByRole('heading', { name: 'Sent' })).toBeTruthy();
  });

  it('puts the half-filled slip back after the screen opens again', async () => {
    render(<SubmitPage />);
    await choosePhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(await screen.findByLabelText('Amount'), { target: { value: '850.50' } });
    await waitFor(() => {
      expect(sessionStorage.getItem('fsms.submitDraft')).toContain('850.50');
    });
    cleanup();
    render(<SubmitPage />);
    expect(await screen.findByDisplayValue('850.50')).toBeTruthy();
  });
});
