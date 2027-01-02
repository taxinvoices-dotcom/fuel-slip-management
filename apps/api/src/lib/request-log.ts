/**
 * WHY: the request log includes the URL. A user search can be an email address, and a full
 * address must not be written to the log. The path stays so the line is still useful.
 */
export function redactRequestUrl(url: string): string {
  return url.replace(/([?&]q=)[^&]*/gi, '$1[redacted]');
}

export type RequestLogFields = {
  id?: string;
  method?: string;
  url?: string;
};

export type ResponseLogFields = {
  statusCode?: number;
};

/**
 * WHY: the default request serializer copies every header, including the session cookie.
 * A slip upload then writes that cookie and a long header block on each request, and the
 * log work lands on the same cores that are decoding the photo. The method, path, and id
 * are enough to find the request. The cookie and the other headers stay out.
 */
export function serializeRequestLog(incoming: {
  id?: unknown;
  method?: unknown;
  url?: unknown;
}): RequestLogFields {
  const fields: RequestLogFields = {};
  if (typeof incoming.id === 'string') {
    fields.id = incoming.id;
  }
  if (typeof incoming.method === 'string') {
    fields.method = incoming.method;
  }
  if (typeof incoming.url === 'string') {
    fields.url = redactRequestUrl(incoming.url);
  }
  return fields;
}

/**
 * WHY: the default response serializer copies Set-Cookie, and that header is the session
 * id. The status is the part an upload log needs. The cookie stays out of the log.
 */
export function serializeResponseLog(outgoing: { statusCode?: unknown }): ResponseLogFields {
  if (typeof outgoing.statusCode === 'number') {
    return { statusCode: outgoing.statusCode };
  }
  return {};
}

/**
 * WHY: pino-http builds a child logger and serializes the request even when the logger
 * will drop an info line. A load run sets the level to warn so those access lines are
 * not written. Skipping the middleware then leaves the CPU for the finance read. Warnings
 * and errors still go to the logger from the handler that saw them.
 */
export function accessLogsEnabled(logger: { isLevelEnabled: (level: string) => boolean }): boolean {
  return logger.isLevelEnabled('info');
}
