import { axiosRefusal } from '@/test/axiosError';
import { act, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setFeatureFlag } from '@/lib/featureFlags';
import { WorkspaceGeneralPage } from './WorkspaceGeneralPage';
import type { WorkspaceSettings } from '../hooks/useWorkspaceSettings';
import { useEdition } from '@/hooks/useEdition';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// Mutable so a test can vary the loaded settings (e.g. an empty subdomain on a
// self-hosted install) without re-mocking the module (#2013). `isError`/`refetch`
// exercise the failed-GET path (#2656) — a stuck skeleton was indistinguishable
// from a slow load because the page never read the query's error state.
const mockState = vi.hoisted(() => ({
  ws: undefined as unknown,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
  error: undefined as unknown,
  mutateAsync: vi.fn(),
  dirtyForm: null as null | {
    onSave: () => Promise<void> | void;
    apiReady: boolean;
    dirty: boolean;
  },
}));

// The page is fully hook-backed; mock the data/mutation/dirty-form hooks so it
// renders without a QueryClientProvider. The dirty-form hook is a side effect
// (returns void), so a no-op mock is sufficient.
const WS: WorkspaceSettings = {
  name: 'TrueScope',
  subdomain: 'truescope',
  timezone: 'America/New_York',
  fiscalYearStartMonth: 1,
  fiscalYearStartDay: 1,
  fiscalYearStartDisplay: 'January 1',
  workWeek: [true, true, true, true, true, false, false],
  defaultProjectView: 'Overview',
  allowGuests: false,
  publicSharing: false,
  publicSharingOverridePolicy: 'suggest',
  iterationLabel: 'Sprint',
  iterationLabelOverridePolicy: 'suggest',
  mcHistoryEnabled: true,
  mcHistoryRetentionCap: 100,
  mcHistoryAttributionAudience: 'admin_owner',
  mcHistoryOverridePolicy: 'suggest',
  taskDurationChangePercentPolicy: 'prorate',
  nearCriticalThresholdDays: 10,
  taskDurationChangePercentOverridePolicy: 'suggest',
  estimationScale: 'fibonacci',
  sprintPickerReadyOnlyDefault: true,
  methodology: 'HYBRID',
  methodologyOverridePolicy: 'suggest',
  attachmentsEnabled: true,
  feedbackEnabled: true,
  feedbackUrl: '',
  allowedAttachmentTypes: ['application/pdf'],
  attachmentsOverridePolicy: 'suggest',
  mcpEnabled: true,
  calendar: null,
  calendarOverridePolicy: 'suggest',
  logoUrl: null,
  capabilities: [],
};

vi.mock('../hooks/useWorkspaceSettings', () => ({
  useWorkspaceSettings: () => ({
    data: mockState.ws,
    isLoading: mockState.isLoading,
    isError: mockState.isError,
    error: mockState.error,
    refetch: mockState.refetch,
  }),
}));
vi.mock('../hooks/useUpdateWorkspaceSettings', () => ({
  useUpdateWorkspaceSettings: () => ({ mutateAsync: mockState.mutateAsync }),
}));
// Records the latest options so a test can drive the shell's Save (onSave).
vi.mock('../hooks/useDirtyForm', () => ({
  useDirtyForm: (opts: {
    onSave: () => Promise<void> | void;
    apiReady: boolean;
    values: unknown;
    initialValues: unknown;
  }) => {
    mockState.dirtyForm = {
      onSave: opts.onSave,
      apiReady: opts.apiReady,
      dirty: opts.apiReady && JSON.stringify(opts.values) !== JSON.stringify(opts.initialValues),
    };
  },
}));
// Logo control (#969) is hook-backed via react-query mutations; stub them so the
// page renders without a QueryClientProvider.
vi.mock('../hooks/useWorkspaceLogo', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useWorkspaceLogo')>(
    '../hooks/useWorkspaceLogo',
  );
  return {
    ...actual,
    useUploadWorkspaceLogo: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useDeleteWorkspaceLogo: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
});
// The resume-setup card reads the onboarding API; it has its own test.
vi.mock('@/features/onboarding/ResumeSetupCard', () => ({ ResumeSetupCard: () => null }));
// EnterpriseBadge reads the edition — community so the upsell badge renders.
vi.mock('@/hooks/useEdition', () => ({
  useEdition: vi.fn(() => ({ edition: 'community', isLoading: false })),
}));

