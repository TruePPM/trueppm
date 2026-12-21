import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { describe, it, expect } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { AxiosError, AxiosHeaders } from 'axios';
import { retryOnRetryableConflict } from '@/lib/retryableConflict';
import { withIdempotencyKey } from './idempotentMutation';

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient() }, children);
}

function httpError(status: number, code: string) {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { code },
  });
}

/** Run a mutation whose attempts fail with `errors` in order, then succeed. */
function setup(errors: AxiosError[]) {
  const keys: string[] = [];
  const hook = renderHook(
    () =>
      useMutation({
        mutationFn: withIdempotencyKey((_id: string, config) => {
          keys.push(config.headers['Idempotency-Key']);
          const error = errors.shift();
          return error ? Promise.reject(error) : Promise.resolve('ok');
        }),
        retry: retryOnRetryableConflict,
        retryDelay: 0,
      }),
    { wrapper },
  );
  return { keys, result: hook.result };
}

describe('withIdempotencyKey', () => {
  it('reuses one key across the retries of a mutation', async () => {
    const { keys, result } = setup([httpError(409, 'conflict'), httpError(409, 'conflict')]);
    result.current.mutate('a');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('mints a new key for a new mutate(), even with the same variables', async () => {
    const { keys, result } = setup([]);
    await result.current.mutateAsync('a');
    await result.current.mutateAsync('a');
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('gives two concurrent mutations their own keys', async () => {
    const { keys, result } = setup([]);
    await Promise.all([result.current.mutateAsync('a'), result.current.mutateAsync('b')]);
    expect(new Set(keys).size).toBe(2);
  });

  it('surfaces a 422 key conflict without resending', async () => {
    const { keys, result } = setup([httpError(422, 'idempotency_key_conflict')]);
    result.current.mutate('a');
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(keys).toHaveLength(1);
  });
});
