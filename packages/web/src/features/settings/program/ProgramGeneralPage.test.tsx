import { render, screen, act, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProgramGeneralPage } from './ProgramGeneralPage';
import { useSettingsSaveStore } from '../hooks/useSettingsSaveStore';
import type { ProgramExportJob } from '../hooks/useProgramExport';
import type { Program } from '@/api/types';
import { ROLE_VIEWER } from '@/lib/roles';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const useProgram = vi.fn();
const mutateAsync = vi.fn();

vi.mock('@/hooks/useProgram', () => ({
  useProgram: () => useProgram() as { data: Program | undefined },
}));

vi.mock('@/hooks/useProgramMutations', () => ({
  useUpdateProgram: () => ({ mutateAsync }),
}));

// The methodology picker reads the workspace override policy (ADR-0107). SUGGEST
// keeps the picker editable (the default OSS behavior); a separate test exercises
// the INHERIT lock.
const useWorkspaceSettings = vi.fn(() => ({
  data: { methodologyOverridePolicy: 'suggest' },
}));
vi.mock('../hooks/useWorkspaceSettings', () => ({
  useWorkspaceSettings: () => useWorkspaceSettings(),
}));

// The post-save align offer (#3293) partitions the program's projects client-side.
// Stub the list hook so the offer's own network read never fires here; its states are
// covered exhaustively in MethodologyAlignOffer.test.tsx.
const useProgramProjects = vi.fn();
vi.mock('@/hooks/useProgramProjects', () => ({
  useProgramProjects: () => useProgramProjects() as unknown,
}));

// The lead MemberPicker fetches the program roster; stub it so the test makes no
// network call. The resting lead row renders from the record's lead_detail, so an
// empty roster is fine here (the picker behavior itself is covered by
// EntitySelectCombobox.test.tsx).
vi.mock('@/features/programs/hooks/useProgramMembers', () => ({
  useProgramMembers: () => ({ data: [], isLoading: false }),
}));

// --- Export controls -------------------------------------------------------
// Both export cards are driven by network hooks. Swap the hooks for plain
// scriptable objects so each lifecycle state (idle / queuing / building /
// ready / failed) is reachable without a server or a polling clock. The
// factories read the state objects lazily (inside the returned closures), which
// is what keeps them out of the vi.mock hoisting TDZ.

const seedMutate = vi.fn<(input: { programId: string; code?: string | null }) => void>();
const exportSeedState = { mutate: seedMutate, isPending: false, isError: false };
vi.mock('@/hooks/useProgramSeedIo', async (orig) => {
  const actual = await orig<typeof import('@/hooks/useProgramSeedIo')>();
  return { ...actual, useExportProgramSeed: () => exportSeedState };
});

const startMutate =
  vi.fn<(vars: unknown, opts?: { onSuccess?: (job: ProgramExportJob) => void }) => void>();
const startState: { mutate: typeof startMutate; isPending: boolean; error: unknown } = {
  mutate: startMutate,
  isPending: false,
  error: null,
};
const jobState: { data: ProgramExportJob | undefined } = { data: undefined };
const downloadMock =
  vi.fn<(programId: string, job: ProgramExportJob, code?: string | null) => Promise<void>>();

vi.mock('../hooks/useProgramExport', async (orig) => {
  const actual = await orig<typeof import('../hooks/useProgramExport')>();
  return {
    ...actual,
    useStartProgramExport: () => startState,
    // Mirrors the real hook's `enabled: jobId != null` gate — no job is polled
    // until the queue mutation reports one.
    useProgramExportJob: (_programId: string, jobId: string | null) => ({
      data: jobId ? jobState.data : undefined,
    }),
    downloadProgramExport: (programId: string, job: ProgramExportJob, code?: string | null) =>
      downloadMock(programId, job, code),
  };
});

function makeJob(over: Partial<ProgramExportJob> = {}): ProgramExportJob {
  return {
    id: 'job-1',
    status: 'pending',
    fileSize: null,
    errorDetail: '',
    expiresAt: null,
    createdAt: '2026-05-18T00:00:00Z',
    startedAt: null,
    completedAt: null,
    downloadUrl: null,
    encryptionMode: 'none',
    ...over,
  };
}

function makeProgram(overrides: Partial<Program> = {}): Program {
  return {
    id: 'p-1',
    server_version: 1,
    is_pinned: false,
    name: 'Phase 2 Modernization',
    description: 'Q3 platform rebuild',
    code: 'PH2',
    calendar: null,
    methodology: 'HYBRID',
    effective_methodology: 'HYBRID',
    inherited_methodology: 'HYBRID',
    iteration_label: null,
    inherited_iteration_label: 'Sprint',
    public_sharing: null,
    allow_guests: null,
    effective_public_sharing: false,
    effective_allow_guests: true,
    inherited_public_sharing: false,
    inherited_allow_guests: true,
    mc_history_enabled: null,
    mc_history_retention_cap: null,
    mc_history_attribution_audience: null,
    effective_mc_history_enabled: true,
    effective_mc_history_retention_cap: 100,
    effective_mc_history_attribution_audience: 'admin_owner',
    inherited_mc_history_enabled: true,
    inherited_mc_history_retention_cap: 100,
    inherited_mc_history_attribution_audience: 'admin_owner',
    task_duration_change_percent_policy: null,
    effective_task_duration_change_percent_policy: 'keep',
    inherited_task_duration_change_percent_policy: 'keep',
    near_critical_threshold_days: null,
    effective_near_critical_threshold_days: 10,
    inherited_near_critical_threshold_days: 10,
    estimation_scale: null,
    effective_estimation_scale: 'fibonacci',
    inherited_estimation_scale: 'fibonacci',
    sprint_picker_ready_only_default: null,
    effective_sprint_picker_ready_only_default: true,
    inherited_sprint_picker_ready_only_default: true,
    attachments_enabled: null,
    allowed_attachment_types: null,
    effective_attachments_enabled: true,
    effective_allowed_attachment_types: ['application/pdf'],
    inherited_attachments_enabled: true,
    inherited_allowed_attachment_types: ['application/pdf'],
    mcp_enabled: null,
    effective_mcp_enabled: true,
    inherited_mcp_enabled: true,
    risk_slip_propagation: 'warn',
    risk_escalation_days: 3,
    rollup_enabled_kpis: [],
    rollup_aggregation_policy: 'worst',
    health: 'AUTO',
    target_date: null,
    visibility: 'WORKSPACE',
    color: null,
    lead: 1,
    lead_detail: { id: 1, username: 'anika.k', email: 'anika@example.com' },
    created_by: 1,
    created_at: '2026-05-18T00:00:00Z',
    updated_at: '2026-05-18T00:00:00Z',
    my_role: 400,
    my_role_label: 'Program Admin',
    project_count: 3,
    member_count: 5,
    is_sample: false,
    sample_anchor_date: null,
    sample_days_stale: null,
    is_closed: false,
    closed_at: null,
    closed_by: null,
    ...overrides,
  };
}

