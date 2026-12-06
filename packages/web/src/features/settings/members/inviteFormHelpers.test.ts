import { describe, expect, it } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { deriveMemberMutationErrors } from './inviteFormHelpers';

function http409(data: unknown): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status: 409,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });
}

describe('deriveMemberMutationErrors', () => {
  it('reads a plain 409 as "already a member"', () => {
    expect(deriveMemberMutationErrors(http409({ detail: 'exists' })).conflictError).toBe(true);
  });

  it('does not read a deadlock 409 (`code: conflict`) as "already a member"', () => {
    expect(
      deriveMemberMutationErrors(http409({ code: 'conflict', detail: 'retry' })).conflictError,
    ).toBe(false);
  });
});
