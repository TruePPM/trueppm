import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithRouter } from '@/test/utils';
import { NotificationRow } from './NotificationRow';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const mutateMock = vi.hoisted(() => vi.fn());
const snoozeMock = vi.hoisted(() => vi.fn());
const muteMock = vi.hoisted(() => vi.fn());
const navigateMock = vi.hoisted(() => vi.fn());
/** Mutable so a test can switch lens without re-mocking (#2441). */
const lensMock = vi.hoisted(() => ({ current: 'pm' as 'pm' | 'scrum_master' | 'unified' }));

// Area switches (ADR-1460) are their own specs; everything is on here.
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: [],
    off: new Set(),
    isPathOff: () => false,
    isLoading: false,
  }),
}));
vi.mock('@/hooks/useNotifications', () => ({
  useUpdateNotification: () => ({ mutate: mutateMock, isPending: false }),
  useSnoozeNotification: () => ({ mutate: snoozeMock, isPending: false }),
  useMuteNotificationType: () => ({ mutate: muteMock, isPending: false }),
}));

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { role_context: lensMock.current } }),
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return { ...actual, useNavigate: () => navigateMock };
});

function row(overrides = {}) {
  return {
    id: 'n1',
    recipient: 'u1',
    mention: {
      id: 'm1',
      mentioner: { id: 'u2', username: 'bob', display_name: 'Bob' },
      mentioned_user: { id: 'u1', username: 'alice', display_name: 'Alice' },
      mentioned_group_key: '',
      scope: 'individual',
      task_comment: 'c1',
      created_at: '2026-05-19T00:00:00Z',
    },
    event_type: '',
    subject: '',
    body: '',
    project: 'p1',
    is_read: false,
    is_archived: false,
    snoozed_until: null,
    agent_id: null,
    category: 'mentions',
    created_at: '2026-05-19T00:00:00Z',
    read_at: null,
    snippet: 'Take a look',
    task_id: 't1',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  lensMock.current = 'pm';
});

