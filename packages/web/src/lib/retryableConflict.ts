import axios from 'axios';

/**
 * True when `error` is the API's retryable `409` with body `code: "conflict"`.
 *
 * The server answers that when PostgreSQL aborts the request as a deadlock victim:
 * the request was rolled back and is safe to repeat. It is not a refusal, so a
 * caller that reads a bare 409 as a specific outcome ("already stopped", "someone
 * changed this first", "the undo is blocked") must check this first and treat the
 * failure as transient. Other 409 codes (`sync_conflict`, `protected_reference`, …)
 * keep their own meanings.
 */
export function isRetryableConflict(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 409) return false;
  const data: unknown = error.response.data;
  return (
    typeof data === 'object' && data !== null && (data as { code?: unknown }).code === 'conflict'
  );
}

/** Retries a mutation's send on a retryable `conflict` 409 only. */
export const RETRYABLE_CONFLICT_ATTEMPTS = 2;

/**
 * A TanStack mutation `retry` predicate: resend after a deadlock abort, up to
 * {@link RETRYABLE_CONFLICT_ATTEMPTS} times, and never retry anything else.
 */
export function retryOnRetryableConflict(failureCount: number, error: unknown): boolean {
  return failureCount < RETRYABLE_CONFLICT_ATTEMPTS && isRetryableConflict(error);
}
