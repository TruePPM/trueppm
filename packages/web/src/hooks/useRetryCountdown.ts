import { useEffect, useState } from 'react';
import axios from 'axios';
import { isThrottledResponse } from '@/features/programs/hooks/useProgramSchedule';

/** Default wait when a 429 or busy 503 carries no usable `Retry-After`. */
const DEFAULT_RETRY_AFTER_S = 30;

function retryAfterSeconds(error: unknown): number | null {
  if (!axios.isAxiosError(error) || !error.response) return null;
  if (!isThrottledResponse(error.response.status, error.response.data)) return null;
  const raw: unknown = (error.response.headers as Record<string, unknown> | undefined)?.[
    'retry-after'
  ];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : DEFAULT_RETRY_AFTER_S;
}

export interface RetryCountdown {
  /** The error is a 429 or a busy 503, so waiting is the remedy. */
  throttled: boolean;
  /** Seconds left before a retry can succeed; 0 when there is nothing to wait for. */
  countdown: number;
  /** The wait ran out. Announce this, never the ticking count (rule 220). */
  ready: boolean;
}

/**
 * Count down a refused engine read's `Retry-After`.
 *
 * Shared by the surfaces over compute-heavy, throttled reads. It never retries: an
 * automatic retry spends the same small rate limit the user is waiting on, so the
 * caller offers a button that works once `countdown` reaches 0.
 *
 * @param error - The read's current error, or null.
 */
export function useRetryCountdown(error: unknown): RetryCountdown {
  const seconds = retryAfterSeconds(error);
  const [countdown, setCountdown] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (seconds === null) return;
    setCountdown(seconds);
    setReady(false);
    const timer = window.setInterval(() => {
      setCountdown((c) => {
        if (c <= 1) {
          window.clearInterval(timer);
          setReady(true);
          return 0;
        }
        return c - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [seconds, error]);
  return {
    throttled: seconds !== null,
    countdown: seconds === null ? 0 : countdown,
    // The wait belonged to the refusal: a later error must not inherit "ready".
    ready: seconds !== null && ready,
  };
}
