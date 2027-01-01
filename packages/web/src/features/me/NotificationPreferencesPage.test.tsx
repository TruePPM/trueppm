import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { NotificationPreferencesPage } from './NotificationPreferencesPage';
import type { NotificationPreferenceRow } from '@/hooks/useNotificationPreferences';

const useNotificationPreferences = vi.fn();
const mutate = vi.fn();
const applyPresetMutate = vi.fn();
const useCurrentUser = vi.fn();
const dndMutate = vi.fn();

vi.mock('@/hooks/useNotificationPreferences', () => ({
  useNotificationPreferences: () => useNotificationPreferences() as unknown,
  useUpdateNotificationPreference: () => ({ mutate, isPending: false }),
  useApplyNotificationPreset: () => ({
    mutate: applyPresetMutate,
    isPending: false,
    isError: false,
  }),
}));

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => useCurrentUser() as unknown,
}));

// Keep the real announcement helpers; stub only the mutation (no QueryClient here).
vi.mock('@/hooks/useUpdateNotificationSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useUpdateNotificationSettings')>();
  return { ...actual, useUpdateNotificationSettings: () => ({ mutate: dndMutate }) };
});

const areas = vi.hoisted(() => ({ off: new Set<string>() }));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({ off: areas.off }),
}));

function pref(
  id: number,
  event_type: string,
  channel: string,
  enabled: boolean,
): NotificationPreferenceRow {
  return { id, event_type, channel, enabled, updated_at: '2026-05-24T00:00:00Z' };
}

// Includes the three #639 own-task events alongside the existing mentions.
const PREFERENCES: NotificationPreferenceRow[] = [
  pref(1, 'mention_individual', 'in_app', true),
  pref(2, 'mention_individual', 'email', false),
  pref(3, 'task.assigned', 'in_app', true),
  pref(4, 'task.assigned', 'email', false),
  pref(5, 'task.due_date_changed', 'in_app', true),
  pref(6, 'task.due_date_changed', 'email', false),
  pref(7, 'comment_on_my_task', 'in_app', true),
  pref(8, 'comment_on_my_task', 'email', false),
  // Stale-task daily nudge (ADR-0200, #646) — data-driven, renders from its pref rows.
  pref(9, 'task.stale', 'in_app', true),
  pref(10, 'task.stale', 'email', false),
];

function adminUser() {
  return { user: { can_access_admin_settings: true }, isLoading: false };
}
function contributorUser() {
  return { user: { can_access_admin_settings: false }, isLoading: false };
}

beforeEach(() => {
  useNotificationPreferences.mockReset();
  mutate.mockReset();
  applyPresetMutate.mockReset();
  useCurrentUser.mockReset();
  dndMutate.mockReset();
  // Default to admin so the existing matrix tests see the full grid.
  useCurrentUser.mockReturnValue(adminUser());
});

