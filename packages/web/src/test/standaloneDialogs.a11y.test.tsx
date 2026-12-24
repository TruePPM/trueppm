/**
 * Component-level axe (#2211) for the dialogs and popovers that have no test
 * file of their own. Each is rendered open and audited.
 */
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SeedReplaceConfirmDialog } from '@/components/import/SeedReplaceConfirmDialog';
import { CollapsedColumnsBanner } from '@/features/board/boardView/CollapsedColumnsBanner';
import { DayOverflowButton } from '@/features/calendar/DayOverflowButton';
import { RemoveFromProgramConfirmDialog } from '@/features/programs/RemoveFromProgramConfirmDialog';
import { MobileFilterSheet } from '@/features/programs/backlog/components/mobile/MobileFilterSheet';
import { CommitPlanConfirmDialog } from '@/features/project/CommitPlanConfirmDialog';
import { NotReadyDialog } from '@/features/project/backlog/NotReadyDialog';
import { BaselinedAuthorConfirmDialog } from '@/features/schedule/BaselinedAuthorConfirmDialog';
import { OfflineLogTimeCta } from '@/features/pwa/OfflineLogTimeCta';
import { CaptureBaselineConfirmDialog } from '@/features/schedule/CaptureBaselineConfirmDialog';
import { TransferOwnershipDialog } from '@/features/settings/components/TransferOwnershipDialog';
import { SyncStatusModal } from '@/features/shell/SyncStatusModal';
import { WorkFlyout } from '@/features/shell2/WorkFlyout';
import type { MyWorkTask } from '@/hooks/useMyWork';
import { expectNoAxeViolations } from './a11y';
import { renderWithProvidersAndRouter } from './utils';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(() => new Promise(() => {})), post: vi.fn(), patch: vi.fn() },
}));
vi.mock('@/features/shell2/workModel', () => ({
  WORK_PATH: '/work',
  useWorkModel: () => ({
    rows: { pinned: [], programs: [] },
    loading: false,
    failed: false,
    refetch: vi.fn(),
  }),
}));

const noop = () => {};

const OPEN_DIALOGS = [
  [
    'SeedReplaceConfirmDialog',
    <SeedReplaceConfirmDialog
      key="d"
      conflict={{ program_id: 'p', name: 'Apollo', code: 'APL', project_count: 2, task_count: 9 }}
      onCancel={noop}
      onConfirm={noop}
    />,
  ],
  [
    'RemoveFromProgramConfirmDialog',
    <RemoveFromProgramConfirmDialog
      key="d"
      projectName="Apollo"
      programName="Lunar"
      isPending={false}
      onCancel={noop}
      onConfirm={noop}
    />,
  ],
  [
    'MobileFilterSheet',
    <MobileFilterSheet
      key="d"
      open
      title="Status"
      options={[{ value: 'a', label: 'Proposed' }]}
      selected={['a']}
      onClose={noop}
      onConfirm={noop}
    />,
  ],
  [
    'CommitPlanConfirmDialog',
    <CommitPlanConfirmDialog key="d" isPending={false} onCancel={noop} onConfirm={noop} />,
  ],
  [
    'NotReadyDialog',
    <NotReadyDialog
      key="d"
      storyName="Failover"
      sprintLabel="Sprint 4"
      blockers={['No estimate']}
      onCancel={noop}
      onConfirm={noop}
    />,
  ],
  [
    'BaselinedAuthorConfirmDialog',
    <BaselinedAuthorConfirmDialog
      key="d"
      baselineName="Q3"
      canCaptureBaseline
      onCancel={noop}
      onConfirm={noop}
    />,
  ],
  [
    'CaptureBaselineConfirmDialog',
    <CaptureBaselineConfirmDialog
      key="d"
      activeBaselineName="Q3"
      isPending={false}
      onCancel={noop}
      onConfirm={noop}
    />,
  ],
  [
    'TransferOwnershipDialog',
    <TransferOwnershipDialog
      key="d"
      scope="program"
      scopeId="p"
      title="Transfer program"
      description="Choose who takes over."
      ownerPickerLabel="new Program Admin"
      leadPickerLabel="new lead"
      error="Could not transfer."
      onCancel={noop}
      onConfirm={noop}
    />,
  ],
  [
    'SyncStatusModal',
    <SyncStatusModal
      key="d"
      status={{ kind: 'error', errorCount: 1, lastError: null, lastSyncAt: null }}
      pendingWrites={[]}
      lastError="Server unreachable"
      lastSyncAt={null}
      pendingPeak={0}
      onRetry={() => Promise.resolve()}
      onClose={noop}
    />,
  ],
] as const;

describe('standalone dialogs have no axe violations when open', () => {
  it.each(OPEN_DIALOGS)('%s', async (_name, element) => {
    renderWithProvidersAndRouter(element);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).not.toBeNull();
    await expectNoAxeViolations();
  });

  it('DayOverflowButton popover', async () => {
    renderWithProvidersAndRouter(
      <DayOverflowButton
        hidden={[
          {
            taskId: 't',
            taskName: 'Pour slab',
            weekStart: '2026-06-01',
            chipStartOffset: 0,
            chipDays: 1,
            isCritical: false,
            isMilestone: false,
            isComplete: false,
            isAtRisk: false,
            isStart: true,
            isEnd: true,
          },
        ]}
        dayLabel="June 1"
        onTaskClick={noop}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it('CollapsedColumnsBanner WIP popover', async () => {
    renderWithProvidersAndRouter(
      <CollapsedColumnsBanner
        columns={[{ status: 'IN_PROGRESS', label: 'In progress', wipLimit: 1 }]}
        collapsedColumns={new Set(['IN_PROGRESS'] as const)}
        totalByStatus={{ IN_PROGRESS: 3 } as never}
        myCountByStatus={{ IN_PROGRESS: 1 } as never}
        dotClassFor={() => 'bg-brand-primary'}
        onExpandColumn={noop}
        onToggleColumn={noop}
        onExpandAllColumns={noop}
      />,
    );
    fireEvent.click(screen.getByTestId('collapsed-wip-trigger'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it('WorkFlyout', async () => {
    renderWithProvidersAndRouter(
      <WorkFlyout
        item={{ key: 'work', label: 'Work', to: '/work', active: false, Icon: () => null }}
      />,
    );
    fireEvent.focus(screen.getByRole('link', { name: 'Work' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it('OfflineLogTimeCta sheet', async () => {
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    renderWithProvidersAndRouter(
      <OfflineLogTimeCta tasks={[{ id: 't1', name: 'Pour footings' } as MyWorkTask]} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Log time/ }));
    expect(screen.getByRole('dialog', { name: 'Log time' })).toBeInTheDocument();
    await expectNoAxeViolations();
    onLine.mockRestore();
  });
});
