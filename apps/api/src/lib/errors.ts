/**
 * WHY: a known failure (bad input, unreadiness) has a stable code the client can handle.
 * An unknown failure must not travel to the client with its message, because a database
 * error message contains the SQL text.
 */
export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: unknown;

  constructor(code: string, httpStatus: number, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export type ErrorBody = {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
};

export function errorBody(code: string, message: string, requestId: string): ErrorBody {
  return { error: { code, message, requestId } };
}
