import { existsSync, statSync } from 'node:fs';
import { extname, relative, resolve, sep } from 'node:path';
import type { Express, RequestHandler, Response } from 'express';
import express from 'express';

/** Hashed files under /assets keep this for a year. The name changes when the bytes change. */
export const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** index.html and the service worker must be revalidated so a new build is picked up. */
export const SHELL_CACHE_CONTROL = 'no-cache';

export type PrecompressedEncoding = 'br' | 'gzip';

/**
 * WHY: a browser that accepts both encodings should get Brotli. It is smaller, and the
 * bytes were produced at build time. A q of 0 means the browser refused that encoding.
 * Ignoring q would send Brotli to a client that cannot decode it.
 */
export function preferredEncoding(header: string | undefined): PrecompressedEncoding | null {
  if (header === undefined || header.length === 0) {
    return null;
  }
  let brotli = 0;
  let gzip = 0;
  for (const part of header.split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    let quality = 1;
    for (const param of params) {
      const [key, value] = param.trim().split('=');
      if (key === 'q') {
        const parsed = Number(value);
        quality = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === 'br') {
      brotli = quality;
    } else if (token === 'gzip') {
      gzip = quality;
    }
  }
  if (brotli > 0 && brotli >= gzip) {
    return 'br';
  }
  if (gzip > 0) {
    return 'gzip';
  }
  return null;
}

/**
 * WHY: hashed assets can be cached for a year because a new build has a new name.
 * index.html and sw.js keep the old name, so a cached copy would pin a driver to the
 * previous shell. Other files, such as icons, keep the default validator.
 */
export function cacheControlFor(filePath: string): string | undefined {
  const normalized = filePath.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (base === 'index.html' || base === 'sw.js') {
    return SHELL_CACHE_CONTROL;
  }
  if (normalized.includes('/assets/')) {
    return ASSET_CACHE_CONTROL;
  }
  return undefined;
}

/**
 * WHY: the request path is user input. Resolving it and then requiring the result to stay
 * under the web root stops a path such as /../.env from leaving the built app. A file
 * outside that directory is treated as missing.
 */
export function fileInsideRoot(root: string, requestPath: string): string | undefined {
  let decoded = requestPath;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0')) {
    return undefined;
  }
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, decoded.replace(/^[/\\]+/, ''));
  const fromRoot = relative(rootResolved, target);
  if (
    fromRoot.startsWith('..') ||
    fromRoot.includes(`..${sep}`) ||
    resolve(fromRoot) === fromRoot
  ) {
    return undefined;
  }
  return target;
}

/**
 * WHY: a browser that navigates away aborts the download. Express reports that as an error.
 * Turning it into a 500 makes the next page load fail its script or stylesheet preload.
 */
export function nextSendError(
  error: Error & { code?: string },
  next: (error?: unknown) => void,
): void {
  if (error.code === 'ECONNABORTED' || error.code === 'ECONNRESET') {
    return;
  }
  next(error);
}

function applyCache(res: Response, filePath: string): void {
  const cache = cacheControlFor(filePath);
  if (cache !== undefined) {
    res.setHeader('Cache-Control', cache);
  }
  res.setHeader('Vary', 'Accept-Encoding');
}

function isFile(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  return statSync(filePath).isFile();
}

/**
 * WHY: the compressed bytes already exist beside the asset. Reading them and setting
 * Content-Encoding avoids compressing again on the request. Brotli is preferred when
 * both files exist and the browser accepts both. A request for the .br or .gz name
 * itself is not served, because those bytes are not a script the page can run.
 */
function precompressed(root: string): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    if (req.path.startsWith('/api') || req.path.endsWith('.br') || req.path.endsWith('.gz')) {
      next();
      return;
    }
    const encoding = preferredEncoding(req.get('accept-encoding'));
    if (encoding === null || req.path === '/' || req.path.endsWith('/')) {
      next();
      return;
    }
    const original = fileInsideRoot(root, req.path);
    if (original === undefined || !isFile(original)) {
      next();
      return;
    }
    const suffix = encoding === 'br' ? '.br' : '.gz';
    const compressed = `${original}${suffix}`;
    if (!isFile(compressed)) {
      next();
      return;
    }
    res.setHeader('Content-Encoding', encoding);
    applyCache(res, original);
    // WHY: Express treats a value that contains a slash as the Content-Type itself. The
    // full file path would then be sent as the type, and the browser would refuse the script.
    res.type(extname(original));
    res.sendFile(compressed, (error) => {
      if (error) {
        nextSendError(error, next);
      }
    });
  };
}

function staticFiles(root: string): RequestHandler {
  const serve = express.static(root, {
    index: 'index.html',
    fallthrough: true,
    redirect: false,
    setHeaders(res, filePath) {
      applyCache(res, filePath);
    },
  });
  return (req, res, next) => {
    if (req.path.endsWith('.br') || req.path.endsWith('.gz')) {
      next();
      return;
    }
    serve(req, res, next);
  };
}

/**
 * WHY: a client-side route such as /login is not a file. Returning index.html lets the
 * router draw the page on a refresh. /api stays on the JSON 404 so a missing call is not
 * turned into HTML. A compressed-asset name is also left for that 404.
 */
function spaFallback(root: string): RequestHandler {
  const indexPath = resolve(root, 'index.html');
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    if (req.path.startsWith('/api') || req.path.endsWith('.br') || req.path.endsWith('.gz')) {
      next();
      return;
    }
    if (!isFile(indexPath)) {
      next();
      return;
    }
    applyCache(res, indexPath);
    res.sendFile(indexPath, (error) => {
      if (error) {
        nextSendError(error, next);
      }
    });
  };
}

/**
 * WHY: the built web app is served by this process in production so the browser has one
 * origin and the session cookie stays simple. The precompressed file is tried first.
 * express.static then serves the plain file, and anything that is not a file falls back
 * to index.html.
 */
export function mountWeb(app: Express, root: string): void {
  app.use(precompressed(root));
  app.use(staticFiles(root));
  app.use(spaFallback(root));
}
