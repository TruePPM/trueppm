import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/api/client';
import type { ExternalTimeSummary } from '@/api/types';
import { TimesheetGrid } from '@/features/timesheet/TimesheetGrid';
import {
  buildRows,
  computeTotals,
  groupRows,
  weekDays,
  type WeeklyEntry,
} from '@/features/timesheet/weekModel';
import { ExternalTimeNotice } from './ExternalTimeRow';
import { inBothPlaces, jiraAgeLine, jiraLines, jiraShare, useJiraTimeAge } from './externalTime';

const MONDAY = '2026-04-06';

function entry(over: Partial<WeeklyEntry>): WeeklyEntry {
  return {
    id: 'e1',
    task: 'task-1',
    task_short_id: 'T1',
    task_name: 'Structural review',
    project: 'p1',
    project_code: 'MT',
    project_name: 'Meridian Tower',
    minutes: 120,
    entry_date: '2026-04-07',
    note: '',
    source: 'manual',
    category: 'task',
    server_version: 1,
    created_at: '2026-04-07T12:00:00Z',
    ...over,
  };
}

const ISSUE = { key: 'MT-118', title: 'Anchor spec', title_withheld: false, url: '' };
const fromJira = (over: Partial<WeeklyEntry>) =>
  entry({ source: 'jira', read_only: true, server_version: 0, external: ISSUE, ...over });

const UNMATCHED = fromJira({
  id: 'j2',
  task: null,
  task_name: null,
  task_short_id: null,
  project: null,
  project_name: null,
  minutes: 90,
});

const SUMMARY: ExternalTimeSummary = {
  source: 'jira',
  enabled: true,
  status: 'ok',
  as_of: '2026-04-07T11:00:00Z',
  skipped_issues: 0,
  range_minutes: 90,
  changed_since_submit: false,
};

afterEach(() => vi.useRealTimers());

describe('time from Jira, the figures', () => {
  it('says how much of a figure is from Jira', () => {
    expect(jiraShare(90, 90)).toBe('in Jira');
    expect(jiraShare(90, 210)).toBe('1:30 in Jira');
  });

  it('points out time in both places, and only then', () => {
    expect(inBothPlaces([entry({}), fromJira({ id: 'j', minutes: 90 })])).toEqual({
      here: 120,
      jira: 90,
    });
    expect(inBothPlaces([entry({})])).toBeNull();
    expect(inBothPlaces([fromJira({})])).toBeNull();
  });

  it('lines up the Jira time no listed task shows, one line per task or issue', () => {
    const rows = [
      UNMATCHED,
      { ...UNMATCHED, id: 'j3', minutes: 30 },
      fromJira({ id: 'j4', minutes: 60 }),
      fromJira({ id: 'j5', task: 'task-2', task_name: 'Order anchors', minutes: 15 }),
      entry({ id: 'm' }),
    ];
    expect(jiraLines(rows, '2026-04-07', new Set(['task-1']))).toEqual([
      { key: 'jira:MT-118', label: 'MT-118 Anchor spec', minutes: 120 },
      { key: 'task-2', label: 'Order anchors', minutes: 15 },
    ]);
    expect(jiraLines(rows, '2026-04-08', new Set())).toEqual([]);
  });

  it('keys an unmatched issue’s cell as the server does, apart from the task-less row', () => {
    expect(computeTotals([UNMATCHED], '2026-04-07').by_cell).toEqual({
      'jira:MT-118|2026-04-07': 90,
    });
  });

  it('groups an unmatched issue apart from project and non-project rows', () => {
    const groups = groupRows(buildRows([entry({}), UNMATCHED]));
    expect(groups.project.map((r) => r.taskId)).toEqual(['task-1']);
    expect(groups.jira.map((r) => r.taskId)).toEqual(['jira:MT-118']);
    expect(groups.nonProject).toEqual([]);
  });
});

