import { useCallback, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { MethodologyProvenanceResponse } from '@/api/types';
import type { Methodology } from '@/types';

/** A read still unanswered after this long is shown as failed, never as a skeleton. */
export const PROVENANCE_TIMEOUT_MS = 8_000;

/** What is known about the last change to one object's methodology. */
export type MethodologyProvenance =
  | { status: 'loading' }
  | { status: 'failed'; retry: () => void }
  /** The server does not know. Nothing may be claimed, so nothing is rendered. */
  | { status: 'unknown' }
  | { status: 'never'; createdAt: string | null }
  /** `setBy` is null when the name is withheld or no person made the change. */
  | { status: 'changed'; setAt: string; setBy: string | null };

function interpret(data: MethodologyProvenanceResponse): MethodologyProvenance {
  // Absent and null are different answers: absent is "not known", null is "never changed".
  if (data.set_at === undefined) return { status: 'unknown' };
  if (data.set_at === null) return { status: 'never', createdAt: data.created_at ?? null };
  return { status: 'changed', setAt: data.set_at, setBy: data.set_by ?? null };
}

/**
 * Who last changed the methodology of one project, one program or the workspace (ADR-1721).
 *
 * `value` is the saved methodology the page is showing. It is part of the query key and
 * nothing is kept once unused, so a value is never paired with the name behind an earlier
 * one: when a save lands, the key changes and the answer is read again.
 *
 * Read once, with no automatic retry. A failure offers one manual retry.
 *
 * @param scopePath API path of the object, e.g. `/projects/<id>` or `/workspace`.
 * @param value The saved methodology, or undefined until the page's own read answers.
 */
export function useMethodologyProvenance(
  scopePath: string | undefined,
  value: Methodology | undefined,
): MethodologyProvenance {
  const enabled = scopePath !== undefined && value !== undefined;
  const { data, isPending, isFetching, refetch } = useQuery({
    queryKey: ['methodology-provenance', scopePath, value],
    queryFn: async () => {
      const res = await apiClient.get<MethodologyProvenanceResponse>(
        `${scopePath}/methodology-provenance/`,
        { timeout: PROVENANCE_TIMEOUT_MS },
      );
      return res.data;
    },
    enabled,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const [attempt, setAttempt] = useState(0);
  const attemptKey = `${scopePath}|${value}|${attempt}`;
  const [expired, setExpired] = useState<string | null>(null);
  const waiting = data === undefined && (isPending || isFetching) && expired !== attemptKey;

  // The request has its own timeout. This one also covers a request that never starts:
  // offline, the query is paused and would otherwise load forever.
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => setExpired(attemptKey), PROVENANCE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting, attemptKey]);

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
    void refetch();
  }, [refetch]);

  if (data !== undefined) return interpret(data);
  return waiting ? { status: 'loading' } : { status: 'failed', retry };
}