// The line's own states are covered with the component and the hook. "Unknown" renders
// nothing, so a test that does not set an answer sees the page without the line.
const useMethodologyProvenance = vi.fn();
vi.mock('../hooks/useMethodologyProvenance', () => ({
  useMethodologyProvenance: (path: string | undefined, value: string | undefined) =>
    (useMethodologyProvenance(path, value) as unknown) ?? { status: 'unknown' },
}));

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/programs/p-1/settings/general']}>
        <Routes>
          <Route path="/programs/:programId/settings/general" element={<ProgramGeneralPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/**
 * The same page mounted outside the `/programs/:programId/…` tree, so
 * `useParams()` yields no program id — the shape every "guard" branch on the
 * page keys off.
 */
function renderPageWithoutProgramId() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/settings/general']}>
        <Routes>
          <Route path="/settings/general" element={<ProgramGeneralPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ProgramGeneralPage (settings)', () => {
  beforeEach(() => {
    useProgram.mockReset();
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue(undefined);
    useWorkspaceSettings.mockReturnValue({
      data: { methodologyOverridePolicy: 'suggest' },
    });
    useProgramProjects.mockReturnValue({
      data: [
        { id: 'pr-1', name: 'Artemis IV', methodology: 'HYBRID' },
        { id: 'pr-2', name: 'Cascade Migration', methodology: 'AGILE' },
      ],
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    seedMutate.mockReset();
    exportSeedState.isPending = false;
    exportSeedState.isError = false;
    startMutate.mockReset();
    // The real mutation reports the queued job through onSuccess; the control
    // stores its id and starts polling.
    startMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.(makeJob()));
    startState.isPending = false;
    startState.error = null;
    jobState.data = undefined;
    downloadMock.mockReset();
    downloadMock.mockResolvedValue(undefined);
    // The settings save store is module-scoped; reset between tests so a prior
    // page mount cannot leak its registered handlers into the next test.
    useSettingsSaveStore.getState().reset();
  });

  it('seeds field values from the API response on first load', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.getByLabelText('Program name')).toHaveValue('Phase 2 Modernization');
    expect(screen.getByLabelText('Description')).toHaveValue('Q3 platform rebuild');
    expect(screen.getByLabelText('Program key')).toHaveValue('PH2');
    expect(screen.getByRole('button', { name: 'Auto', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Hybrid', checked: true })).toBeInTheDocument();
  });

  it('renders a FieldHelp ⓘ on jargon/policy/cascade fields whose popover deep-links to the docs (#2266)', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    // The ⓘ trigger is a button named "About the {label} options" (FieldHelp,
    // web-rule 263). Self-evident fields (name, code, description) get no ⓘ.
    expect(
      screen.getByRole('button', { name: /About the Methodology options/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /About the Estimation scale options/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /About the Allow guests options/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /About the Program name options/i })).toBeNull();

    // Opening Methodology's help shows a non-modal dialog with a "Learn more →"
    // link pointing at the methodology-preset docs page (web-rule 212).
    await user.click(screen.getByRole('button', { name: /About the Methodology options/i }));
    const dialog = screen.getByRole('dialog', { name: /Methodology/i });
    const learnMore = within(dialog).getByRole('link', { name: /Learn more/i });
    expect(learnMore).toHaveAttribute(
      'href',
      expect.stringContaining('features/methodology-preset/'),
    );
  });

  it('hides the FieldHelp ⓘ for read-only viewers rather than rendering a disabled one (#2266)', () => {
    // The whole form sits in `<ReadOnlyFieldset disabled={!canEdit}>` (#1084), whose
    // `<fieldset disabled>` would disable the ⓘ trigger <button> — a dead, dimmed
    // affordance (ux-review §8 / web-rule 122). Below Admin we render no trigger;
    // the always-visible inline hint still explains the field.
    useProgram.mockReturnValue({
      data: makeProgram({ my_role: ROLE_VIEWER, my_role_label: 'Viewer' }),
    });
    renderPage();
    expect(screen.queryByRole('button', { name: /About the Methodology options/i })).toBeNull();
    // The inline hint the control describes by is unaffected (it is a <div>, not a
    // form control) — read-only users still get the plain-language explanation.
    expect(
      screen.getByText(/New projects created in this program start with this methodology/i),
    ).toBeInTheDocument();
  });

  // #3293 — methodology is NOT-NULL at every scope, so a program's value never
  // flows down to a project that already exists. The hint used to claim it did
  // ("Default methodology for projects in this program — unless a project sets
  // its own"), a condition that is never false.
  it('does not claim the program methodology flows down to existing projects (#3293)', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const hint = screen.getByText(
      /New projects created in this program start with this methodology/i,
    );
    expect(hint).toHaveTextContent(/Existing projects keep their own/i);
    expect(
      screen.queryByText(/unless a project sets its own\. Inherits the workspace default/i),
    ).toBeNull();
  });

  // The hint IS the fix for #3293, so adjacent text is not enough — a screen
  // reader on the radiogroup must reach it. FieldRow generates the id; the row
  // has to take it through the render prop and point at it (ux-review, #3293).
  it('associates the methodology hint with the radiogroup via aria-describedby', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const group = screen.getByRole('radiogroup', { name: 'Methodology' });
    const describedBy = group.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const hint = document.getElementById(describedBy as string);
    expect(hint).not.toBeNull();
    expect(hint).toHaveTextContent(/New projects created in this program start with this/i);
  });

  it('describes the disabled control with this program’s own saved value under a lock (#3297)', () => {
    useWorkspaceSettings.mockReturnValue({ data: { methodologyOverridePolicy: 'inherit' } });
    useProgram.mockReturnValue({
      data: makeProgram({ methodology: 'HYBRID', effective_methodology: 'WATERFALL' }),
    });
    useMethodologyProvenance.mockReturnValue({
      status: 'changed',
      setAt: '2026-08-12T12:00:00Z',
      setBy: 'K. Hair',
    });
    renderPage();
    const group = screen.getByRole('radiogroup', { name: 'Methodology' });
    expect(group).toHaveAccessibleDescription(
      /Set to Hybrid by K\. Hair on .* · applies to new projects only/,
    );
    expect(screen.getByRole('radio', { name: 'Hybrid' })).toBeDisabled();
    expect(useMethodologyProvenance).toHaveBeenCalledWith('/programs/p-1', 'HYBRID');
    useMethodologyProvenance.mockReset();
  });

  // #2549: ProgramViewSet.update/partial_update is gated by IsProgramNotClosed,
  // so an Admin on a closed program must not see a live, saveable form.
  it('renders the whole form read-only for an Admin on a closed program, and says why', () => {
    useProgram.mockReturnValue({ data: makeProgram({ is_closed: true }) });
    renderPage();

    expect(screen.getByLabelText('Program name')).toBeDisabled();
    const notice = screen.getByTitle(
      'This program is closed and cannot be modified. Reopen it first.',
    );
    expect(notice).toHaveTextContent(/Read-only — program closed/i);
  });

  it('renders an editable visibility control with honest scope copy (ADR-1434)', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    const radios = screen
      .getAllByRole('radio')
      .filter((el) => (el as HTMLInputElement).name === 'program-visibility');
    expect(radios).toHaveLength(2);
    radios.forEach((radio) => expect(radio).toBeEnabled());

    const privateRadio = radios.find((el) => (el as HTMLInputElement).value === 'PRIVATE');
    fireEvent.click(privateRadio as HTMLElement);
    expect(privateRadio).toBeChecked();

    expect(screen.queryByText(/membership-scoped for all programs/i)).not.toBeInTheDocument();
    expect(screen.getByText(/projects and rollups stay members-only/i)).toBeInTheDocument();
  });

  it('renders the duration-change policy control inheriting the workspace default', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const group = screen.getByRole('radiogroup', { name: 'Duration change percent policy' });
    expect(group).toBeInTheDocument();
    // Fixture override is null → inheriting; the inherited value ('keep') surfaces
    // via the "Inherit (Keep entered %)" chip.
    expect(within(group).getByText(/Keep entered %/)).toBeInTheDocument();
  });

  it('re-seeds the form when the program in the route changes (no remount)', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Fresh element each call so React re-renders (identical references bail
    // out); same queryClient + matching types preserve the page instance —
    // a route param change without a remount.
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/programs/p-1/settings/general']}>
          <Routes>
            <Route path="/programs/:programId/settings/general" element={<ProgramGeneralPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(tree());
    expect(screen.getByLabelText('Program name')).toHaveValue('Phase 2 Modernization');

    // Switch programs — same component instance, no remount. The one-shot seed
    // guard regression (#750) would strand 'Phase 2 Modernization' here.
    useProgram.mockReturnValue({
      data: makeProgram({ id: 'p-2', name: 'Apollo Program', code: 'APOLLO' }),
    });
    rerender(tree());

    expect(screen.getByLabelText('Program name')).toHaveValue('Apollo Program');
    expect(screen.getByLabelText('Program key')).toHaveValue('APOLLO');
  });

  it('renders the lead username + initials when lead_detail is present', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.getByText('anika.k')).toBeInTheDocument();
    // "anika.k" splits on "." → ["anika", "k"] → "AK"
    expect(screen.getByText('AK')).toBeInTheDocument();
  });

  it('renders the Unassigned placeholder + an enabled Assign trigger when lead is null (#966)', () => {
    useProgram.mockReturnValue({
      data: makeProgram({ lead: null, lead_detail: null }),
    });
    renderPage();
    expect(screen.getByText(/Unassigned/i)).toBeInTheDocument();
    // The picker is wired now — the trigger is enabled, not a #966 stub.
    expect(screen.getByRole('button', { name: 'Assign program lead' })).toBeEnabled();
  });

  it('opens the member picker from the lead Change trigger (#966)', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const change = screen.getByRole('button', { name: 'Change program lead' });
    expect(change).toBeEnabled();
    await user.click(change);
    expect(screen.getByRole('listbox', { name: 'Select program lead' })).toBeInTheDocument();
  });

  it('labels the lead FK "Program lead", never the ordinal-300 role name (#3513)', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    // The server's program-scoped label for ordinal 300 is "Program Manager"
    // (`_PROGRAM_ROLE_LABELS`), which is what the role badge on Members/Access
    // shows. This row is a display FK that grants nothing, so it must not reuse
    // that phrase — on the row label or on the picker's accessible name.
    // Scoped to the row, not the page: a legitimate mention of the ordinal-300
    // role elsewhere on General must not red this test.
    const label = screen.getByText('Program lead');
    const row = label.closest('div.grid');
    expect(row).not.toBeNull();
    expect(row!).not.toHaveTextContent(/program manager/i);
    expect(row!).toHaveTextContent('grants no access');
    expect(screen.getByRole('button', { name: 'Change program lead' })).toBeInTheDocument();
  });

  it('associates the Program lead hint with the picker trigger (web-rule 269, #3513)', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    // The hint is an adjacent <div> with no implicit association — without the
    // FieldRow render-prop wiring the trigger announces hint-less (WCAG 1.3.1).
    const row = screen.getByText('Program lead').closest('div.grid');
    const trigger = row!.querySelector('button[aria-haspopup="listbox"]');
    expect(trigger).not.toBeNull();
    const describedBy = trigger!.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent('grants no access');
  });

  it('publishes apiReady=true and dirty=false to the settings save store once seeded', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const state = useSettingsSaveStore.getState();
    expect(state.apiReady).toBe(true);
    expect(state.dirty).toBe(false);
    const entry = Object.values(state.sections)[0];
    expect(entry?.onSave).toBeTypeOf('function');
    expect(entry?.onReset).toBeTypeOf('function');
  });

  it('save handler PATCHes the consolidated patch payload', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    const nameInput = screen.getByLabelText('Program name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Phase 2 Rebuilt');

    // Flip health from Auto → Critical.
    await user.click(screen.getByRole('button', { name: 'Critical' }));

    // Trigger the save by calling the store's triggerSave directly, matching
    // what SettingsShell does on save-bar click or Ctrl/Cmd+S.
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith({
      programId: 'p-1',
      patch: {
        name: 'Phase 2 Rebuilt',
        description: 'Q3 platform rebuild',
        code: 'PH2',
        health: 'CRITICAL',
        target_date: null,
        methodology: 'HYBRID',
        iteration_label: null,
        public_sharing: null,
        allow_guests: null,
        visibility: 'WORKSPACE',
        color: null,
        lead: 1,
        mc_history_enabled: null,
        mc_history_retention_cap: null,
        near_critical_threshold_days: null,
        mc_history_attribution_audience: null,
        task_duration_change_percent_policy: null,
        estimation_scale: null,
        sprint_picker_ready_only_default: null,
      },
    });
  });

  it('moves focus to the key field on a server rejection of `code` (ADR-1237 UX §2)', async () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    const err = Object.assign(new Error('rejected'), {
      isAxiosError: true,
      response: { status: 400, data: { code: ['That key is already in use.'] } },
    });
    mutateAsync.mockRejectedValueOnce(err);
    renderPage();

    fireEvent.change(screen.getByLabelText('Program key'), { target: { value: 'taken' } });

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText('That key is already in use.')).toBeInTheDocument();
    expect(screen.getByLabelText('Program key')).toHaveFocus();
  });

  it('does not steal focus from another field on a rejection unrelated to `code`', async () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    const err = Object.assign(new Error('rejected'), {
      isAxiosError: true,
      response: { status: 400, data: { name: ['This field may not be blank.'] } },
    });
    mutateAsync.mockRejectedValueOnce(err);
    renderPage();

    const nameInput = screen.getByLabelText('Program name');
    fireEvent.change(nameInput, { target: { value: 'Renamed' } });
    nameInput.focus();

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(screen.getByLabelText('Program key')).not.toHaveFocus();
  });

  it('seeds, edits, and saves the target date as an ISO string (#560)', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram({ target_date: '2026-09-30' }) });
    renderPage();

    const input = screen.getByLabelText('Program target date');
    expect(input).toHaveValue('2026-09-30'); // seeded from the API
    expect(useSettingsSaveStore.getState().dirty).toBe(false);
    // The same date is echoed in the user's date-format preference (#3623).
    expect(screen.getByTestId('date-format-echo')).toHaveTextContent(/2026/);

    await user.clear(input);
    await user.type(input, '2026-12-31');
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as {
      programId: string;
      patch: { target_date: string | null };
    };
    expect(saved.programId).toBe('p-1');
    expect(saved.patch.target_date).toBe('2026-12-31');
  });

  it('normalizes a cleared target date to null on save (#560)', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram({ target_date: '2026-09-30' }) });
    renderPage();

    await user.clear(screen.getByLabelText('Program target date'));
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as {
      patch: { target_date: string | null };
    };
    expect(saved.patch.target_date).toBeNull();
  });

  it('selecting an accent swatch marks the form dirty and saves the chosen hex', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    // Seeded with no color → store starts clean.
    expect(useSettingsSaveStore.getState().dirty).toBe(false);

    await user.click(screen.getByRole('button', { name: /Accent color #0EA5E9/i }));
    expect(useSettingsSaveStore.getState().dirty).toBe(true);
    expect(screen.getByRole('button', { name: /Accent color #0EA5E9/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith({
      programId: 'p-1',
      patch: {
        name: 'Phase 2 Modernization',
        description: 'Q3 platform rebuild',
        code: 'PH2',
        health: 'AUTO',
        target_date: null,
        methodology: 'HYBRID',
        iteration_label: null,
        public_sharing: null,
        allow_guests: null,
        visibility: 'WORKSPACE',
        color: '#0EA5E9',
        lead: 1,
        mc_history_enabled: null,
        mc_history_retention_cap: null,
        near_critical_threshold_days: null,
        mc_history_attribution_audience: null,
        task_duration_change_percent_policy: null,
        estimation_scale: null,
        sprint_picker_ready_only_default: null,
      },
    });
  });

  it('clicking the active swatch clears the accent back to null', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram({ color: '#7C3AED' }) });
    renderPage();

    const swatch = screen.getByRole('button', { name: /Accent color #7C3AED/i });
    expect(swatch).toHaveAttribute('aria-pressed', 'true');

    // Toggle off via the swatch itself.
    await user.click(swatch);
    expect(swatch).toHaveAttribute('aria-pressed', 'false');
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    expect(mutateAsync).toHaveBeenCalledWith({
      programId: 'p-1',
      patch: {
        name: 'Phase 2 Modernization',
        description: 'Q3 platform rebuild',
        code: 'PH2',
        health: 'AUTO',
        target_date: null,
        methodology: 'HYBRID',
        iteration_label: null,
        public_sharing: null,
        allow_guests: null,
        visibility: 'WORKSPACE',
        color: null,
        lead: 1,
        mc_history_enabled: null,
        mc_history_retention_cap: null,
        near_critical_threshold_days: null,
        mc_history_attribution_audience: null,
        task_duration_change_percent_policy: null,
        estimation_scale: null,
        sprint_picker_ready_only_default: null,
      },
    });
  });

  it('discard reverts edited fields back to the seeded initial values', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    const nameInput = screen.getByLabelText('Program name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Should Be Discarded');
    await user.click(screen.getByRole('button', { name: 'At risk' }));

    expect(nameInput).toHaveValue('Should Be Discarded');
    expect(screen.getByRole('button', { name: 'At risk', pressed: true })).toBeInTheDocument();

    act(() => {
      useSettingsSaveStore.getState().triggerDiscard();
    });

    expect(nameInput).toHaveValue('Phase 2 Modernization');
    expect(screen.getByRole('button', { name: 'Auto', pressed: true })).toBeInTheDocument();
  });

  // ----- Role gating (#1084) -------------------------------------------------

  it('renders every field read-only for a sub-Admin (Member) my_role', () => {
    useProgram.mockReturnValue({ data: makeProgram({ my_role: 100 }) });
    renderPage();

    expect(screen.getByLabelText('Program name')).toBeDisabled();
    // Read-only key: plain text plus a copy-link button, not a disabled input
    // (ADR-1237 UX §2). The button stays operable — it sits outside the fieldset.
    expect(screen.queryByLabelText('Program key')).not.toBeInTheDocument();
    expect(screen.getByText('PH2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy program link' })).toBeEnabled();
    expect(screen.getByLabelText('Description')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Auto' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Hybrid' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Export to JSON/i })).toBeDisabled();
    // The manager picker drops its trigger entirely (rule 156 read-only render).
    expect(screen.queryByRole('button', { name: 'Change program lead' })).not.toBeInTheDocument();
  });

  it('keeps the form editable for an Admin my_role', () => {
    useProgram.mockReturnValue({ data: makeProgram({ my_role: 300 }) });
    renderPage();

    expect(screen.getByLabelText('Program name')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Change program lead' })).toBeEnabled();
  });

  // ----- Export parity naming + async bundle (#1958) -------------------------

  it('labels the sync seed card "Export program" (object-explicit naming)', () => {
    useProgram.mockReturnValue({ data: makeProgram({ my_role: 300 }) });
    renderPage();
    // The FieldRow label makes project-vs-program export unambiguous.
    expect(screen.getByText('Export program')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export to JSON/i })).toBeInTheDocument();
  });

  it('renders the async "Export program bundle" card', () => {
    useProgram.mockReturnValue({ data: makeProgram({ my_role: 300 }) });
    renderPage();
    expect(screen.getByText('Export program bundle')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export program bundle/i })).toBeInTheDocument();
  });

  // ----- Methodology cascade lock (ADR-0107, issue 955) ----------------------

  it('locks the methodology picker (but not other fields) under a workspace INHERIT policy', () => {
    // The program is an Admin (would normally edit), but the workspace requires
    // every program to inherit its default — so only the methodology picker is
    // read-only, and it shows the workspace-resolved value, not the program's
    // own stored override.
    useWorkspaceSettings.mockReturnValue({
      data: { methodologyOverridePolicy: 'inherit' },
    });
    useProgram.mockReturnValue({
      data: makeProgram({
        my_role: 300,
        methodology: 'AGILE',
        effective_methodology: 'WATERFALL',
      }),
    });
    renderPage();

    // Methodology radios are locked and reflect the workspace default (WATERFALL),
    // not the program's own AGILE override.
    expect(screen.getByRole('radio', { name: 'Waterfall' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Waterfall', checked: true })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Agile', checked: false })).toBeInTheDocument();
    // Other fields remain editable for the Admin.
    expect(screen.getByLabelText('Program name')).not.toBeDisabled();
  });

  it('shows the workspace-resolved default in the locked picker before the record loads', () => {
    // Under the INHERIT lock the picker shows `effective_methodology`; with no
    // record yet there is nothing to show, so it must fall back to the page's own
    // default rather than rendering an unchecked radiogroup.
    useWorkspaceSettings.mockReturnValue({
      data: { methodologyOverridePolicy: 'inherit' },
    });
    useProgram.mockReturnValue({ data: undefined });
    renderPage();

    expect(screen.getByRole('radio', { name: 'Hybrid', checked: true })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Hybrid' })).toBeDisabled();
  });

  // ----- Loading / partial records ------------------------------------------

  it('falls back to the shipped defaults for every inheritable field before the record loads', () => {
    useProgram.mockReturnValue({ data: undefined });
    renderPage();

    expect(screen.getByLabelText('Program name')).toHaveValue('');
    // No record → no role → the read-only indicators render, each showing the
    // value the program WOULD inherit rather than a blank.
    expect(
      screen.getByLabelText(/^Keep Monte Carlo run history: On, inherited from the workspace/),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/^Allow guest access: Off, inherited from the workspace/),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/^Allow public link sharing: Off, inherited from the workspace/),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/^Run history limit: 100, inherited from the workspace/),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/^Run attribution visible to: Admins & owners, inherited/),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/^Duration change percent policy: Keep entered %, inherited/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^Estimation scale: Fibonacci/)).toBeInTheDocument();
    // Iteration terminology inherits the shipped default term.
    expect(screen.getByText(/\(Sprint\)/)).toBeInTheDocument();

    // Nothing to save against yet, so the save bar must not arm.
    expect(useSettingsSaveStore.getState().apiReady).toBe(false);
  });

  it('seeds blank inputs for a program record that omits description and code', () => {
    // A sparse payload (older server, partial serializer) must render empty
    // inputs, not "undefined".
    useProgram.mockReturnValue({
      data: makeProgram({ description: undefined, code: undefined }),
    });
    renderPage();
    expect(screen.getByLabelText('Description')).toHaveValue('');
    expect(screen.getByLabelText('Program key')).toHaveValue('');
  });

  it('refuses every program-scoped action when the route carries no program id', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPageWithoutProgramId();

    // The synchronous seed export needs an id, so its control stays disabled…
    expect(screen.getByRole('button', { name: /Export to JSON/i })).toBeDisabled();
    // …and the async bundle card is not rendered at all.
    expect(
      screen.queryByRole('button', { name: /Export program bundle/i }),
    ).not.toBeInTheDocument();

    // A dirty form still refuses to PATCH — there is no program to PATCH.
    await user.type(screen.getByLabelText('Program name'), '!');
    expect(useSettingsSaveStore.getState().dirty).toBe(true);
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  // ----- Field edits reaching the patch -------------------------------------

  it('carries edited code and description into the save payload', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    const code = screen.getByLabelText('Program key');
    await user.clear(code);
    // Program keys are slugs: the field lowercases as typed (ADR-1237 UX §1).
    await user.type(code, 'APOLLO');
    const description = screen.getByLabelText('Description');
    await user.clear(description);
    await user.type(description, 'Rebuilt on the new stack');
    expect(code).toHaveValue('apollo');

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as {
      patch: { code: string; description: string };
    };
    expect(saved.patch.code).toBe('apollo');
    expect(saved.patch.description).toBe('Rebuilt on the new stack');
  });

  it('switches the methodology and saves the chosen model', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.click(screen.getByRole('radio', { name: 'Agile' }));
    expect(screen.getByRole('radio', { name: 'Agile', checked: true })).toBeInTheDocument();

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as { patch: { methodology: string } };
    expect(saved.patch.methodology).toBe('AGILE');
  });

  it('clears the accent from the Clear action beside the swatches', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram({ color: '#7C3AED' }) });
    renderPage();

    expect(screen.getByRole('button', { name: /Accent color #7C3AED/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Clear' }));

    expect(screen.getByRole('button', { name: /Accent color #7C3AED/i })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    // With no accent left there is nothing to clear — the action retires.
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as { patch: { color: string | null } };
    expect(saved.patch.color).toBeNull();
  });

  it('saves a custom iteration label verbatim (ADR-0116)', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram({ iteration_label: 'Cycle' }) });
    renderPage();

    await user.type(screen.getByLabelText('Program name'), '!');
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as {
      patch: { iteration_label: string | null };
    };
    expect(saved.patch.iteration_label).toBe('Cycle');
  });

  it('normalizes a whitespace-only iteration label back to inherit (ADR-0116)', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram({ iteration_label: '   ' }) });
    renderPage();

    await user.type(screen.getByLabelText('Program name'), '!');
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    const saved = mutateAsync.mock.calls.at(-1)?.[0] as {
      patch: { iteration_label: string | null };
    };
    // A blank override is "inherit", never an empty string the serializer rejects.
    expect(saved.patch.iteration_label).toBeNull();
  });

  // ----- Synchronous JSON seed export (#616) --------------------------------

  it('exports the program seed using the program code as the filename hint', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Export to JSON' }));
    expect(seedMutate).toHaveBeenCalledWith({ programId: 'p-1', code: 'PH2' });
  });

  it('locks the seed export button while the download is being produced', () => {
    exportSeedState.isPending = true;
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.getByRole('button', { name: 'Exporting…' })).toBeDisabled();
  });

  it('surfaces a failed seed export', () => {
    exportSeedState.isError = true;
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent('Export failed — please try again.');
  });

  // ----- Async export bundle (#1958) ----------------------------------------

  it('queues an export bundle and reports build progress', async () => {
    const user = userEvent.setup();
    jobState.data = makeJob({ status: 'running' });
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    expect(startMutate).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Building bundle…')).toBeInTheDocument();
    // Busy → the control refuses a second queue request.
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled();
  });

  it('offers a download once the bundle is ready, and can rebuild it', async () => {
    const user = userEvent.setup();
    const readyJob = makeJob({ status: 'success', downloadUrl: '/media/exports/job-1.tar.gz' });
    jobState.data = readyJob;
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    const download = screen.getByRole('button', { name: 'Download bundle' });
    expect(download).toBeEnabled();

    await user.click(download);
    // Streamed through the authenticated client, named from the program code.
    expect(downloadMock).toHaveBeenCalledWith('p-1', readyJob, 'PH2');

    await user.click(screen.getByRole('button', { name: 'Rebuild' }));
    expect(startMutate).toHaveBeenCalledTimes(2);
  });

  it('tells the user to rebuild when an expired link fails to download', async () => {
    const user = userEvent.setup();
    downloadMock.mockRejectedValue(new Error('410 Gone'));
    jobState.data = makeJob({ status: 'success', downloadUrl: '/media/exports/job-1.tar.gz' });
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    await user.click(screen.getByRole('button', { name: 'Download bundle' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Download failed — the link may have expired. Build a new bundle.',
    );
  });

  it('does not offer a download until the archive URL is present', async () => {
    const user = userEvent.setup();
    // A success status with no URL is not downloadable — offering the button
    // would produce a dead click.
    jobState.data = makeJob({ status: 'success', downloadUrl: null });
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    expect(screen.queryByRole('button', { name: 'Download bundle' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rebuild' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export program bundle/ })).toBeEnabled();
  });

  it('reports a failed build with the server-supplied detail', async () => {
    const user = userEvent.setup();
    jobState.data = makeJob({ status: 'failed', errorDetail: 'archive exceeded the size limit' });
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Export failed: archive exceeded the size limit. Try again.',
    );
  });

  it('reports a failure to even queue the bundle', () => {
    startState.error = new Error('Export queue is unavailable');
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent('Export queue is unavailable');
  });

  // ----- Opt-in bundle encryption (#2400) ------------------------------------

  it('queues a plain bundle with an empty body when encryption is left off', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.getByRole('radio', { name: 'Don’t encrypt' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    expect(startMutate).toHaveBeenCalledWith({}, expect.anything());
  });

  it('queues a passphrase bundle only once the passphrase is confirmed and acknowledged', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    await user.click(screen.getByRole('radio', { name: 'Passphrase' }));
    const start = screen.getByRole('button', { name: /Export program bundle/ });
    expect(start).toBeDisabled();
    await user.type(screen.getByLabelText(/Choose a passphrase/), 'correct horse battery');
    await user.type(screen.getByLabelText('Confirm passphrase'), 'correct horse battery');
    expect(start).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /lost passphrase can’t be recovered/ }));
    expect(start).toBeEnabled();
    await user.click(start);
    expect(startMutate).toHaveBeenCalledWith(
      { encryption: { mode: 'passphrase', passphrase: 'correct horse battery' } },
      expect.anything(),
    );
  });

  it('refuses an age secret key and queues a bundle to a public key', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    await user.click(screen.getByRole('radio', { name: 'age public key' }));
    const field = screen.getByRole('textbox', { name: /age public key/ });
    const start = screen.getByRole('button', { name: /Export program bundle/ });
    await user.type(field, 'AGE-SECRET-KEY-1QQQQ');
    expect(start).toBeDisabled();
    expect(screen.getByText(/That’s a secret key/)).toBeInTheDocument();
    // The age spec's example public key: not a secret.
    const AGE_RECIPIENT = 'age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p';
    await user.clear(field);
    await user.type(field, AGE_RECIPIENT);
    expect(start).toBeEnabled();
    await user.click(start);
    expect(startMutate).toHaveBeenCalledWith(
      { encryption: { mode: 'recipient', recipient: AGE_RECIPIENT } },
      expect.anything(),
    );
  });

  it('says a finished program bundle is encrypted', async () => {
    const user = userEvent.setup();
    jobState.data = makeJob({
      status: 'success',
      downloadUrl: '/dl/job-1',
      encryptionMode: 'passphrase',
    });
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    await user.click(screen.getByRole('button', { name: /Export program bundle/ }));
    expect(screen.getByTestId('export-encryption-state')).toHaveTextContent(
      'Encrypted with a passphrase',
    );
  });
});

