export const SENTRY_TRACES_SAMPLE_RATE = 0.1;

type SentryEventLike = {
  tags?: Record<string, unknown>;
  request?: {
    headers?: Record<string, string | undefined>;
    data?: unknown;
    cookies?: unknown;
  };
};

type SentryModule = {
  init: (options: {
    dsn: string;
    sendDefaultPii: boolean;
    tracesSampleRate: number;
    beforeSend: (event: SentryEventLike) => SentryEventLike;
  }) => void;
  captureException: (error: unknown) => void;
  getIsolationScope: () => { setTag: (name: string, value: string) => void };
};

let sentry: SentryModule | undefined;

/**
 * WHY: the request id is the only handle that joins a Sentry event to the API log.
 * The email, the body, and the cookie are removed so a stack trace is not a second
 * copy of a slip or a password. The sample rate is one event in ten so tracing does
 * not store every driver request.
 */
export function attachRequestId<T extends SentryEventLike>(event: T, requestId?: string): T {
  const headers = event.request?.headers;
  const headerId = headers?.['x-request-id'] ?? headers?.['X-Request-Id'];
  const tagId = typeof event.tags?.request_id === 'string' ? event.tags.request_id : undefined;
  const id = requestId ?? tagId ?? (typeof headerId === 'string' ? headerId : undefined);
  if (id !== undefined && id.length > 0) {
    event.tags = { ...event.tags, request_id: id };
  }
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
  }
  return event;
}

/**
 * WHY: an empty DSN must not open a connection to Sentry. Local development stays quiet.
 * The module is loaded only after a DSN is present.
 */
export async function initSentry(dsn: string | undefined): Promise<void> {
  if (sentry || dsn === undefined || dsn.length === 0) {
    return;
  }
  const loaded = (await import('@sentry/node')) as unknown as SentryModule;
  loaded.init({
    dsn,
    sendDefaultPii: false,
    tracesSampleRate: SENTRY_TRACES_SAMPLE_RATE,
    beforeSend(event) {
      return attachRequestId(event);
    },
  });
  sentry = loaded;
}

export function tagSentryRequest(requestId: string): void {
  sentry?.getIsolationScope().setTag('request_id', requestId);
}

export function captureSentry(error: unknown): void {
  sentry?.captureException(error);
}