// Reset to the default fixture before each test; a test may mutate `mockState.ws`
// afterward to exercise a different loaded state.
beforeEach(() => {
  mockState.ws = { ...WS };
  mockState.isLoading = false;
  mockState.isError = false;
  mockState.error = undefined;
  mockState.refetch.mockReset();
  mockState.mutateAsync.mockReset();
  mockState.dirtyForm = null;
});

// A <Link> to the danger page needs a Router context.
function renderPage() {
  return render(
    <MemoryRouter>
      <WorkspaceGeneralPage />
    </MemoryRouter>,
  );
}

describe('WorkspaceGeneralPage — audit log is OSS, not an Enterprise upsell (#4380)', () => {
  it('links "View audit log" to the docs instead of a disabled Enterprise button', () => {
    renderPage();
    // The OSS API already records workspace settings changes in the
    // operational audit log (ADR-0157) — this is a real, enabled link out to
    // the reference docs, not a disabled Enterprise upsell button.
    const historyLink = screen.getByRole('link', { name: /View audit log/i });
    expect(historyLink).not.toHaveAttribute('disabled');
    expect(historyLink).toHaveAttribute(
      'href',
      expect.stringContaining('administration/audit-log'),
    );
    expect(historyLink).toHaveAttribute('target', '_blank');
    // No Enterprise badge next to it — the capability it links to is OSS.
    expect(
      within(historyLink.parentElement as HTMLElement).queryByRole('link', {
        name: /Available in TruePPM Enterprise/i,
      }),
    ).toBeNull();
    expect(
      screen.queryByText(/Workspace change history is available in TruePPM Enterprise/i),
    ).toBeNull();
  });

  it('wires the logo Upload control and keeps the deferred calendar stub disabled', () => {
    renderPage();
    // Logo is wired now (#969): with no logo set the picker reads "Upload" and is
    // enabled. The holiday-calendar stub stays disabled (deferred to #906).
    const upload = screen.getByRole('button', { name: 'Upload' });
    expect(upload).toBeEnabled();
    const addCalendar = screen.getByRole('button', { name: '+ Add calendar' });
    expect(addCalendar).toBeDisabled();
    expect(addCalendar).toHaveAttribute('title', expect.stringContaining('#906'));
  });

  it('points the danger zone at the in-page Archive / Delete section (#641 wired, #1248 anchored)', () => {
    renderPage();
    const link = screen.getByRole('link', { name: /Go to Archive \/ Delete/i });
    // Danger is now an anchored section on the consolidated settings page
    // (ADR-0146), so it deep-links to the #danger anchor rather than a route.
    expect(link.getAttribute('href')).toContain('#danger');
    // The old "in progress (#641)" stub and its disabled buttons are gone.
    expect(screen.queryByRole('button', { name: 'Export all data' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete workspace…' })).not.toBeInTheDocument();
  });

  it('keeps the wired controls (workspace name input) interactive', () => {
    renderPage();
    expect(screen.getByDisplayValue('TrueScope')).toBeEnabled();
  });

  it('names the workspace-name field for assistive tech (issue 2199)', () => {
    renderPage();
    // FieldRow's visible label is a plain <div>, so the input needs its own name.
    expect(screen.getByRole('textbox', { name: 'Workspace name' })).toBeInTheDocument();
  });

  it('derives the toggle word from state so it never contradicts the switch (#978)', async () => {
    const user = userEvent.setup();
    renderPage();
    const publicSharing = screen.getByRole('switch', { name: 'Allow public link sharing' });
    // Off (fixture default): reads "Disabled", no stray "Enabled" on the page.
    expect(publicSharing).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByText('Enabled')).not.toBeInTheDocument();
    // Turning it on flips the visible word with the switch — no green "Disabled".
    await user.click(publicSharing);
    expect(publicSharing).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Enabled')).toBeInTheDocument();
  });
});

// ----- Forecast history (ADR-0144, #1232) ------------------------------------

describe('WorkspaceGeneralPage — forecast history', () => {
  it('renders the forecast-history group seeded from the workspace settings', () => {
    renderPage();
    expect(
      screen.getByRole('heading', { name: /forecast history/i, level: 3 }),
    ).toBeInTheDocument();
    // The workspace root is non-null: a plain switch, number input, and select.
    expect(screen.getByRole('switch', { name: 'Keep Monte Carlo run history' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('spinbutton', { name: 'Run history limit' })).toHaveValue(100);
    expect(screen.getByRole('combobox', { name: 'Run attribution visible to' })).toHaveValue(
      'admin_owner',
    );
  });

  it('renders the duration-change policy select seeded from the workspace settings', () => {
    renderPage();
    const select = screen.getByRole('combobox', { name: /Duration change to percent complete/i });
    expect(select).toHaveValue('prorate');
    // The shared option labels come from durationChangePolicy.ts.
    expect(
      within(select).getByRole('option', { name: 'Prorate automatically' }),
    ).toBeInTheDocument();
  });

  it('omits the duration-change Enforce policy in community (rule 231 / #4398)', () => {
    renderPage();
    expect(screen.queryByRole('radio', { name: /Force this policy everywhere/i })).toBeNull();
    expect(
      screen.getByRole('radio', {
        name: /Programs and projects can choose their own policy\./i,
      }),
    ).toBeChecked();
  });

  it('clamps the retention input to the 500 hard cap', async () => {
    const user = userEvent.setup();
    renderPage();
    const cap = screen.getByRole('spinbutton', { name: 'Run history limit' });
    await user.clear(cap);
    await user.type(cap, '9999');
    expect(cap).toHaveValue(500);
  });

  it('omits the forecast-history Lock policy in community (rule 231 / #4398)', () => {
    renderPage();
    expect(screen.queryByRole('radio', { name: /Lock workspace-wide/i })).toBeNull();
    expect(screen.getByRole('radio', { name: /May override these settings/i })).toBeChecked();
  });

  it('omits the iteration-terminology Enforce radio in community (rule 231 / #4398)', () => {
    renderPage();
    expect(screen.queryByRole('radio', { name: /Enforce workspace-wide/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /Available in TruePPM Enterprise/i })).toBeNull();
  });
});

// ----- Display-value fixes (#2013) -------------------------------------------

describe('WorkspaceGeneralPage — display fixes (#2013)', () => {
  it('shows the subdomain row for a hosted workspace that has one', () => {
    mockState.ws = { ...WS, subdomain: 'truescope' };
    renderPage();
    expect(screen.getByText('Subdomain')).toBeInTheDocument();
    expect(screen.getByText('truescope')).toBeInTheDocument();
  });

  it('hides the subdomain row on a self-hosted install with no subdomain', () => {
    // A bare `https://.trueppm.app` is meaningless on self-host — the whole row
    // is suppressed rather than rendered empty.
    mockState.ws = { ...WS, subdomain: '' };
    renderPage();
    expect(screen.queryByText('Subdomain')).not.toBeInTheDocument();
    expect(screen.queryByText('.trueppm.app')).not.toBeInTheDocument();
  });

  it('does not fabricate a static guest count on the Allow guests toggle', () => {
    renderPage();
    // The old hardcoded "3 guests currently in the workspace" hint was a lie —
    // there is no client-side count, so no count is shown.
    expect(screen.queryByText(/guests currently in the workspace/i)).not.toBeInTheDocument();
  });

  it('persists the lowercase token for Default project view, not the display label', () => {
    // The saved value must match the model token convention ("board"), not the
    // capitalized option label. A stored capitalized value still selects.
    mockState.ws = { ...WS, defaultProjectView: 'Board' };
    renderPage();
    const select = screen.getByRole('combobox', { name: 'Default project view' });
    expect(select).toHaveValue('board');
    expect(within(select).getByRole('option', { name: 'Board' })).toHaveValue('board');
    // Label follows VIEW_TAB_META ("Dashboard", ADR-0942 §7); the stored VALUE is still
    // the lowercase `overview` route token (#2013).
    expect(within(select).getByRole('option', { name: 'Dashboard' })).toHaveValue('overview');
  });
});

describe('WorkspaceGeneralPage — public-sharing override policy (#2014)', () => {
  it('checks "May narrow or widen" when the stored policy is suggest', () => {
    mockState.ws = { ...WS, publicSharingOverridePolicy: 'suggest' };
    renderPage();
    const mayOverride = screen.getByRole('radio', { name: /May narrow or widen this default/i });
    expect(mayOverride).toBeChecked();
  });

  it('treats a stored `inherit` as "may override" (OSS honors inherit≡suggest)', () => {
    mockState.ws = { ...WS, publicSharingOverridePolicy: 'inherit' };
    renderPage();
    expect(screen.getByRole('radio', { name: /May narrow or widen this default/i })).toBeChecked();
  });

  it('omits the sharing Enforce radio in community (rule 231 / #4398)', () => {
    renderPage();
    expect(screen.queryByRole('radio', { name: /Enforce sharing workspace-wide/i })).toBeNull();
  });
});

describe('WorkspaceGeneralPage — a stored ENFORCE with no Enforce option (#4398)', () => {
  const ALL_ENFORCE = {
    iterationLabelOverridePolicy: 'enforce',
    publicSharingOverridePolicy: 'enforce',
    taskDurationChangePercentOverridePolicy: 'enforce',
    mcHistoryOverridePolicy: 'enforce',
  } as const;
  const MAY_OVERRIDE = [
    /May override this default/i,
    /May narrow or widen this default/i,
    /Programs and projects can choose their own policy\./i,
    /May override these settings/i,
  ];

  afterEach(() => {
    vi.mocked(useEdition).mockReturnValue({ edition: 'community', isLoading: false });
  });

  it('shows the effective SUGGEST as selected in community, never an empty group', () => {
    mockState.ws = { ...WS, ...ALL_ENFORCE };
    renderPage();
    for (const name of MAY_OVERRIDE) {
      expect(screen.getByRole('radio', { name })).toBeChecked();
    }
  });

  it('does not claim "may override" in enterprise, where ENFORCE is real', () => {
    vi.mocked(useEdition).mockReturnValue({ edition: 'enterprise', isLoading: false });
    mockState.ws = { ...WS, ...ALL_ENFORCE };
    renderPage();
    for (const name of MAY_OVERRIDE) {
      expect(screen.getByRole('radio', { name })).not.toBeChecked();
    }
  });
});

// ----- Contextual help (web-rule 263 / #2266) --------------------------------

describe('WorkspaceGeneralPage — contextual help', () => {
  it('renders a FieldHelp ⓘ trigger on jargon/policy fields but not self-evident ones', () => {
    renderPage();
    // Jargon/policy/cascade fields get the ⓘ affordance…
    expect(
      screen.getByRole('button', { name: 'About the Default timezone options' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'About the Public sharing options' }),
    ).toBeInTheDocument();
    // …but self-evident fields (workspace name) keep only their plain inline hint.
    expect(
      screen.queryByRole('button', { name: 'About the Workspace name options' }),
    ).not.toBeInTheDocument();
  });

  it('says the default timezone anchors quiet hours for projects with none of their own (#3377)', () => {
    renderPage();
    // Workspace.timezone is now the quiet-hours fallback for a project that sets
    // no timezone of its own (#3377) — the #3376 "stored but unread" claim no
    // longer holds. Pair the new sentence with the absence of both stale claims —
    // appending a correction beside an over-claim is not a fix.
    expect(
      screen.getByText(
        /Anchors quiet hours for any project that sets no timezone of its own, and decides its “today”/i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Saved here, but nothing reads it/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Used for due dates and Gantt rendering/i)).not.toBeInTheDocument();
  });
});

// ----- Failed GET must not read as a stuck loading state (#2656) -------------
//
// Prior to this fix the page destructured only `isLoading` from
// `useWorkspaceSettings()`, so a failed GET (`isLoading: false`, `data`
// undefined) fell through to the `!ws` branch and pulsed the loading skeleton
// forever — indistinguishable from a slow request. #2051's HTTP timeout makes a
// stalled request fail faster, but does nothing unless the failure is read.
describe('WorkspaceGeneralPage — failed GET (#2656)', () => {
  it('shows the loading skeleton while the query is in flight', () => {
    mockState.ws = undefined;
    mockState.isLoading = true;
    renderPage();
    expect(screen.queryByRole('textbox', { name: 'Workspace name' })).not.toBeInTheDocument();
    expect(screen.queryByText("Couldn't load workspace settings.")).not.toBeInTheDocument();
  });

  it('renders a retry-capable error state instead of hanging on the skeleton when the GET fails', async () => {
    const user = userEvent.setup();
    mockState.ws = undefined;
    mockState.isLoading = false;
    mockState.isError = true;
    renderPage();

    expect(screen.getByText("Couldn't load workspace settings.")).toBeInTheDocument();
    // The section keeps its heading (and therefore its accessible region name)
    // even on error — matching the WorkspaceSsoPage error-branch convention.
    expect(screen.getByRole('heading', { name: 'General' })).toBeInTheDocument();
    // Not the skeleton and not the form — the failure must be unambiguous.
    expect(screen.queryByRole('textbox', { name: 'Workspace name' })).not.toBeInTheDocument();

    const retry = screen.getByRole('button', { name: 'Retry' });
    await user.click(retry);
    expect(mockState.refetch).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceGeneralPage — a 403 on the settings GET (#3874)', () => {
  it('says access is denied and offers no Retry', () => {
    mockState.ws = undefined;
    mockState.isLoading = false;
    mockState.isError = true;
    mockState.error = axiosRefusal(403, {});
    renderPage();
    expect(screen.getByText(/don't have access/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });
});

describe('WorkspaceGeneralPage — settings that persist but nothing reads (#3234)', () => {
  // Three fields on this page save, round-trip, and are read by no code: `work_week`
  // (zero consumers in packages/scheduler, packages/wasm-scheduler, or the CPM path —
  // working days come from Calendar.working_days), `default_project_view` (nothing
  // seeds Project.default_view from it), and the day half of the fiscal-year anchor
  // (GanttScaleData computes quarters from the month alone).
  //
  // A control that saves and changes nothing is indistinguishable from one that
  // works, so the copy is the only signal a user gets. These assertions pin the
  // *disclosure*, not the wording: they fail if someone restores a behavioral claim
  // without also wiring the field, which is the regression that produced the issue.

  it('does not claim the work week drives the scheduler', () => {
    renderPage();
    const hint = screen.getByText(/set working days on a calendar/i);
    expect(hint).toBeInTheDocument();
    expect(
      screen.queryByText(/non-working days are skipped by the scheduler/i),
    ).not.toBeInTheDocument();
  });

  it('does not claim the default project view decides where a member lands', () => {
    renderPage();
    expect(screen.getByText(/projects currently open on the Schedule/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/where members land when they open a project/i),
    ).not.toBeInTheDocument();
  });

  it('scopes the fiscal-year claim to the month, which is the half that is wired', () => {
    renderPage();
    // The month genuinely drives quarter labels (GanttScaleData.fiscalQuarter), so the
    // hint must keep saying so — this is not a blanket "nothing works" disclaimer.
    const hint = screen.getByText(/The month sets how quarters are labeled/i);
    expect(hint).toBeInTheDocument();
    expect(hint).toHaveTextContent(/day is stored but not used to place a quarter boundary/i);
  });

  it('states the inert behavior inside the Work week help popover too', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Work week/i }));
    const popover = await screen.findByRole('dialog');
    expect(popover).toHaveTextContent(/does not schedule against it yet/i);
    // The popover must route to the section that lists the unwired settings, not to
    // the working-calendars page it used to point at — that page documents the
    // mechanism that DOES work, so landing there confirms the wrong thing.
    expect(within(popover).getByRole('link', { name: /Learn more/i })).toHaveAttribute(
      'href',
      expect.stringContaining('#settings-that-are-stored-but-not-yet-read'),
    );
  });
});

describe('WorkspaceGeneralPage — near-critical threshold (#4892)', () => {
  function field() {
    return screen.getByRole('spinbutton', { name: 'Near-critical threshold in working days' });
  }

  it('lets the field be cleared without snapping to a number, and errors on blur', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(field()).toHaveValue(10);
    await user.clear(field());
    expect(field()).toHaveValue(null);
    // The error shows as soon as the value is invalid, not only after blur.
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number from 1 to 260.');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    // The save bar stays armed for the rest of the page; save just refuses.
    expect(mockState.dirtyForm?.apiReady).toBe(true);
    expect(mockState.dirtyForm?.dirty).toBe(true);
    await act(async () => {
      await mockState.dirtyForm?.onSave();
    });
    expect(mockState.mutateAsync).not.toHaveBeenCalled();
  });

  it('keeps other fields saveable-looking while the threshold is invalid and sends no PATCH', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.clear(field());
    await user.type(screen.getByRole('textbox', { name: 'Workspace name' }), ' X');
    expect(mockState.dirtyForm?.apiReady).toBe(true);
    expect(mockState.dirtyForm?.dirty).toBe(true);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await act(async () => {
      await mockState.dirtyForm?.onSave();
    });
    expect(mockState.mutateAsync).not.toHaveBeenCalled();
  });

  it('is clean after saving a padded or zero-prefixed value', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.clear(field());
    await user.type(field(), '010');
    await act(async () => {
      await mockState.dirtyForm?.onSave();
    });
    expect(mockState.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ nearCriticalThresholdDays: 10 }),
    );
    expect(mockState.dirtyForm?.dirty).toBe(false);
  });

  it('never clamps an out-of-range entry: it stays as typed and is refused', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.clear(field());
    await user.type(field(), '261');
    await user.tab();
    expect(field()).toHaveValue(261);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number from 1 to 260.');
    await act(async () => {
      await mockState.dirtyForm?.onSave();
    });
    expect(mockState.mutateAsync).not.toHaveBeenCalled();
  });

  it('saves a valid threshold as nearCriticalThresholdDays', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.clear(field());
    await user.type(field(), '15');
    await user.tab();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mockState.dirtyForm?.apiReady).toBe(true);
    await act(async () => {
      await mockState.dirtyForm?.onSave();
    });
    expect(mockState.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ nearCriticalThresholdDays: 15 }),
    );
  });
});