describe('NotificationRow', () => {
  it('opens the Agents page for a refused agent call (#4814)', () => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'agent.refused',
          subject: 'Refused: agent Claude (tppm_ab12cd34) is paused',
          body: 'It is paused, so every call it makes is refused until it is resumed.\nNothing changed in the schedule.',
          project: null,
          task_id: null,
        })}
      />,
    );
    fireEvent.click(screen.getByText('Refused: agent Claude (tppm_ab12cd34) is paused'));
    expect(navigateMock).toHaveBeenCalledWith('/agents');
  });

  it('opens the Agents page on the refused agent when the row names it (#5110)', () => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'agent.refused',
          subject: 'Refused: agent Claude (tppm_ab12cd34) is paused',
          body: 'It is paused.\nNothing changed in the schedule.',
          project: null,
          task_id: null,
          agent_id: '7d1c9b3e-0000-4000-8000-000000004814',
        })}
      />,
    );
    fireEvent.click(screen.getByText('Refused: agent Claude (tppm_ab12cd34) is paused'));
    expect(navigateMock).toHaveBeenCalledWith('/agents?agent=7d1c9b3e-0000-4000-8000-000000004814');
  });

  it('renders mention text and snippet for an individual mention', () => {
    renderWithRouter(<NotificationRow notification={row()} />);
    expect(screen.getByText('Bob mentioned you')).toBeTruthy();
    expect(screen.getByText('Take a look')).toBeTruthy();
  });

  it('renders an event-sourced row from subject/body and deep-links to its task (#497/#861)', () => {
    const onNavigate = vi.fn();
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'sprint.task_rescheduled',
          subject: 'Login API rescheduled in Sprint 4',
          body: '"Login API" in sprint Sprint 4 moved from 2026-06-10 to 2026-06-17.',
          task_id: 't9',
        })}
        onNavigate={onNavigate}
      />,
    );
    // Title is the event subject, not a mention string; preview is the body.
    expect(screen.getByText('Login API rescheduled in Sprint 4')).toBeTruthy();
    expect(screen.getByText(/moved from 2026-06-10 to 2026-06-17/)).toBeTruthy();
    expect(screen.queryByText(/mentioned/)).toBeNull();
    fireEvent.click(screen.getByText('Login API rescheduled in Sprint 4'));
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/schedule?task=t9');
  });

  // Entry was already lens-personalized while every deep-link hardcoded Schedule, so
  // clicking a notification about your own board story teleported you off the board
  // and onto the CPM Gantt (#2441).
  it('deep-links a task to the lens landing view, not a hardcoded Schedule (#2441)', () => {
    lensMock.current = 'scrum_master';
    renderWithRouter(<NotificationRow notification={row({ task_id: 't9' })} />);
    fireEvent.click(screen.getByText('Bob mentioned you'));
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/board?task=t9');
  });

  it('falls back to the schedule for a lens whose landing view has no task drawer', () => {
    lensMock.current = 'unified';
    renderWithRouter(<NotificationRow notification={row({ task_id: 't9' })} />);
    fireEvent.click(screen.getByText('Bob mentioned you'));
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/schedule?task=t9');
  });

  it('deep-links a ceiling-raise proposal to the signal-privacy settings section (#1275)', () => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'signal.ceiling_proposal_opened',
          subject: 'Vote: raise velocity visibility',
          body: 'Your team has an open proposal — vote by Jun 26.',
          task_id: null,
        })}
      />,
    );
    fireEvent.click(screen.getByText('Vote: raise velocity visibility'));
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/settings#signal-privacy');
  });

  it('routes a project.deleted event to the app root, not the dead in-project board (#1115)', () => {
    // The project is soft-deleted, so /projects/:id/board 404s — the member goes
    // to the root, where their remaining projects and Trash/restore live.
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'project.deleted',
          subject: 'Project "Gemini" was deleted',
          body: 'Owner deleted the project "Gemini". You can restore it from Trash while it is in the retention window.',
          task_id: null,
        })}
      />,
    );
    fireEvent.click(screen.getByText('Project "Gemini" was deleted'));
    expect(navigateMock).toHaveBeenCalledWith('/');
  });

  it('routes a redacted or account-scoped digest row (project: null) to the app root, not /projects/null (#3510)', () => {
    // Since #3510, `project` is null both for an ADR-0663 digest row and for any
    // row whose content was redacted because the recipient is no longer a
    // current project member. Neither case has a valid /projects/:id route.
    // subject/body are also blank on a redacted row, so the click target has no
    // text to query by — it is the first (only unlabeled-by-text) button in the
    // row, ahead of the named Mark read / Archive / Snooze action buttons.
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'task.assigned',
          subject: '',
          body: '',
          project: null,
          task_id: null,
        })}
      />,
    );
    fireEvent.click(screen.getAllByRole('button')[0]);
    expect(navigateMock).toHaveBeenCalledWith('/');
  });

  it('does not crash when a row omits event_type (older mention mocks)', () => {
    // Some notification payloads (and hand-written e2e mocks) omit event_type for
    // mention rows; the ceiling-proposal routing must short-circuit on the falsy
    // isEvent flag, not call .startsWith on undefined.
    renderWithRouter(
      <NotificationRow notification={row({ event_type: undefined, task_id: 't7' })} />,
    );
    fireEvent.click(screen.getByText('Bob mentioned you'));
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/schedule?task=t7');
  });

  it('renders the group-mention variant when mentioned_group_key is set', () => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: { ...row().mention, mentioned_group_key: 'team' },
        })}
      />,
    );
    expect(screen.getByText('Bob mentioned @team')).toBeTruthy();
  });

  it('falls back to "Someone" when mention author is missing', () => {
    renderWithRouter(<NotificationRow notification={row({ mention: null })} />);
    expect(screen.getByText(/Someone mentioned you/)).toBeTruthy();
  });

  it('falls back to placeholder snippet when comment is unavailable', () => {
    renderWithRouter(<NotificationRow notification={row({ snippet: '' })} />);
    expect(screen.getByText('(comment unavailable)')).toBeTruthy();
  });

  it('navigates to the source task and marks read on row click', () => {
    const onNavigate = vi.fn();
    renderWithRouter(<NotificationRow notification={row()} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByText('Bob mentioned you'));
    expect(mutateMock).toHaveBeenCalledWith({ id: 'n1', is_read: true });
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/schedule?task=t1');
    expect(onNavigate).toHaveBeenCalled();
  });

  it('navigates to the project board when task_id is missing', () => {
    renderWithRouter(<NotificationRow notification={row({ task_id: null })} />);
    fireEvent.click(screen.getByText('Bob mentioned you'));
    expect(navigateMock).toHaveBeenCalledWith('/projects/p1/board');
  });

  it.each([
    ['risk.opened', '/projects/p1/risk'],
    ['risk.escalated', '/projects/p1/risk'],
    ['sprint.activated', '/projects/p1/sprints'],
    ['sprint.closed', '/projects/p1/sprints'],
    ['budget.exceeded', '/projects/p1/overview'],
  ])('opens the page a %s notice is about', (event_type, path) => {
    renderWithRouter(
      <NotificationRow notification={row({ event_type, subject: 'About it', task_id: null })} />,
    );
    fireEvent.click(screen.getByText('About it'));
    expect(navigateMock).toHaveBeenCalledWith(path);
  });

  it('does not call PATCH on click when already read', () => {
    renderWithRouter(<NotificationRow notification={row({ is_read: true })} />);
    fireEvent.click(screen.getByText('Bob mentioned you'));
    expect(mutateMock).not.toHaveBeenCalledWith(expect.objectContaining({ is_read: true }));
  });

  it('toggles read state via the Mark unread / Mark read button', () => {
    const { rerender } = renderWithRouter(<NotificationRow notification={row()} />);
    fireEvent.click(screen.getByText('Mark read'));
    expect(mutateMock).toHaveBeenLastCalledWith({ id: 'n1', is_read: true });

    rerender(<NotificationRow notification={row({ is_read: true })} />);
    fireEvent.click(screen.getByText('Mark unread'));
    expect(mutateMock).toHaveBeenLastCalledWith({ id: 'n1', is_read: false });
  });

  it('archives via the Archive button (only visible when not archived)', () => {
    renderWithRouter(<NotificationRow notification={row()} />);
    fireEvent.click(screen.getByText('Archive'));
    expect(mutateMock).toHaveBeenLastCalledWith({ id: 'n1', is_archived: true });
  });

  it('hides the Archive button when the row is already archived', () => {
    renderWithRouter(<NotificationRow notification={row({ is_archived: true })} />);
    expect(screen.queryByText('Archive')).toBeNull();
  });

  // -- Snooze (ADR-0216 §1) --------------------------------------------------

  it('opens the snooze menu and snoozes with the chosen preset', () => {
    renderWithRouter(<NotificationRow notification={row()} />);
    // Menu is closed initially.
    expect(screen.queryByRole('menu', { name: 'Snooze options' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }));
    const menu = screen.getByRole('menu', { name: 'Snooze options' });
    expect(menu).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '1 hour' }));
    expect(snoozeMock).toHaveBeenCalledWith({ id: 'n1', preset: '1h' }, expect.anything());
  });

  it('offers all three snooze presets', () => {
    renderWithRouter(<NotificationRow notification={row()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }));
    expect(screen.getByRole('menuitem', { name: '1 hour' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '3 hours' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Tomorrow' })).toBeTruthy();
  });

  it('shows Un-snooze (not Snooze) for a currently-snoozed row and clears it', () => {
    renderWithRouter(
      <NotificationRow notification={row({ snoozed_until: '2099-01-01T00:00:00Z' })} />,
    );
    expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Un-snooze' }));
    expect(snoozeMock).toHaveBeenCalledWith({ id: 'n1', until: null }, expect.anything());
  });

  // -- Mute a type (ADR-0216 §2) ---------------------------------------------

  it('mutes the type for an event-sourced row', () => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: 'task.assigned',
          subject: 'Assigned: Wire HVAC',
          body: 'You were assigned a task.',
        })}
      />,
    );
    fireEvent.click(screen.getByText('Mute notifications like this'));
    expect(muteMock).toHaveBeenCalledWith(
      { eventType: 'task.assigned', mute: true },
      expect.anything(),
    );
  });

  it.each(['sprint.scope_change_requested', 'sprint.commitment_at_risk'])(
    'omits the mute action for the unmutable commitment notice %s (ADR-1485 D8)',
    (eventType) => {
      renderWithRouter(
        <NotificationRow
          notification={row({
            mention: null,
            event_type: eventType,
            subject: 'Commitment change awaiting your decision',
            body: '3 tasks · accept all / review',
          })}
        />,
      );
      expect(screen.queryByText('Mute notifications like this')).toBeNull();
    },
  );

  it('omits the mute action for a mention row (you mute a type, not a person)', () => {
    renderWithRouter(<NotificationRow notification={row()} />);
    expect(screen.queryByText('Mute notifications like this')).toBeNull();
  });

  it.each([
    ['timesheet.returned', 'Check Monday.', '/me/timesheet'],
    ['timesheet.external_changed', 'The approved week keeps the hours.', '/me/timesheet'],
    ['timesheet.resubmitted', 'Ada resubmitted her week', '/people?view=timesheets'],
  ])('sends a project-less %s row to %s, not the app root', (eventType, body, to) => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: eventType,
          subject: 'Timesheet',
          body,
          project: null,
          task_id: null,
        })}
      />,
    );
    fireEvent.click(screen.getByText('Timesheet'));
    expect(navigateMock).toHaveBeenCalledWith(to);
  });

  // The subjects `timetracking/review.py` writes; the API's timetracking tests pin the shape.
  it.each([
    ['timesheet.returned', 'Ada returned your week of 2026-11-23'],
    ['timesheet.external_changed', 'Jira no longer matches your approved week of 2026-11-23'],
  ])('opens the week a %s row names', (eventType, subject) => {
    renderWithRouter(
      <NotificationRow
        notification={row({
          mention: null,
          event_type: eventType,
          subject,
          project: null,
          task_id: null,
        })}
      />,
    );
    fireEvent.click(screen.getByText(subject));
    expect(navigateMock).toHaveBeenCalledWith('/me/timesheet?week=2026-11-23');
  });
});
