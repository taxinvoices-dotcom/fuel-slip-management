import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RequestHandler } from 'express';
import { errorBody } from '../lib/errors.ts';

/** A one-second average above this delay refuses the next upload. */
export const EVENT_LOOP_OVERLOAD_MS = 200;

/** Phones wait this many seconds before sending the same slip again. */
export const UPLOAD_RETRY_AFTER_SECONDS = 3;

const SAMPLE_INTERVAL_MS = 1000;

/**
 * WHY: the limit is a strict greater-than. A loop that sits at exactly 200 ms is still
 * serving uploads. Crossing it means the next photo will miss its deadline on a phone.
 */
export function uploadIsOverloaded(meanMs: number): boolean {
  return meanMs > EVENT_LOOP_OVERLOAD_MS;
}

/**
 * WHY: the histogram's lifetime mean hides a stall that just ended. Sampling for one
 * second and then resetting makes the figure the delay of that second. Each loop turn
 * has to be a sample. The timer-only sampler stays near its resolution and records a
 * one-second stall as about 30 ms, so an upload would still be accepted while the loop
 * was stuck. The first sample stays at zero so a process that just started does not
 * refuse uploads before it has measured anything. The timer is unref'd so shutdown is
 * not held open by the sampler.
 */
export function startEventLoopDelayMonitor(intervalMs = SAMPLE_INTERVAL_MS): {
  meanMs: () => number;
  stop: () => void;
} {
  const histogram = monitorEventLoopDelay({ resolution: 20, samplePerIteration: true });
  histogram.enable();
  let latestMs = 0;
  const timer = setInterval(() => {
    const meanMs = histogram.mean / 1_000_000;
    latestMs = Number.isFinite(meanMs) ? meanMs : 0;
    histogram.reset();
  }, intervalMs);
  timer.unref();
  return {
    meanMs: () => latestMs,
    stop: () => {
      clearInterval(timer);
      histogram.disable();
    },
  };
}

/**
 * WHY: a saturated loop cannot hash a photo in time, and the phone retries the same slip.
 * Only POST /api/slips is refused, so finance reads keep working. Retry-After 3 tells the
 * phone to wait one short beat instead of hammering the loop. Other routes pass through.
 */
export function uploadOverloadGuard(meanMs: () => number): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'POST' || req.path !== '/api/slips') {
      next();
      return;
    }
    if (!uploadIsOverloaded(meanMs())) {
      next();
      return;
    }
    const requestId = res.locals.requestId;
    res.setHeader('Retry-After', String(UPLOAD_RETRY_AFTER_SECONDS));
    res
      .status(503)
      .json(
        errorBody(
          'OVERLOADED',
          'The server is busy. Send the slip again in a few seconds.',
          typeof requestId === 'string' ? requestId : 'unknown',
        ),
      );
  };
}
