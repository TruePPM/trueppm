import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import type { ApiSprint } from '@/types';
import { renderWithRouter } from '@/test/utils';
import { auditDialogsAfterEach } from '@/test/a11y';
import { BoardSprintLine } from './BoardSprintLine';

auditDialogsAfterEach();

const h = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
  canDecide: true,
  seen: [] as string[],
  events: [] as unknown[],
  summary: {} as Record<string, number>,
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, patch: h.patch, post: h.post } }));
vi.mock('@/hooks/useCanManageScope', () => ({ useCanManageScope: () => h.canDecide }));
vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({ singular: 'Sprint', lower: 'sprint', plural: 'Sprints' }),
}));
vi.mock('@/hooks/useUserDateFormat', () => ({
  useUserDateFormat: () => ({
    formatInstantTime: () => '09:40',
    formatInstantDate: () => 'Dec 4',
    fmtDateShort: () => 'Dec 18',
  }),
}));
vi.mock('@/lib/localDate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/localDate')>()),
  localTodayIso: () => '2026-12-06',
}));

const S14 = {
  id: 's14',
  name: 'Sprint 14',
  state: 'ACTIVE',
  goal: 'Ship saved cards',
  start_date: '2026-11-30',
  finish_date: '2026-12-12',
  committed_points: 30,
  current_points: 30,
  done_points: 18,
  current_task_count: 9,
  done_task_count: 4,
} as ApiSprint;
const PENDING = {
  id: 'e1',
  kind: 'injection',
  status: 'pending',
  item_name: 'Synthetic checks',
  task_qualified_id: 'POL-T-235',
  story_points: 1,
  added_by_name: 'Jordan K.',
  added_at: '2026-12-04T10:00:00Z',
};
const REMOVED = {
  ...PENDING,
  id: 'e2',
  kind: 'removal',
  status: 'recorded',
  item_name: 'Old report',
  story_points: null,
  points: 3,
};

const SLIP = {
  ...PENDING,
  id: 'e3',
  kind: 'slip',
  item_name: 'Committed work',
  task_id: 't9',
  proposed_start: '2026-12-07',
  proposed_finish: '2026-12-18',
  current_start: '2026-12-07',
  current_finish: '2026-12-10',
  sprint_finish_date: '2026-12-12',
  reason: 'Crane is late',
};

const draw = (over: Partial<Parameters<typeof BoardSprintLine>[0]> = {}) => {
  const sprint = over.selectedSprint === undefined ? S14 : over.selectedSprint;
  return renderWithRouter(
    <BoardSprintLine
      projectId="p1"
      sprints={[S14]}
      selectedSprintId={sprint?.id ?? null}
      onSelectSprint={vi.fn()}
      asOf={1}
      waterfall={false}
      canManage
      phone={false}
      {...over}
      selectedSprint={sprint}
    />,
  );
};
const name = () => screen.getByRole('button', { name: 'Sprint 14' });
const card = () => screen.queryByRole('dialog', { name: 'Sprint 14 details' });

