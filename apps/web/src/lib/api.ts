export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;

  constructor(status: number, code: string, message: string, requestId: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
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
export function toApiError(status: number, body: unknown): ApiError {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as ErrorBody).error;
    if (
      error &&
      typeof error.code === 'string' &&
      typeof error.message === 'string' &&
      typeof error.requestId === 'string'
    ) {
      return new ApiError(status, error.code, error.message, error.requestId);
    }
  }
  return new ApiError(status, 'INTERNAL', 'Something went wrong', 'unknown');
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
    throw toApiError(response.status, body);
  }

  return response;
}