/**
 * The post-save "Align the N" offer (#3293, D17–D21).
 *
 * The hint beside the picker says a program's methodology does not reach the projects
 * already in it. This says which ones that leaves. Its whole correctness is *when* it
 * mounts: it reports a fact about a write, so it must not appear for a write that did
 * not happen, did not land, or was not this field.
 */
describe('ProgramGeneralPage — near-critical threshold row (#4892)', () => {
  beforeEach(() => {
    useProgram.mockReset();
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue(undefined);
    useWorkspaceSettings.mockReturnValue({ data: { methodologyOverridePolicy: 'suggest' } });
    useProgramProjects.mockReturnValue({
      data: [],
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
  });

  it('inherits the workspace default in the deck wording, unit on every number', () => {
    useProgram.mockReturnValue({
      data: makeProgram({ inherited_near_critical_threshold_days: 8 }),
    });
    renderPage();
    const group = screen.getByRole('radiogroup', {
      name: 'Near-critical threshold in working days',
    });
    expect(within(group).getByText(/Use the workspace default/)).toHaveTextContent(
      'Use the workspace default (8 wd)',
    );
    expect(screen.getByText(/Inherited from the workspace default:/)).toHaveTextContent(
      'Inherited from the workspace default: 8 wd.',
    );
  });

  it('Override seeds the inherited value with 1–260 bounds', () => {
    useProgram.mockReturnValue({
      data: makeProgram({ inherited_near_critical_threshold_days: 8 }),
    });
    renderPage();
    const group = screen.getByRole('radiogroup', {
      name: 'Near-critical threshold in working days',
    });
    fireEvent.click(within(group).getByLabelText(/Override/));
    const input = screen.getByRole('spinbutton', {
      name: 'Near-critical threshold in working days',
    });
    expect(input).toHaveValue(8);
    expect(input).toHaveAttribute('min', '1');
    expect(input).toHaveAttribute('max', '260');
  });
});

describe('ProgramGeneralPage — methodology align offer (#3293)', () => {
  beforeEach(() => {
    useProgram.mockReset();
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue(undefined);
    useWorkspaceSettings.mockReturnValue({ data: { methodologyOverridePolicy: 'suggest' } });
    useProgramProjects.mockReturnValue({
      data: [
        { id: 'pr-1', name: 'Artemis IV', methodology: 'HYBRID' },
        { id: 'pr-2', name: 'Cascade Migration', methodology: 'AGILE' },
      ],
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    startMutate.mockReset();
    startMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.(makeJob()));
    startState.isPending = false;
    startState.error = null;
    jobState.data = undefined;
    useSettingsSaveStore.getState().reset();
  });

  async function saveMethodology(to: string) {
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: to }));
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    return user;
  }

  it('does not mount on load — it reports on a save, not on a state', () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    expect(screen.queryByTestId('methodology-align-offer')).toBeNull();
  });

  it('mounts after a successful methodology save and names the projects that differ', async () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    await saveMethodology('Waterfall');

    const offer = screen.getByTestId('methodology-align-offer');
    expect(offer).toHaveTextContent(/^Saved\./);
    // Both fixture projects run something other than Waterfall.
    expect(offer).toHaveTextContent(/0 of 2 projects in this program run as Waterfall; 2 do not/i);
    expect(screen.getByRole('link', { name: 'Align the 2 projects that differ' })).toHaveAttribute(
      'href',
      '/programs/p-1/settings?bulk=methodology&only=deviating#projects',
    );
  });

  // D17 — "never when some other field on the page was the thing that moved". The page
  // is one form with one save; without this the offer would fire on a code or health
  // edit and report a partition nobody asked about.
  it('does not mount when a different field was the thing that moved', async () => {
    const user = userEvent.setup();
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    await user.clear(screen.getByLabelText('Program key'));
    await user.type(screen.getByLabelText('Program key'), 'PH3');
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    expect(mutateAsync).toHaveBeenCalled();
    expect(screen.queryByTestId('methodology-align-offer')).toBeNull();
  });

  // "Saved." must never appear over a write that did not land.
  it('does not mount when the save fails', async () => {
    mutateAsync.mockRejectedValue(new Error('403'));
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Waterfall' }));
    await act(async () => {
      await useSettingsSaveStore
        .getState()
        .triggerSave()
        .catch(() => undefined);
    });
    expect(screen.queryByTestId('methodology-align-offer')).toBeNull();
  });

  // D17 — "never while dirty". A resolved partition beside a live save bar reads as a
  // claim about what is on screen, and it is a claim about what was on screen before.
  it('goes away as soon as the form is dirty again', async () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const user = await saveMethodology('Waterfall');
    expect(screen.getByTestId('methodology-align-offer')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Agile' }));
    expect(useSettingsSaveStore.getState().dirty).toBe(true);
    expect(screen.queryByTestId('methodology-align-offer')).toBeNull();
  });

  /**
   * Web-rule 335. The panel MOUNTS, so it cannot be its own live region — a region that
   * enters the accessibility tree with its text already inside is announced
   * inconsistently. The page therefore owns a region that is mounted ALWAYS and EMPTY,
   * and the offer writes into it: the sentence is a mutation of an existing node.
   *
   * This is also why `aria-describedby` alone was never sufficient: the save is
   * committed from the shell save bar, which unmounts when `dirty` flips false, so focus
   * is on `document.body` and never on a radio when the offer appears.
   */
  it('keeps an empty live region mounted before any save, then speaks the outcome into it', async () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();

    const live = screen.getByTestId('methodology-align-live');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toBeEmptyDOMElement();
    // The panel itself must NOT be a second live region racing this one.
    expect(screen.queryByTestId('methodology-align-offer')).toBeNull();

    await saveMethodology('Waterfall');
    expect(screen.getByTestId('methodology-align-offer')).not.toHaveAttribute('role');
    expect(live).toHaveTextContent(
      'Saved. 0 of 2 projects in this program run as Waterfall; 2 do not. Existing projects keep their own methodology. Use the Align the 2 link to change them.',
    );
  });

  /**
   * Web-rule 335(a) — the belt-and-braces half, not the announcement. It costs one
   * attribute and makes the counts reachable from the control for anyone who navigates
   * back to it.
   */
  it('is reachable from the radiogroup via aria-describedby while it is mounted', async () => {
    useProgram.mockReturnValue({ data: makeProgram() });
    renderPage();
    const group = screen.getByRole('radiogroup', { name: 'Methodology' });
    expect(group.getAttribute('aria-describedby')).not.toContain('program-methodology-align-offer');

    await saveMethodology('Waterfall');
    const describedBy = screen
      .getByRole('radiogroup', { name: 'Methodology' })
      .getAttribute('aria-describedby');
    expect(describedBy).toContain('program-methodology-align-offer');
    // The hint is still described too — the offer joins it, it does not replace it.
    expect(describedBy?.split(' ').length).toBe(2);
  });

  // No offer under a workspace `inherit` lock: the picker is read-only, so the control
  // cannot go dirty and there is no methodology save to report on.
  it('offers nothing under a workspace inherit lock', async () => {
    useWorkspaceSettings.mockReturnValue({ data: { methodologyOverridePolicy: 'inherit' } });
    useProgram.mockReturnValue({
      data: makeProgram({ methodology: 'HYBRID', effective_methodology: 'WATERFALL' }),
    });
    renderPage();

    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Agile' }));
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    expect(screen.queryByTestId('methodology-align-offer')).toBeNull();
  });
});
