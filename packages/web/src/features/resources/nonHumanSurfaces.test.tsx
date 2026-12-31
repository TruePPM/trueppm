/**
 * Rule 471 across the surfaces that draw a task's owner: an AI agent, machine or crew
 * gets a named square tile, and its initials appear nowhere. A person is unchanged.
 */
import { DndContext } from '@dnd-kit/core';
import { render, screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';
import { createRef, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { ResourceKind } from '@/api/types';
import { BacklogBand } from '@/features/board/BacklogBand';
import { CardPopoverBodyA } from '@/features/board/BoardCardPopover/CardPopoverBodyA';
import { QueueLayout } from '@/features/board/QueueLayout';
import { AssigneesEditor } from '@/features/board/TaskFormModal/AssigneesEditor';
import { CardAssignees } from '@/features/board/card/CardAssignees';
import { BoardPrintLayout } from '@/features/board/export/BoardPrintLayout';
import { buildBoardPrintData } from '@/features/board/export/boardPrintData';
import { OwnerAvatar } from '@/features/grid/ui';
import { AssigneeAvatar } from '@/features/project/backlog/components/atoms';
import { AssigneeChips, formatOwnerCellLabel } from '@/features/schedule/AssigneeChips';
import { AssignmentRow } from '@/features/schedule/AssignmentRow';
import { SchedulePrintLayout } from '@/features/schedule/export/SchedulePrintLayout';
import { buildSchedulePrintData } from '@/features/schedule/export/schedulePrintData';
import { TaskSummaryStrip } from '@/features/schedule/TaskSummaryStrip';
import { ownerSuggestions } from '@/features/schedule/buildMode/tokenSuggestions';
import { CapacityPreflight } from '@/features/sprints/CapacityPreflight';
import { SprintBacklogTable } from '@/features/sprints/SprintBacklogTable';
import type { SprintBacklogTask } from '@/hooks/useSprintBacklog';
import type { ProjectResource, Task } from '@/types';

const NAME = 'Planner Bot';

function task(kind: ResourceKind, over: Partial<Task> = {}): Task {
  return {
    id: 't1',
    wbs: '1',
    name: 'Draft tests',
    start: '2026-04-01',
    finish: '2026-04-02',
    duration: 1,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [{ resourceId: 'r1', name: NAME, units: 1, kind }],
    notes: '',
    ...over,
  };
}

function printData(kind: ResourceKind) {
  return buildSchedulePrintData({
    projectName: 'Apollo',
    tasks: [task(kind)],
    links: [],
    userName: null,
    generatedAtLabel: 'now',
  });
}

const SURFACES: [string, (kind: ResourceKind) => ReactElement][] = [
  [
    'AssigneesEditor row',
    (kind) => (
      <AssigneesEditor
        rows={[{ resourceId: 'r1', resourceName: NAME, resourceKind: kind, units: 1 }]}
        pool={[]}
        onAdd={vi.fn()}
        onUpdateUnits={vi.fn()}
        onRemove={vi.fn()}
      />
    ),
  ],
  [
    'CapacityPreflight',
    (kind) => (
      <CapacityPreflight
        capacity={{
          members: [
            {
              member_id: 'r1',
              member_name: NAME,
              initials: 'PB',
              resource_kind: kind,
              committed_hours: 8,
              available_hours: 40,
              ratio: 0.2,
              is_over: false,
            },
          ],
          totals: {
            committed_hours: 8,
            available_hours: 40,
            ratio: 0.2,
            buffer_hours: 32,
            label: 'on_track',
            pto_days: 0,
          },
          working_days: 5,
          hours_per_day: 8,
          capacity_suppressed: false,
        }}
      />
    ),
  ],
  [
    'QueueLayout',
    (kind) => (
      <QueueLayout
        tasks={[task(kind)]}
        phaseNameFor={() => 'Project'}
        phaseColorFor={() => '#3E8C6D'}
        focusedCardId={null}
        onCardFocus={vi.fn()}
        onCardClick={vi.fn()}
      />
    ),
  ],
  [
    'BacklogBand',
    (kind) => (
      <DndContext>
        <BacklogBand
          tasks={[task(kind, { status: 'BACKLOG' })]}
          isDragActive={false}
          isOver={false}
          phaseColorFor={() => '#3E8C6D'}
          onCardFocus={vi.fn()}
          onCardClick={vi.fn()}
        />
      </DndContext>
    ),
  ],
  ['CardAssignees', (kind) => <CardAssignees task={task(kind)} isIdea={false} isDetailed />],
  ['CardPopoverBodyA', (kind) => <CardPopoverBodyA task={task(kind)} sprintName={null} />],
  ['backlog AssigneeAvatar', (kind) => <AssigneeAvatar assignees={task(kind).assignees} />],
  ['grid OwnerAvatar', (kind) => <OwnerAvatar name={NAME} kind={kind} />],
  [
    'Schedule AssigneeChips',
    (kind) => <AssigneeChips assignees={task(kind).assignees} size="md" />,
  ],
  ['TaskSummaryStrip', (kind) => <TaskSummaryStrip task={task(kind)} />],
  [
    'SprintBacklogTable',
    (kind) => (
      <SprintBacklogTable
        projectId="p1"
        sprintId="s1"
        tasks={[
          {
            id: 't1',
            short_id: 'T-1',
            name: 'Draft tests',
            wbs_path: null,
            status: 'IN_PROGRESS',
            story_points: 1,
            assignments: [
              { resource_id: 'r1', resource_name: NAME, resource_kind: kind, units: 1 },
            ],
          } as unknown as SprintBacklogTask,
        ]}
      />
    ),
  ],
  [
    'board print sheet',
    (kind) => (
      <BoardPrintLayout
        ref={createRef<HTMLDivElement>()}
        data={buildBoardPrintData({
          projectName: 'Apollo',
          sprintName: null,
          columns: [{ status: 'NOT_STARTED', label: 'To do' }],
          lanes: [{ id: 'p1', name: 'Phase 1', tasks: [task(kind)] }],
          userName: 'Sarah',
          generatedAtLabel: 'now',
          filters: { searchQuery: '', savedViewName: null },
        } as unknown as Parameters<typeof buildBoardPrintData>[0])}
      />
    ),
  ],
  ['schedule print sheet', (kind) => <SchedulePrintLayout data={printData(kind)} />],
  [
    'schedule report sheet',
    (kind) => <SchedulePrintLayout data={printData(kind)} layoutChoice="report" />,
  ],
];

describe.each(SURFACES)('%s', (_name, surface) => {
  it('draws an AI agent as a tile with no initials', () => {
    const { container } = renderWithProviders(<MemoryRouter>{surface('ai_agent')}</MemoryRouter>);
    const tile = container.querySelector('[data-kind="bot"]');
    expect(tile).not.toBeNull();
    expect(tile).toHaveAccessibleName(/AI agent/);
    expect(screen.queryByText(/^PB$/)).toBeNull();
  });

  it('keeps the initials of a person', () => {
    const { container } = renderWithProviders(<MemoryRouter>{surface('person')}</MemoryRouter>);
    expect(container.querySelector('[data-kind]')).toBeNull();
    expect(screen.getAllByText(/^PB$/).length).toBeGreaterThan(0);
  });
});

it('puts the tile on a drawer assignment row, which prints the name and no initials', () => {
  render(
    <AssignmentRow
      assignment={{
        id: 'a1',
        resourceId: 'r1',
        resourceName: NAME,
        resourceKind: 'machine',
        units: 1,
      }}
      onUnitsChange={vi.fn()}
      onRemove={vi.fn()}
      isUpdating={false}
      isRemoving={false}
      readOnly
    />,
  );
  expect(screen.getByRole('img', { name: 'Machine' })).toBeInTheDocument();
});

it('says the kind in words where the tile is hidden from assistive technology', () => {
  expect(formatOwnerCellLabel(task('crew').assignees)).toBe('Owner: Planner Bot (Crew, 100%)');
  render(<AssigneeAvatar assignees={task('ai_agent').assignees} />);
  expect(
    screen.getByRole('img', { name: 'Assigned to Planner Bot (AI agent)' }),
  ).toBeInTheDocument();
});

it('names the kind in an owner suggestion', () => {
  const pool = (kind: ResourceKind) =>
    [
      { resourceId: 'r1', resource: { name: NAME, kind }, roleTitle: 'QA' },
    ] as unknown as ProjectResource[];
  expect(ownerSuggestions('pl', pool('ai_agent'))[0].hint).toBe('AI agent · QA');
  expect(ownerSuggestions('pl', pool('person'))[0].hint).toBe('QA');
});
