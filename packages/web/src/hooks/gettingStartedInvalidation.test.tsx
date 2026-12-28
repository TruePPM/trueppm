/**
 * The getting-started checklist stays mounted in the shell while an admin works, so
 * a mutation that changes one of its facts (a project, a task or dependency, an
 * invite or teammate, a commitment) has to refetch it, or the item stays unticked until
 * a window refocus. Other edits must not: the facts are existence checks and an edit
 * cannot move one.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { GETTING_STARTED_QUERY_KEY } from '@/lib/gettingStartedCache';

// Hoisted so the tests below reach the mock without `vi.mocked(apiClient.get)`, which
// passes a bare object method around and trips @typescript-eslint/unbound-method.
const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/api/client', () => {
  const ok = vi
    .fn()
    .mockResolvedValue({ data: { id: 'x', applied: [], status: 'success', is_active: true } });
  getMock.mockResolvedValue({ data: { id: 'x', applied: [], status: 'success', results: [] } });
  return { apiClient: { get: getMock, post: ok, patch: ok, put: ok, delete: ok } };
});

import {
  useCreateInvite,
  useResendAllInvites,
  useResendInvite,
  useRevokeInvite,
} from '@/features/settings/hooks/useWorkspaceInvites';
import { useAddMember } from '@/features/settings/hooks/useAddMember';
import { useRemoveMember } from '@/features/settings/hooks/useRemoveMember';
import {
  useAddGroupMember,
  useCreateGroup,
  useDeleteGroup,
  useGrantGroupProject,
  useRemoveGroupMember,
  useRevokeGroupProject,
  useUpdateGroup,
} from '@/features/settings/hooks/useWorkspaceGroupMutations';
import { useBatchPull } from '@/features/programs/backlog/hooks/useBatchPull';
import { usePullItem } from '@/features/programs/backlog/hooks/usePullItem';
import { useActivateBaseline, useCreateBaseline, useDeleteBaseline } from '@/hooks/useBaselines';
import { useBaselineDecision } from '@/hooks/useChangeset';
import {
  useAssignProjectToProgram,
  useDeleteProgram,
  useSplitProgram,
  useUpdateProgram,
} from '@/hooks/useProgramMutations';
import { useShiftSampleDates } from '@/hooks/useProgramSeedIo';
import { useProjectPhases } from '@/hooks/useProjectPhases';
import { useResolvePendingDependency } from '@/hooks/useCrossProjectReview';
import { useCsvImportStatus } from '@/hooks/useCsvImport';
import { useImportRequestOutcome } from '@/hooks/useImportRequests';
import { usePromoteSprintToMilestone } from '@/hooks/usePromoteMilestone';
import {
  useFlagForBacklog,
  usePromoteRetroActionItem,
  usePullCarryoverToSprint,
} from '@/hooks/useSprints';
import { useGroupTasks, useUngroupTasks } from '@/hooks/useTaskGrouping';
import {
  useRemoveWorkspaceMember,
  useUpdateWorkspaceMember,
} from '@/features/settings/hooks/useUpdateWorkspaceMember';
import { useBulkInvite } from '@/features/onboarding/useInviteTeam';
import {
  useCreateEpic,
  useQuickAddStory,
  useSetDor,
  useSplitStory,
} from '@/features/project/backlog/hooks/useProductBacklog';
import {
  useUndoBatchOperation,
  useUndoBulkEditOperation,
  useUndoImportFixOperation,
  useUndoPasteManyOperation,
} from '@/hooks/useBatchOperations';
import {
  useCreateDependency,
  useDeleteDependency,
  useUpdateDependency,
} from '@/hooks/useDependencyMutations';
import { useCreateProjectFromImport, useImportMsProject } from '@/hooks/useMsProjectImportExport';
import {
  useArchiveProject,
  useCommitProject,
  useCreateProject,
  useDeleteProject,
  useRestoreProject,
  useTransferProject,
  useUnarchiveProject,
  useUpdateProject,
} from '@/hooks/useProjectMutations';
import {
  useDeleteUntouchedSeededTasks,
  useTemplateApplication,
  useUndoTemplateApplication,
} from '@/hooks/useProjectTemplates';
import { useUndoStructuralOperation } from '@/hooks/useStructuralUndo';
import {
  useAddDependency,
  useBulkCreateTasks,
  useCreateTask,
  useDuplicateTask,
  usePlaceTasks,
  useRemoveDependency,
  useRestoreTask,
  useToggleComplete,
} from '@/hooks/useTaskMutations';

let client: QueryClient;
let spy: MockInstance<QueryClient['invalidateQueries']>;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function checklistInvalidations(): number {
  const calls = spy.mock.calls as unknown[][];
  return calls.filter(
    ([filters]) =>
      JSON.stringify((filters as { queryKey?: unknown } | undefined)?.queryKey) ===
      JSON.stringify(GETTING_STARTED_QUERY_KEY),
  ).length;
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  spy = vi.spyOn(client, 'invalidateQueries');
});

// Each row: [label, hook factory, variables handed to mutate()]. The variables are
// the smallest shape the hook's mutationFn reads; the mocked client answers anything.
const P = 'p1';
const refetching: [string, () => { mutate: (v: never) => void; isSuccess: boolean }, unknown][] = [
  ['create project', () => useCreateProject() as never, { name: 'A', start_date: '2026-01-05' }],
  ['archive project', () => useArchiveProject(P) as never, undefined],
  ['unarchive project', () => useUnarchiveProject(P) as never, undefined],
  ['transfer project', () => useTransferProject(P) as never, { new_owner_user_id: '2' }],
  ['delete project', () => useDeleteProject(P) as never, {}],
  ['restore project', () => useRestoreProject() as never, P],
  [
    'create from MS Project import',
    () => useCreateProjectFromImport() as never,
    { file: new File([''], 'a.xml') },
  ],
  ['create task', () => useCreateTask(P) as never, { name: 'T', duration: 1 }],
  ['restore task', () => useRestoreTask(P) as never, 't1'],
  ['bulk-create tasks', () => useBulkCreateTasks(P) as never, []],
  [
    'place tasks by dependencies',
    () => usePlaceTasks(P) as never,
    { taskIds: [], floorDate: '2026-01-05', unlinked: 'leave', idempotencyKey: 'k' },
  ],
  [
    'duplicate task',
    () => useDuplicateTask() as never,
    { projectId: P, source: { name: 'T', duration: 1 }, siblingNames: [] },
  ],
  [
    'add dependency (schedule)',
    () => useAddDependency(P) as never,
    { predecessor: 'a', successor: 'b', dep_type: 'FS' },
  ],
  [
    'remove dependency (schedule)',
    () => useRemoveDependency(P) as never,
    { id: 'd1', predecessor: 'a', successor: 'b' },
  ],
  [
    'create dependency',
    () => useCreateDependency(P) as never,
    { predecessor: 'a', successor: 'b', dep_type: 'FS' },
  ],
  ['delete dependency', () => useDeleteDependency(P) as never, 'd1'],
  ['quick-add backlog story', () => useQuickAddStory(P) as never, { name: 'S' }],
  ['split backlog story', () => useSplitStory(P) as never, { taskId: 't1' }],
  ['create epic', () => useCreateEpic(P) as never, { name: 'E' }],
  ['undo a paste', () => useUndoPasteManyOperation(P) as never, 'op1'],
  ['undo a bulk edit', () => useUndoBulkEditOperation(P) as never, 'op1'],
  [
    'undo from the batch list',
    () => useUndoBatchOperation(P) as never,
    { kind: 'paste', id: 'op1' },
  ],
  ['undo a CSV import', () => useUndoImportFixOperation(P) as never, 'op1'],
  ['undo a structural change', () => useUndoStructuralOperation(P) as never, 'op1'],
  ['undo a template application', () => useUndoTemplateApplication() as never, 'a1'],
  ['delete untouched seeded tasks', () => useDeleteUntouchedSeededTasks() as never, P],
  ['send an invite', () => useCreateInvite() as never, { email: 'a@b.co', role: 1 }],
  ['revoke an invite', () => useRevokeInvite() as never, 'i1'],
  ['send invites in bulk', () => useBulkInvite() as never, { rows: [] }],
  ['remove a workspace member', () => useRemoveWorkspaceMember() as never, '7'],
  [
    'deactivate a workspace member',
    () => useUpdateWorkspaceMember() as never,
    { userId: '7', status: 'deactivated' },
  ],
  ['resend an invite', () => useResendInvite() as never, 'i1'],
  ['resend every invite', () => useResendAllInvites() as never, undefined],
  ['add a project member', () => useAddMember(P) as never, { user: '7', role: 1 }],
  ['remove a project member', () => useRemoveMember(P) as never, 'm1'],
  ['add a group member', () => useAddGroupMember() as never, { groupId: 'g1', userId: '7' }],
  ['remove a group member', () => useRemoveGroupMember() as never, { groupId: 'g1', userId: '7' }],
  [
    'grant a group a project',
    () => useGrantGroupProject() as never,
    { groupId: 'g1', projectId: P, role: 100 },
  ],
  [
    'revoke a group project',
    () => useRevokeGroupProject() as never,
    { groupId: 'g1', projectId: P },
  ],
  ['delete a group', () => useDeleteGroup() as never, 'g1'],
  [
    'promote a sprint to a new milestone',
    () => usePromoteSprintToMilestone(P) as never,
    { sprintId: 's1' },
  ],
  ['ungroup a phase', () => useUngroupTasks(P) as never, 't1'],
  ['flag a story for the backlog', () => useFlagForBacklog('s1') as never, { outcomeId: 'o1' }],
  ['add a phase', () => useProjectPhases(P).create as never, { name: 'Phase 1' }],
  ['remove a phase', () => useProjectPhases(P).remove as never, 'ph1'],
  [
    'reject a cross-project dependency',
    () => useResolvePendingDependency(P) as never,
    { id: 'd1', action: 'reject' },
  ],
  ['promote a retro action item to a task', () => usePromoteRetroActionItem('s1') as never, 'a1'],
  [
    'pull a carryover action item into a sprint',
    () => usePullCarryoverToSprint('s1') as never,
    { itemId: 'a1', targetSprintId: 's2' },
  ],
  [
    'pull program backlog items in a batch',
    () => useBatchPull('pg1', () => undefined) as never,
    { items: [], project: { id: P, name: 'A' } },
  ],
];

// Writes that can give a project a commitment, take it away or move it. The checklist
// item, the shell badge and My Work's summary all read it, so all three must refetch.
const commitment: typeof refetching = [
  ['commit a plan', () => useCommitProject(P) as never, undefined],
  ['capture and activate a first baseline', () => useCreateBaseline(P) as never, undefined],
  ['activate a baseline', () => useActivateBaseline(P) as never, 'b1'],
  ['delete a baseline', () => useDeleteBaseline(P) as never, 'b1'],
  ['take a new baseline', () => useBaselineDecision(P) as never, { kind: 'taken' }],
  ['set a commitment', () => useUpdateProject(P) as never, { commitment_date: '2026-06-12' }],
  ['move a project from its settings', () => useUpdateProject(P) as never, { program: 'pg1' }],
  [
    'move a project between programs',
    () => useAssignProjectToProgram() as never,
    { projectId: P, programId: 'pg1' },
  ],
  [
    'change a program target date',
    () => useUpdateProgram() as never,
    { programId: 'pg1', patch: { target_date: '2026-06-12' } },
  ],
  ['delete a program', () => useDeleteProgram() as never, 'pg1'],
  ['split a program', () => useSplitProgram() as never, { programId: 'pg1', splits: [] }],
  ['shift sample dates', () => useShiftSampleDates() as never, 'pg1'],
];

describe('commitment freshness', () => {
  const invalidated = () =>
    (spy.mock.calls as unknown[][]).map(
      ([f]) => ((f as { queryKey?: unknown[] } | undefined)?.queryKey ?? [])[0],
    );

  it.each(commitment)('%s refetches every reader of it', async (_label, hook, vars) => {
    const { result } = renderHook(() => hook(), { wrapper });
    act(() => {
      result.current.mutate(vars as never);
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(invalidated()).toEqual(
      expect.arrayContaining([
        'shellStats',
        'projectsHealthSummary',
        'program-rollup',
        'monte-carlo-latest',
        ...GETTING_STARTED_QUERY_KEY,
      ]),
    );
  });

  it('a comparison capture beside an active baseline moves nothing', async () => {
    getMock.mockResolvedValueOnce({ data: { results: [{ id: 'b0', is_active: true }] } });
    const { apiClient } = await import('@/api/client');
    vi.spyOn(apiClient, 'post').mockResolvedValueOnce({ data: { id: 'b1', is_active: false } });
    const { result } = renderHook(() => useCreateBaseline(P), { wrapper });
    act(() => {
      result.current.mutate();
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(invalidated()).toEqual(['baselines']);
  });
});

describe('getting-started checklist freshness', () => {
  it.each(refetching)('%s refetches the checklist facts', async (_label, hook, vars) => {
    const { result } = renderHook(() => hook(), { wrapper });
    act(() => {
      result.current.mutate(vars as never);
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(checklistInvalidations()).toBeGreaterThan(0);
  });

  const edits: [string, () => { mutate: (v: never) => void; isSuccess: boolean }, unknown][] = [
    ['rename or edit a project', () => useUpdateProject(P) as never, { name: 'B' }],
    [
      'rename or edit a program',
      () => useUpdateProgram() as never,
      { programId: 'pg1', patch: { name: 'B' } },
    ],
    ['edit a dependency', () => useUpdateDependency(P) as never, { id: 'd1', lag: 2 }],
    [
      'toggle task complete',
      () => useToggleComplete() as never,
      { id: 't1', projectId: P, percent_complete: 100 },
    ],
    ['create a group', () => useCreateGroup() as never, { name: 'G' }],
    ['edit a group', () => useUpdateGroup() as never, { id: 'g1', name: 'H' }],
    [
      'group tasks under a new phase',
      () => useGroupTasks(P) as never,
      { taskIds: ['t1'], name: 'Phase' },
    ],
    ['set definition of ready', () => useSetDor(P) as never, { taskId: 't1', dor: 'ready' }],
    ['change a member role', () => useUpdateWorkspaceMember() as never, { userId: '7', role: 2 }],
    [
      'accept a cross-project dependency',
      () => useResolvePendingDependency(P) as never,
      { id: 'd1', action: 'accept' },
    ],
  ];

  it.each(edits)('%s does not (an edit cannot move a fact)', async (_label, hook, vars) => {
    const { result } = renderHook(() => hook(), { wrapper });
    act(() => {
      result.current.mutate(vars as never);
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(checklistInvalidations()).toBe(0);
  });

  it('refetches once a template application job reports success', async () => {
    renderHook(() => useTemplateApplication('a1'), { wrapper });
    await waitFor(() => expect(checklistInvalidations()).toBeGreaterThan(0));
  });

  it('refetches when a program backlog item is pulled into a project', async () => {
    const { result } = renderHook(
      () => usePullItem('pg1', { pullFn: () => Promise.resolve({ taskId: 't1' }) }),
      {
        wrapper,
      },
    );
    act(() => {
      result.current.pull({
        item: { id: 'b1', status: 'OPEN' } as never,
        project: { id: P, name: 'A' } as never,
      });
    });
    await waitFor(() => expect(checklistInvalidations()).toBeGreaterThan(0));
  });

  // An async import answers 202 before the worker writes a row, so the facts can
  // only have moved once the run is reported finished. The 202 itself must not count.
  describe('async imports', () => {
    it('does not refetch on the 202 of an import into a project', async () => {
      const { result } = renderHook(() => useImportMsProject(P), { wrapper });
      act(() => {
        result.current.mutate(new File([''], 'a.xml'));
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(checklistInvalidations()).toBe(0);
    });

    it('refetches when the import-request poll reports done, not while it is running', async () => {
      getMock.mockResolvedValueOnce({ data: { results: [{ id: 'r1', status: 'dispatched' }] } });
      renderHook(() => useImportRequestOutcome(P, 'r1'), { wrapper });
      await waitFor(() => expect(getMock).toHaveBeenCalled());
      expect(checklistInvalidations()).toBe(0);

      getMock.mockResolvedValue({ data: { results: [{ id: 'r2', status: 'done' }] } });
      renderHook(() => useImportRequestOutcome(P, 'r2'), { wrapper });
      await waitFor(() => expect(checklistInvalidations()).toBeGreaterThan(0));
    });

    it('refetches when the CSV import status reports done', async () => {
      getMock.mockResolvedValue({ data: { status: 'done', summary: null } });
      renderHook(() => useCsvImportStatus(P, 'c1'), { wrapper });
      await waitFor(() => expect(checklistInvalidations()).toBeGreaterThan(0));
    });

    it('does not refetch for a CSV import that is still running', async () => {
      getMock.mockResolvedValue({ data: { status: 'dispatched', summary: null } });
      renderHook(() => useCsvImportStatus(P, 'c2'), { wrapper });
      await waitFor(() => expect(getMock).toHaveBeenCalled());
      expect(checklistInvalidations()).toBe(0);
    });
  });
});
