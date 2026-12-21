/**
 * One `Idempotency-Key` per logical mutation, reused across TanStack Query retries
 * (ADR-0170; the server replays a repeat of the same key instead of re-applying it).
 *
 * TanStack Query calls `mutationFn` once per attempt, so a key minted inside it would
 * differ on every retry. The second argument it passes is created once per `mutate()`
 * call and handed to every attempt of that call, so the key is held against it: a
 * retry finds the same key, and a new user action gets a new one.
 *
 * Use it on a mutation that configures `retry`. Its function must send exactly one
 * request (the server answers `422` to one key on two different requests), with a
 * body that is identical on every attempt. A structural write listed in
 * `changesetHints.ts` does not meet that: the interceptor adds `amend_group` to the
 * first attempt only. Retry predicates must not resend that `422`.
 *
 * The axios 401 refresh-and-replay needs nothing here: it re-sends the same request
 * config, headers included. A caller that mints its own key does not use this.
 */
import type { MutationFunctionContext } from '@tanstack/react-query';
import { mintIdempotencyKey } from '@/lib/mintIdempotencyKey';

/** The axios request config to pass to the one write the mutation sends. */
export interface IdempotentRequestConfig {
  headers: { 'Idempotency-Key': string };
}

const keys = new WeakMap<MutationFunctionContext, string>();

/** Wrap a `mutationFn` so it receives a request config carrying the mutation's key. */
export function withIdempotencyKey<TData, TVariables>(
  mutationFn: (variables: TVariables, config: IdempotentRequestConfig) => Promise<TData>,
): (variables: TVariables, context: MutationFunctionContext) => Promise<TData> {
  return (variables, context) => {
    let key = keys.get(context);
    if (key === undefined) {
      key = mintIdempotencyKey();
      keys.set(context, key);
    }
    return mutationFn(variables, { headers: { 'Idempotency-Key': key } });
  };
}
