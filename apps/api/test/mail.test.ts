import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { backoffMinutes, MAX_DELIVERY_ATTEMPTS } from '../src/modules/mail/backoff.ts';
import { redactEmailAddresses, slipNoticeText } from '../src/modules/mail/message.ts';
import { createEmailProvider, createResendProvider } from '../src/modules/mail/provider.ts';
import { writeWorkerHealth } from '../src/worker.ts';

describe('mail delivery', () => {
  it('waits 1, 5, 30, then 120 minutes and stops after 6 attempts', () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((attempt) => backoffMinutes(attempt)),
      [1, 5, 30, 120, 120],
    );
    assert.equal(MAX_DELIVERY_ATTEMPTS, 6);
  });

  it('builds a slip notice with no photo and no storage key', () => {
    const notice = slipNoticeText({
      slipId: '11111111-1111-4111-8111-111111111111',
      driverName: 'Dev Driver 01',
      vehicle: 'CA123456',
      amount: '42.50',
      fuelType: 'diesel',
      slipAt: new Date('2026-12-17T12:47:00.000Z'),
      appOrigin: 'http://localhost:5173',
    });
    assert.equal(notice.subject, 'New fuel slip: R42.50 diesel by Dev Driver 01');
    assert.match(notice.text, /Driver: Dev Driver 01/);
    assert.match(notice.text, /Vehicle: CA123456/);
    assert.match(notice.text, /Amount: R42.50/);
    assert.match(notice.text, /Fuel: diesel/);
    assert.match(notice.text, /SAST/);
    assert.match(notice.text, /\/finance\/slips\/11111111-1111-4111-8111-111111111111/);
    assert.equal(/photo|X-Amz|\.jpg|storage key/i.test(notice.text), false);
    assert.equal(notice.text.includes('slips/secret-photo-key.jpg'), false);
  });

  it('drops an email address from a provider error', () => {
    assert.equal(
      redactEmailAddresses('mailbox down for finance.one@example.com'),
      'mailbox down for [email]',
    );
  });

  it('sends plain text to Resend and does not attach a file', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const provider = createResendProvider(
      {
        provider: 'resend',
        smtpHost: 'localhost',
        smtpPort: 1025,
        from: 'Fuel Slips <slips@localhost>',
        resendApiKey: 're_test',
      },
      (async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    );
    await provider.send({
      to: 'finance.one@example.com',
      subject: 'New fuel slip: R1.00 petrol by A',
      text: 'Amount: R1.00',
    });
    const body = calls[0]?.body as { text?: string; attachments?: unknown; html?: string };
    assert.equal(calls[0]?.url, 'https://api.resend.com/emails');
    assert.equal(body.text, 'Amount: R1.00');
    assert.equal(body.attachments, undefined);
    assert.equal(body.html, undefined);
  });

  it('refuses SES so the worker does not start a sender it cannot use', () => {
    assert.throws(
      () =>
        createEmailProvider({
          provider: 'ses',
          smtpHost: 'localhost',
          smtpPort: 1025,
          from: 'Fuel Slips <slips@localhost>',
        }),
      /ses is not available/,
    );
  });

  it('writes a health line a monitor can read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsms-worker-'));
    const file = join(dir, 'health');
    await writeWorkerHealth(file, 3, 120);
    const text = await readFile(file, 'utf8');
    const body = JSON.parse(text) as { pending: number; oldestPendingAgeSeconds: number };
    assert.equal(body.pending, 3);
    assert.equal(body.oldestPendingAgeSeconds, 120);
  });
});
