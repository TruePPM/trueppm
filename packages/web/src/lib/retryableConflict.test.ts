import { describe, expect, it } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { isRetryableConflict } from './retryableConflict';

function httpError(status: number, data: unknown): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });
}

describe('isRetryableConflict', () => {
  it('is true for a 409 whose body code is `conflict` (a deadlock abort)', () => {
    expect(isRetryableConflict(httpError(409, { code: 'conflict', detail: 'retry' }))).toBe(true);
  });

  it('is false for a 409 with another code or no code', () => {
    expect(isRetryableConflict(httpError(409, { code: 'sync_conflict' }))).toBe(false);
    expect(isRetryableConflict(httpError(409, { detail: 'Timer already stopped.' }))).toBe(false);
    expect(isRetryableConflict(httpError(409, 'conflict'))).toBe(false);
    expect(isRetryableConflict(httpError(409, null))).toBe(false);
  });

  it('is false for another status carrying `code: conflict`, and for non-axios errors', () => {
    expect(isRetryableConflict(httpError(400, { code: 'conflict' }))).toBe(false);
    expect(isRetryableConflict(new Error('conflict'))).toBe(false);
    expect(isRetryableConflict(undefined)).toBe(false);
  });
});
