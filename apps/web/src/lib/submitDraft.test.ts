import { beforeEach, describe, expect, it } from 'vitest';
import { clearSubmitDraft, loadSubmitDraft, saveSubmitDraft } from './submitDraft.ts';

beforeEach(async () => {
  sessionStorage.clear();
  await clearSubmitDraft();
});

describe('submit draft', () => {
  it('returns the half-filled slip and the photo after a reload of the same tab', async () => {
    const photo = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
    await saveSubmitDraft(
      {
        draftKey: 'draft-1',
        step: 'details',
        amount: '850.50',
        fuelType: 'diesel',
        vehicleId: '',
        litres: '',
        slipNumber: '',
      },
      photo,
    );
    const loaded = await loadSubmitDraft();
    expect(loaded?.amount).toBe('850.50');
    expect(loaded?.fuelType).toBe('diesel');
    expect(loaded?.step).toBe('details');
    expect(loaded?.photo?.size).toBe(3);
  });

  it('drops a draft whose stored text is not a slip', async () => {
    sessionStorage.setItem('fsms.submitDraft', '{"amount":1}');
    expect(await loadSubmitDraft()).toBeUndefined();
    expect(sessionStorage.getItem('fsms.submitDraft')).toBeNull();
  });
});