describe('Guest access toggle state with a count (#5102)', () => {
  // Page is still mounted here; flag subscribers update inside act (#3443).
  afterEach(() => act(() => setFeatureFlag('shell_v2', false)));

  it('under shell_v2 writes the state with the saved guest count', () => {
    setFeatureFlag('shell_v2', true);
    mockState.ws = { ...WS, allowGuests: true, guestCount: 3 };
    renderPage();
    expect(screen.getByRole('switch', { name: 'Allow guest access' })).toHaveTextContent(
      'Enabled - 3 guests',
    );
  });

  it('singularizes one guest and stays bare when the server sends no count', () => {
    setFeatureFlag('shell_v2', true);
    mockState.ws = { ...WS, allowGuests: true, guestCount: 1 };
    const { unmount } = renderPage();
    expect(screen.getByRole('switch', { name: 'Allow guest access' })).toHaveTextContent(
      'Enabled - 1 guest',
    );
    unmount();
    mockState.ws = { ...WS, allowGuests: true, guestCount: undefined };
    renderPage();
    expect(screen.getByRole('switch', { name: 'Allow guest access' })).toHaveTextContent(
      /^Enabled$/,
    );
  });

  it('flag off keeps the v1 label', () => {
    mockState.ws = { ...WS, allowGuests: true, guestCount: 3 };
    renderPage();
    expect(screen.getByRole('switch', { name: 'Allow guest access' })).toHaveTextContent(
      /^Enabled$/,
    );
  });
});
