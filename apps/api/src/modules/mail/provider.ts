import nodemailer from 'nodemailer';
import type { AppConfig } from '../../config/env.ts';

export type OutboundEmail = {
  to: string;
  subject: string;
  text: string;
};

/**
 * WHY: the worker asks one object to send. SMTP and Resend stay behind that object, so a
 * change of provider does not change the retry or the lock. A test passes a fake.
 */
export type EmailProvider = {
  send: (message: OutboundEmail) => Promise<void>;
};

type EmailConfig = AppConfig['email'];

/**
 * WHY: Mailpit is the local catcher and does not need a real account. Auth is added only
 * when a user is set, so an empty local password is not sent as a login.
 */
export function createSmtpProvider(email: EmailConfig): EmailProvider {
  const transport = nodemailer.createTransport({
    host: email.smtpHost,
    port: email.smtpPort,
    secure: false,
    auth:
      email.smtpUser === undefined
        ? undefined
        : { user: email.smtpUser, pass: email.smtpPassword ?? '' },
  });
  return {
    async send(message) {
      await transport.sendMail({
        from: email.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      });
    },
  };
}

/**
 * WHY: Resend is the production sender. The body is plain text and has no attachment,
 * so the slip photo cannot leave through this call. The response body is not returned,
 * because it can echo the recipient address.
 */
export function createResendProvider(
  email: EmailConfig,
  fetchImpl: typeof fetch = fetch,
): EmailProvider {
  const apiKey = email.resendApiKey;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER is resend.');
  }
  return {
    async send(message) {
      const response = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: email.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
        }),
      });
      if (!response.ok) {
        throw new Error(`Resend rejected the message (${response.status}).`);
      }
    },
  };
}

/**
 * WHY: one function reads the config. The worker does not branch on the provider name.
 * SES is named in the environment and is not this sender. Starting with it would drop mail.
 */
export function createEmailProvider(email: EmailConfig): EmailProvider {
  if (email.provider === 'smtp') {
    return createSmtpProvider(email);
  }
  if (email.provider === 'resend') {
    return createResendProvider(email);
  }
  throw new Error('EMAIL_PROVIDER ses is not available. Use smtp or resend.');
}