describe('BoardSprintLine', () => {
  beforeEach(() => {
    localStorage.clear();
    h.canDecide = true;
    h.seen = ['s14'];
    h.events = [];
    h.summary = {};
    h.get.mockReset().mockImplementation((url: string) =>
      Promise.resolve({
        data: url.includes('scope-changes')
          ? { summary: h.summary, events: h.events }
          : url.includes('duration-events')
            ? { events: [] }
            : { views: [], board_prefs: {}, sprint_cards_seen: h.seen },
      }),
    );
    h.patch.mockReset().mockResolvedValue({ data: { views: [], sprint_cards_seen: ['s14'] } });
    h.post.mockReset().mockResolvedValue({ data: { task: 't1' } });
  });
  const settled = () =>
    waitFor(() => expect(h.get).toHaveBeenCalledWith('/sprints/s14/scope-changes/'));

  /** The view state has answered and painted, so a card that would open itself has. */
  const answered = async () => {
    await waitFor(() => expect(h.get).toHaveBeenCalledWith('/projects/p1/views/'));
    await act(() => new Promise((done) => setTimeout(done, 20)));
  };

  it('stays closed for a sprint whose card this person has seen', async () => {
    draw();
    await answered();
    expect(card()).toBeNull();
    expect(h.patch).not.toHaveBeenCalled();
  });

  it('says how much is done and how long is left, in words for a screen reader', async () => {
    draw();
    await settled();
    expect(screen.getByText('18 / 30 pts · 6 d left')).toBeTruthy();
    expect(screen.getByText('18 of 30 points done, 6 days left')).toBeTruthy();
    expect(card()).toBeNull();
  });

  it('opens itself once: saves that it did, takes no focus, and Escape goes to the name', async () => {
    h.seen = [];
    draw();
    await waitFor(() => expect(card()).toBeTruthy());
    expect(h.patch).toHaveBeenCalledTimes(1);
    expect(h.patch.mock.calls[0].slice(0, 2)).toEqual([
      '/projects/p1/views/',
      { sprint_card_seen: 's14' },
    ]);
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(name());
  });

  it('leaves Escape to a modal dialog opened over the card', async () => {
    h.seen = [];
    draw();
    await waitFor(() => expect(card()).toBeTruthy());
    const overlay = document.body.appendChild(document.createElement('div'));
    onTestFinished(() => overlay.remove());
    overlay.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Other"></div>';
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(card()).toBeTruthy();
  });

  it('does not greet again after the server refused to save it (the read-only demo)', async () => {
    h.seen = [];
    h.patch.mockRejectedValue(new Error('403'));
    const first = draw();
    await waitFor(() => expect(localStorage.length).toBe(1));
    first.unmount();
    h.get.mockClear();
    draw();
    await answered();
    expect(card()).toBeNull();
  });

  it('never opens itself for a sprint that is not running', async () => {
    h.seen = [];
    draw({ selectedSprint: { ...S14, state: 'PLANNED' } });
    await answered();
    expect(card()).toBeNull();
    expect(h.patch).not.toHaveBeenCalled();
  });

  it('says a date change is waiting and opens where it is decided (ADR-1485)', async () => {
    h.events = [SLIP];
    h.summary = { pending_slip_count: 1 };
    draw();
    fireEvent.click(await screen.findByRole('button', { name: '1 date change waiting' }));
    const drawer = await screen.findByRole('dialog', { name: 'Scope changes' });
    expect(
      await within(drawer).findByRole('button', {
        name: 'Accept the date change for Committed work',
      }),
    ).toBeTruthy();
  });

  it('counts waiting date changes for someone who may not decide them', async () => {
    h.canDecide = false;
    h.events = [SLIP];
    h.summary = { pending_slip_count: 2 };
    draw();
    fireEvent.click(await screen.findByRole('button', { name: '2 date changes waiting' }));
    const drawer = await screen.findByRole('dialog', { name: 'Scope changes' });
    expect(await within(drawer).findByText(/Crane is late/)).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: /^Accept/ })).toBeNull();
  });

  it('chips name pending additions and removals, and open the card on scope changes', async () => {
    h.events = [PENDING, REMOVED];
    draw();
    const chip = await screen.findByRole('button', { name: /\+1\s*pending/ });
    expect(screen.getByRole('button', { name: /−1\s*removed/ })).toBeTruthy();
    fireEvent.click(chip);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Scope changes' }));
    expect(
      within(card()!).getByText('Committed 30 · now 30 · 1 pending · as of 09:40'),
    ).toBeTruthy();
  });

  it('says accepted additions came after the start', async () => {
    h.events = [{ ...PENDING, status: 'accepted' }];
    draw();
    expect((await screen.findByRole('button', { name: /^\+1/ })).textContent).toBe(
      '+1added after start',
    );
  });

  it('tells an admin override from a team decision, and implies neither when unknown', async () => {
    const decided = { ...PENDING, status: 'accepted' };
    h.events = [
      { ...decided, id: 'd1', decided_by_name: 'Dana Lee', decided_via: 'admin_override' },
      { ...decided, id: 'd2', decided_by_name: 'Sam Ortiz', decided_via: 'team' },
      { ...decided, id: 'd3', decided_by_name: 'Ada Kim', decided_via: null },
    ];
    draw();
    fireEvent.click(await screen.findByRole('button', { name: /^\+3/ }));
    const rows = within(card()!).getAllByRole('listitem');
    expect(rows[0].textContent).toContain('Decided by Dana Lee as an admin override');
    expect(rows[1].textContent).toContain('Decided by Sam Ortiz for the team');
    expect(rows[2].textContent).toContain('Decided by Ada Kim (team or admin not recorded)');
  });

  it('lists a removal as a record with nothing to decide', async () => {
    h.events = [REMOVED];
    draw();
    fireEvent.click(await screen.findByRole('button', { name: /removed/ }));
    const row = within(card()!).getByRole('listitem');
    expect(row.textContent).toBe('Removed · Old report · 3 pts · Jordan K. · Dec 4');
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('accepts a pending addition in place and keeps focus in the card', async () => {
    h.events = [PENDING];
    draw();
    fireEvent.click(await screen.findByRole('button', { name: /pending/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Accept Synthetic checks' }));
    await waitFor(() => expect(h.post).toHaveBeenCalledWith('/scope-changes/e1/accept/'));
    // The list is read again, so the decided row does not keep its buttons.
    await waitFor(() =>
      expect(h.get.mock.calls.filter(([u]) => String(u).includes('scope-changes'))).toHaveLength(2),
    );
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Scope changes' }));
  });

  it('shows status only to someone who may not decide', async () => {
    h.canDecide = false;
    h.events = [PENDING];
    draw();
    fireEvent.click(await screen.findByRole('button', { name: /pending/ }));
    expect(within(card()!).getByText('◌ Pending')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Accept|Reject/ })).toBeNull();
  });

  it('past its end date it says so with a glyph and links to the close dialog', async () => {
    draw({ selectedSprint: { ...S14, finish_date: '2026-12-05' } });
    await settled();
    expect(screen.getByText(/Ended Dec 5 · not closed/).className).toContain('text-p1-risk-text');
    expect(screen.getByRole('link', { name: 'Close sprint' }).getAttribute('href')).toBe(
      '/projects/p1/sprints?sprint=s14&close=1',
    );
  });

  it.each([
    [false, [], 'Plan a sprint', '/projects/p1/sprints?plan=1'],
    [
      false,
      [{ ...S14, id: 's15', name: 'Sprint 15', state: 'PLANNED' }],
      'Open Sprint 15',
      '/projects/p1/sprints?sprint=s15',
    ],
  ])('with none running it offers the next step (%#)', (waterfall, sprints, link, href) => {
    draw({ selectedSprint: null, sprints: sprints as ApiSprint[], waterfall });
    expect(screen.getByText('No sprint running')).toBeTruthy();
    expect(screen.getByRole('link', { name: link }).getAttribute('href')).toBe(href);
  });

  it('shows nothing on a waterfall project', () => {
    draw({ selectedSprint: null, sprints: [], waterfall: true });
    expect(screen.queryByTestId('board2-sprint-line')).toBeNull();
    expect(screen.queryByText(/running/)).toBeNull();
  });

  it('phone: the name, the days left and a bare count, with the card as a sheet', async () => {
    h.events = [PENDING];
    draw({ phone: true });
    fireEvent.click(await screen.findByRole('button', { name: /pending/ }));
    expect(screen.getByText('6 d')).toBeTruthy();
    expect(card()!.getAttribute('aria-modal')).toBe('true');
  });
});
