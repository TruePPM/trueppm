/**
 * A program's health badge is its worst project's, so a write that changes which projects
 * are live (or adds a program) has to refetch the badges and the overview's rollup. The
 * badge queries are `staleTime: 60_000` with no refetch on focus, so a missed key leaves
 * the old word on screen. Undo-restore, template cleanup and the socket are asserted
 * beside their own tests.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('@/api/client', () => {
  const ok = vi.fn().mockResolvedValue({ data: { id: 'x', status: 'success' } });
  return { apiClient: { get: ok, post: ok, patch: ok, delete: ok } };
});

import { useCreateProjectFromImport } from '@/hooks/useMsProjectImportExport';
import { useCreateProgram } from '@/hooks/useProgramMutations';
import {
  useImportProgramSeed,
  useLoadSampleProgram,
  useProgramImportStatus,
  useRemoveSampleProgram,
} from '@/hooks/useProgramSeedIo';
import {
  useArchiveProject,
  useCreateProject,
  useDeleteProject,
  useRestoreProject,
  useUnarchiveProject,
} from '@/hooks/useProjectMutations';

const KEYS = [['projectsHealthSummary'], ['program-rollup']];

let client: QueryClient;
let spy: MockInstance<QueryClient['invalidateQueries']>;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function invalidatedKeys(): string[] {
  const calls = spy.mock.calls as unknown[][];
  return calls.map(([f]) => JSON.stringify((f as { queryKey?: unknown }).queryKey));
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  spy = vi.spyOn(client, 'invalidateQueries');
});

const file = new File([''], 'a.xml');
const rows: [string, () => { mutate: (v: never) => void; isSuccess: boolean }, unknown][] = [
  ['create project', () => useCreateProject() as never, { name: 'A' }],
  ['archive project', () => useArchiveProject('p1') as never, undefined],
  ['unarchive project', () => useUnarchiveProject('p1') as never, undefined],
  ['delete project', () => useDeleteProject('p1') as never, {}],
  ['restore project', () => useRestoreProject() as never, 'p1'],
  ['create program', () => useCreateProgram() as never, { name: 'P' }],
  ['import a program seed', () => useImportProgramSeed() as never, { file }],
  ['load the sample program', () => useLoadSampleProgram() as never, undefined],
  ['remove the sample program', () => useRemoveSampleProgram() as never, 'g1'],
  ['create from MS Project import', () => useCreateProjectFromImport() as never, { file }],
];

describe('program health follows the set of projects', () => {
  it.each(rows)('%s refetches the badges and the rollup', async (_label, hook, vars) => {
    const { result } = renderHook(hook, { wrapper });
    act(() => result.current.mutate(vars as never));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    for (const key of KEYS) expect(invalidatedKeys()).toContain(JSON.stringify(key));
  });

  it('a finished seed import refetches them once its projects exist', async () => {
    renderHook(() => useProgramImportStatus('g1', 'j1'), { wrapper });
    await waitFor(() => {
      for (const key of KEYS) expect(invalidatedKeys()).toContain(JSON.stringify(key));
    });
  });
});
