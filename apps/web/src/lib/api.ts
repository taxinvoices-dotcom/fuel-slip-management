export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly retryAfterSeconds: number | undefined;
  readonly body: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string,
    retryAfterSeconds?: number,
    body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
    this.body = body;
  }
}

type ApiErrorListener = (error: ApiError, path: string) => void;

let apiErrorListener: ApiErrorListener | undefined;

/**
 * WHY: a 401 on a signed-in screen means the session ended. One listener lets the auth
 * provider clear the user without every page repeating that redirect.
 */
export function setApiErrorListener(listener: ApiErrorListener | undefined): void {
  apiErrorListener = listener;
}

/**
 * WHY: the slip upload uses XMLHttpRequest so the phone can show progress. That path
 * never passes through apiRequest, and a 401 there would otherwise leave the driver
 * on the form after the session ended.
 */
export function notifyApiError(error: ApiError, path: string): void {
  apiErrorListener?.(error, path);
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (raw === null || raw === '') {
    return undefined;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? seconds : undefined;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type ErrorBody = {
  error?: {
    code?: unknown;
    message?: unknown;
    requestId?: unknown;
  };
};

/**
 * WHY: the API error JSON is the only shape the screen should read. An HTML error page
 * from a proxy must still become an ApiError, or the caller would crash while reading the body.
 */
export function toApiError(status: number, body: unknown, retryAfter?: number): ApiError {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as ErrorBody).error;
    if (
      error &&
      typeof error.code === 'string' &&
      typeof error.message === 'string' &&
      typeof error.requestId === 'string'
    ) {
      return new ApiError(status, error.code, error.message, error.requestId, retryAfter, body);
    }
  }
  return new ApiError(
    status,
    'INTERNAL',
    'Something went wrong. Try again.',
    'unknown',
    retryAfter,
    body,
  );
}

/**
 * WHY: this function calls fetch once. A second POST would create a second fuel slip,
 * so a non-idempotent request is never retried here. A caller that wants to retry a GET does that itself.
 */
export async function apiRequest(
  path: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  const method = (init.method ?? 'GET').toUpperCase();
  // WHY: the API refuses a write that is not JSON. Logout and authenticator setup
  // have no body, and a missing Content-Type would come back as 415.
  if (
    (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetchImpl(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  if (!response.ok) {
    const text = await response.text();
    let body: unknown;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const error = toApiError(response.status, body, retryAfterSeconds(response));
    apiErrorListener?.(error, path);
    throw error;
  }

  return response;
}