describe('NotificationPreferencesPage', () => {
  it.each([
    ['loading', true, null],
    ['failed', false, new Error('boom')],
  ])('names the page while %s', (_state, isLoading, error) => {
    useNotificationPreferences.mockReturnValue({ preferences: [], isLoading, error });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole('heading', { level: 1, name: 'Notification preferences' }),
    ).toBeInTheDocument();
  });

  it('toggles Do Not Disturb via an instant PATCH (no save bar)', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    const dndSwitch = screen.getByRole('switch', { name: 'Do Not Disturb' });
    expect(dndSwitch.getAttribute('aria-checked')).toBe('false');
    // Truthful helper copy + the safety guarantee are on screen.
    expect(
      screen.getByText(
        'Pause notification emails and push. Your in-app inbox still receives everything.',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText('Blockers and critical schedule alerts always come through.'),
    ).toBeTruthy();
    fireEvent.click(dndSwitch);
    expect(dndMutate).toHaveBeenCalledWith(true, expect.anything());
  });

  it('reflects an already-enabled DND state on the switch', () => {
    useCurrentUser.mockReturnValue({
      user: { can_access_admin_settings: true, dnd_enabled: true },
      isLoading: false,
    });
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole('switch', { name: 'Do Not Disturb' }).getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('paints the matrix switch knobs with theme tokens, on and off', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    const knobOf = (name: string) =>
      screen.getAllByRole('switch', { name })[0].querySelector('span > span');
    const on = knobOf("In-app notifications for When you're @-mentioned individually");
    const off = knobOf("Email notifications for When you're @-mentioned individually");
    expect(on).toHaveClass('bg-neutral-text-inverse');
    expect(off).toHaveClass('bg-neutral-text-secondary');
    expect(on).not.toHaveClass('bg-white');
    expect(off).not.toHaveClass('bg-white');
  });

  it('renders friendly labels for the new own-task events', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    // Desktop + mobile layouts both render in jsdom — use getAllByText.
    expect(screen.getAllByText('When a task is assigned to you').length).toBeGreaterThan(0);
    expect(
      screen.getAllByText('When the planned date or deadline of your task changes').length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('When someone comments on your task').length).toBeGreaterThan(0);
    // Stale-task nudge (ADR-0200) renders its toggle row purely from its pref rows.
    expect(screen.getAllByText('When a task you own goes stale').length).toBeGreaterThan(0);
  });

  it('labels the schedule notices (#1668) and leaves them as ordinary switches', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: [
        ...PREFERENCES,
        pref(30, 'task.dependency_slipped', 'in_app', true),
        pref(31, 'task.became_critical', 'in_app', true),
      ],
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    for (const title of [
      'When work your task depends on slips and moves your task',
      'When a task you own moves onto the critical path',
    ]) {
      const cells = screen.getAllByRole('switch', { name: `In-app notifications for ${title}` });
      expect(cells[0]).toBeEnabled();
    }
    expect(screen.queryByText('task.dependency_slipped')).toBeNull();
    expect(screen.queryByText('task.became_critical')).toBeNull();
  });

  it('names the rescheduled-task row instead of showing its event key', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: [...PREFERENCES, pref(31, 'sprint.task_rescheduled', 'in_app', true)],
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    const cells = screen.getAllByRole('switch', {
      name: 'In-app notifications for When a task in your sprint is rescheduled',
    });
    expect(cells[0]).toBeEnabled();
    expect(screen.queryByText('sprint.task_rescheduled')).not.toBeInTheDocument();
  });

  it('labels the accepted-or-rejected notice and leaves it as an ordinary switch', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: [...PREFERENCES, pref(30, 'sprint.scope_change_decided', 'in_app', true)],
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    const cells = screen.getAllByRole('switch', {
      name: 'In-app notifications for When a task you added to a sprint is accepted or rejected',
    });
    expect(cells[0]).toBeEnabled();
  });

  it('renders the unmutable sprint-commitment in-app rows as disabled "Always on" cells', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: [
        ...PREFERENCES,
        pref(20, 'sprint.scope_change_requested', 'in_app', true),
        pref(21, 'sprint.scope_change_requested', 'email', false),
        pref(22, 'sprint.commitment_at_risk', 'in_app', true),
      ],
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    const locked = screen.getAllByRole('switch', {
      name: /^In-app notifications for .*, always on$/,
    });
    // Two events, each rendered once in the desktop table and once in the mobile stack.
    expect(locked).toHaveLength(4);
    for (const cell of locked) {
      expect(cell).toBeDisabled();
      expect(cell).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(cell);
    }
    expect(screen.getAllByText('Always on')).toHaveLength(4);
    expect(mutate).not.toHaveBeenCalled();
    // Email for the same event stays a live switch.
    const email = screen.getAllByRole('switch', {
      name: 'Email notifications for When a change to a sprint commitment awaits your decision',
    });
    expect(email[0]).toBeEnabled();
    // Ordinary in-app rows are untouched.
    expect(
      screen.getAllByRole('switch', {
        name: "In-app notifications for When you're @-mentioned individually",
      })[0],
    ).toBeEnabled();
  });

  it('toggling a channel switch calls the update mutation (after debounce)', async () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    // Exclude the always-present DND switch — this asserts a *matrix* channel toggle.
    const matrixSwitches = screen
      .getAllByRole('switch')
      .filter((s) => s.getAttribute('aria-label') !== 'Do Not Disturb');
    expect(matrixSwitches.length).toBeGreaterThan(0);
    fireEvent.click(matrixSwitches[0]);
    // The page debounces the save (~300ms) — wait for the deferred mutate.
    await waitFor(() => expect(mutate).toHaveBeenCalled());
  });

  it('shows the Signal-only card to contributors and applies the preset on click (#855)', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    useCurrentUser.mockReturnValue(contributorUser());
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    expect(screen.getByText('Signal-only')).toBeInTheDocument();
    // Matrix is collapsed behind the escape until requested — only the always-on
    // DND switch remains (the matrix channel toggles are hidden).
    expect(
      screen
        .queryAllByRole('switch')
        .filter((s) => s.getAttribute('aria-label') !== 'Do Not Disturb'),
    ).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /Use signal-only/i }));
    expect(applyPresetMutate).toHaveBeenCalledWith('signal_only', expect.anything());
    // The escape reveals the full matrix.
    fireEvent.click(screen.getByRole('button', { name: /Show all notification types/i }));
    expect(screen.getAllByRole('switch').length).toBeGreaterThan(0);
  });

  it('offers contributors a way back to full settings, and opens the matrix (#1137)', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    useCurrentUser.mockReturnValue(contributorUser());
    applyPresetMutate.mockImplementation((_preset, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    const matrixSwitches = () =>
      screen
        .queryAllByRole('switch')
        .filter((el) => el.getAttribute('aria-label') !== 'Do Not Disturb');
    expect(matrixSwitches()).toHaveLength(0);
    expect(
      screen.getByText(/reset all your notification choices to the recommended defaults/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to full settings' }));
    expect(applyPresetMutate).toHaveBeenCalledWith('everything', expect.anything());
    expect(matrixSwitches().length).toBeGreaterThan(0);
  });

  it.each([
    [false, 'Blocker alerts are in-app only, not emailed, to protect your focus.'],
    [true, 'Blocker alerts are also emailed to you.'],
  ])('states how blocker alerts arrive when blocker email is %s', (email, note) => {
    useNotificationPreferences.mockReturnValue({
      preferences: [
        pref(1, 'task.blocked', 'in_app', true),
        pref(2, 'task.blocked', 'email', email),
      ],
      isLoading: false,
      error: null,
    });
    useCurrentUser.mockReturnValue(contributorUser());
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    expect(screen.getByText(note)).toBeInTheDocument();
  });

  it('does NOT show the Signal-only card to admins — matrix renders directly', () => {
    useNotificationPreferences.mockReturnValue({
      preferences: PREFERENCES,
      isLoading: false,
      error: null,
    });
    useCurrentUser.mockReturnValue(adminUser());
    render(
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>,
    );
    expect(screen.queryByText('Signal-only')).not.toBeInTheDocument();
    expect(screen.getAllByRole('switch').length).toBeGreaterThan(0);
  });
});

describe('NotificationPreferencesPage — workspace-off areas (ADR-1460)', () => {
  afterEach(() => {
    areas.off = new Set();
  });

  it("hides an off area's preference rows", () => {
    useCurrentUser.mockReturnValue(adminUser());
    useNotificationPreferences.mockReturnValue({
      preferences: [...PREFERENCES, pref(11, 'sprint.commitment_at_risk', 'in_app', true)],
      isLoading: false,
      error: null,
    });
    const page = () => (
      <MemoryRouter>
        <NotificationPreferencesPage />
      </MemoryRouter>
    );
    const title = 'When committed work is at risk of missing the sprint end';
    const on = render(page());
    expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    on.unmount();
    areas.off = new Set(['agile']);
    render(page());
    expect(screen.queryByText(title)).not.toBeInTheDocument();
  });
});