describe('time from Jira, on the timesheet grid', () => {
  function renderGrid(entries: WeeklyEntry[], onOpenCell = vi.fn()) {
    render(
      // The grid's add-task row reads the task list.
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TimesheetGrid
            rows={buildRows(entries)}
            days={weekDays(MONDAY, '2026-04-10')}
            dayTotals={{}}
            weekTotal={0}
            existingTaskIds={new Set(['task-1'])}
            submitted={false}
            cellErrors={{}}
            onCellSave={vi.fn()}
            onOpenCell={onOpenCell}
            onAddTask={vi.fn()}
            onFillAcross={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return onOpenCell;
  }

  it('marks a cell "in Jira", gives it no field, and offers to review both places', async () => {
    const onOpenCell = renderGrid([entry({}), fromJira({ id: 'j1', minutes: 90 }), UNMATCHED]);
    // The mixed cell is a button that names the Jira part; it cannot be typed into.
    expect(
      screen.getByRole('button', { name: /Tue 7, 3:30, 1:30 in Jira, 2 entries/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Structural review, Tue 7/ })).toBeNull();
    // The unmatched issue has its own group and row.
    expect(screen.getByRole('rowheader', { name: 'Jira' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /MT-118 Anchor spec, Tue 7, 1:30, in Jira, 1 entry/ }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Tue 7: 1:30 also in Jira/ }));
    expect(onOpenCell).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task-1' }),
      '2026-04-07',
    );
  });
});

describe('time from Jira, the note', () => {
  const notice = (external: ExternalTimeSummary | null, weekStatus = 'draft' as const) =>
    render(
      <MemoryRouter>
        <ExternalTimeNotice external={external} weekStatus={weekStatus} />
      </MemoryRouter>,
    );

  it('says nothing to someone who never turned reading on', () => {
    notice(null);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('says how old the copy is', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-07T12:00:00Z') });
    notice(SUMMARY);
    expect(screen.getByRole('note')).toHaveTextContent('Jira time read 1h ago.');
  });

  it('flags a change after approval and says the approved hours did not move', () => {
    render(
      <MemoryRouter>
        <ExternalTimeNotice
          external={{ ...SUMMARY, changed_since_submit: true }}
          weekStatus="approved"
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('note')).toHaveTextContent('The approved hours did not change.');
  });

  it('asks for a reconnect when the token was refused', () => {
    notice({ ...SUMMARY, status: 'auth_failed' });
    expect(screen.getByRole('link', { name: 'Reconnect Jira' })).toHaveAttribute(
      'href',
      '/me/settings/connected-accounts#source-jira',
    );
  });

  it('counts the issues it had to skip', () => {
    notice({ ...SUMMARY, status: 'partial', skipped_issues: 2 });
    expect(screen.getByRole('note')).toHaveTextContent(
      '2 Jira issues have too many worklogs to read.',
    );
  });

  it('keeps saying what a submitted week holds after reading is turned off', () => {
    expect(jiraAgeLine({ ...SUMMARY, enabled: false, status: null })).toBe(
      'Reading Jira time is off. This week keeps the Jira time you submitted.',
    );
    expect(jiraAgeLine({ ...SUMMARY, enabled: false, range_minutes: 0 })).toBeNull();
  });
});

describe('time from Jira, the age on a header', () => {
  const age = (external: ExternalTimeSummary | null) =>
    renderHook(() => useJiraTimeAge(external), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    }).result.current;

  it('has none until Jira time is read, and none once reading is off', () => {
    expect(age(null)).toBeNull();
    expect(age({ ...SUMMARY, as_of: null, status: 'auth_failed' })).toBeNull();
    expect(age({ ...SUMMARY, enabled: false })).toBeNull();
  });
});

describe('time from Jira, asking for a fresh read', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Opens a surface on a copy from April, and answers what it posted. */
  function open(status: string) {
    const post = vi.spyOn(apiClient, 'post').mockRejectedValue(new Error('cooldown'));
    renderHook(() => useJiraTimeAge({ ...SUMMARY, status }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });
    return post;
  }

  it('asks when the copy is stale', () => {
    expect(open('ok')).toHaveBeenCalledWith('/me/connections/jira/sync/');
  });

  it('asks nothing once Jira refused the token: every pull stops until a reconnect', () => {
    expect(open('auth_failed')).not.toHaveBeenCalled();
  });
});
