import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WorkspaceMethodologyPage } from './WorkspaceMethodologyPage';
import { useSettingsSaveStore } from '../hooks/useSettingsSaveStore';
import type { WorkspaceSettings } from '@/api/types';

vi.mock('@/hooks/useEdition', () => ({
  useEdition: vi.fn(() => ({ edition: 'community', isLoading: false })),
}));

const useWorkspaceSettings = vi.fn();
const mutateAsync = vi.fn();

vi.mock('../hooks/useWorkspaceSettings', () => ({
  useWorkspaceSettings: () => useWorkspaceSettings() as { data: WorkspaceSettings | undefined },
}));

vi.mock('../hooks/useUpdateWorkspaceSettings', () => ({
  useUpdateWorkspaceSettings: () => ({ mutateAsync }),
}));

// Tri-state by design: `null` is "loading, errored, or a payload without
// `workspace_role`" — the state #3314 is about. The page must fail closed on it.
const isWorkspaceAdmin = vi.fn<() => boolean | null>();
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({
  useIsWorkspaceAdmin: () => isWorkspaceAdmin(),
}));

const WS: WorkspaceSettings = {
  name: 'Acme',
  subdomain: 'acme',
  timezone: 'UTC',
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
  taskDurationChangePercentPolicy: 'keep',
  nearCriticalThresholdDays: 10,
  taskDurationChangePercentOverridePolicy: 'suggest',
  estimationScale: 'fibonacci',
  sprintPickerReadyOnlyDefault: true,
  methodology: 'WATERFALL',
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

// The line's own states are covered with the component and the hook. "Unknown" renders
// nothing, so a test that does not set an answer sees the page without the line.
const useMethodologyProvenance = vi.fn();
vi.mock('../hooks/useMethodologyProvenance', () => ({
  useMethodologyProvenance: (path: string | undefined, value: string | undefined) =>
    (useMethodologyProvenance(path, value) as unknown) ?? { status: 'unknown' },
}));

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <WorkspaceMethodologyPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('WorkspaceMethodologyPage', () => {
  beforeEach(() => {
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue(undefined);
    useWorkspaceSettings.mockReturnValue({ data: WS });
    isWorkspaceAdmin.mockReturnValue(true);
    useSettingsSaveStore.getState().reset();
  });

  it('seeds the selected method and override policy from the workspace settings', () => {
    renderPage();
    expect(screen.getByRole('radio', { name: /Waterfall/i, checked: true })).toBeInTheDocument();
    // SUGGEST is the seeded override policy.
    expect(
      screen.getByRole('radio', { name: /Suggest \(recommended\)/i, checked: true }),
    ).toBeInTheDocument();
  });

  it.each([
    ['editable', true],
    ['read-only', false],
  ])('describes the %s control with who set the saved default (#3297)', (_name, admin) => {
    isWorkspaceAdmin.mockReturnValue(admin);
    useMethodologyProvenance.mockReturnValue({
      status: 'changed',
      setAt: '2026-08-12T12:00:00Z',
      setBy: 'K. Hair',
    });
    renderPage();
    const control = admin
      ? document.querySelector('[role="radiogroup"][aria-labelledby="method-heading"]')
      : screen.getByLabelText(/: Waterfall, managed by a workspace admin/);
    expect(control).toHaveAccessibleDescription(
      /^Set to Waterfall by K\. Hair on .* · applies to new programs and projects$/,
    );
    expect(useMethodologyProvenance).toHaveBeenCalledWith('/workspace', 'WATERFALL');
    useMethodologyProvenance.mockReset();
  });

  it('leaves an unmoved method out of the PATCH, so it is not attributed (ADR-1721)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('radio', { name: /^Inherit/i }));
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });
    expect(mutateAsync).toHaveBeenCalledWith({
      methodologyOverridePolicy: 'inherit',
      estimationScale: 'fibonacci',
    });
  });

  it('saves the chosen method and policy via PATCH', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByRole('radio', { name: /Agile/i }));
    await user.click(screen.getByRole('radio', { name: /^Inherit/i }));
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith({
      methodology: 'AGILE',
      methodologyOverridePolicy: 'inherit',
      estimationScale: 'fibonacci',
    });
  });

  it('renders FieldHelp ⓘ triggers on the methodology sections (web-rule 263 / #2266)', () => {
    renderPage();
    expect(
      screen.getByRole('button', { name: 'About the Default methodology options' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'About the Override policy options' }),
    ).toBeInTheDocument();
  });

  it('omits the Enterprise-only Enforce policy in community (rule 231 / #4398)', () => {
    renderPage();
    expect(screen.queryByRole('radio', { name: /Enforce/i })).toBeNull();
    expect(
      screen.getByRole('radio', { name: /Suggest \(recommended\)/i, checked: true }),
    ).toBeInTheDocument();
  });

  it('shows a stored ENFORCE as its effective Suggest in community, editable and read-only (#4398)', () => {
    useWorkspaceSettings.mockReturnValue({ data: { ...WS, methodologyOverridePolicy: 'enforce' } });
    const { unmount } = renderPage();
    expect(
      screen.getByRole('radio', { name: /Suggest \(recommended\)/i, checked: true }),
    ).toBeInTheDocument();
    unmount();
    isWorkspaceAdmin.mockReturnValue(false);
    renderPage();
    expect(
      screen.getByRole('img', { name: /Program and project override policy: Suggest/i }),
    ).toBeInTheDocument();
  });

  // #3314. `RequireWorkspaceAdmin` redirects only on a positively-resolved
  // `false`, so a failed `/auth/me` (`null`) leaves a non-admin on this page.
  // The page must therefore fail closed on its own rather than trusting the guard.
  describe.each([
    ['an unresolved admin verdict (errored or loading /auth/me)', null],
    ['a positively-resolved non-admin', false],
  ] as const)('with %s', (_label, verdict) => {
    beforeEach(() => {
      isWorkspaceAdmin.mockReturnValue(verdict);
    });

    it('renders every control read-only instead of editable', () => {
      renderPage();

      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
      // The effective values are still legible — read-only, not hidden (ADR-0133).
      expect(
        screen.getByRole('img', { name: /Default methodology: Waterfall/i }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('img', { name: /Program and project override policy: Suggest/i }),
      ).toBeInTheDocument();
      expect(screen.getByRole('img', { name: /Default estimation scale:/i })).toBeInTheDocument();
    });

    it('never arms the save bar, so no PATCH can be issued', () => {
      renderPage();
      expect(useSettingsSaveStore.getState().apiReady).toBe(false);
      expect(useSettingsSaveStore.getState().dirty).toBe(false);
      expect(mutateAsync).not.toHaveBeenCalled();
    });
  });

  // #3298. The page used to destructure only `data`/`isLoading`, so a failed GET
  // left `ws` undefined forever and rendered the skeleton below indefinitely —
  // a dead request was indistinguishable from a slow one (rule 246).
  describe('when the workspace settings GET fails', () => {
    const refetch = vi.fn();

    beforeEach(() => {
      refetch.mockReset();
      useWorkspaceSettings.mockReturnValue({
        data: undefined,
        isLoading: false,
        isError: true,
        refetch,
      });
    });

    it('renders the shared query-error state instead of a perpetual skeleton', () => {
      renderPage();

      // Polite (role="status"), not assertive: GET /workspace/ backs several
      // sections of the consolidated page, so one failure must not fire N alerts.
      const failure = screen.getByRole('status');
      expect(failure).toHaveTextContent("Couldn't load workspace settings.");

      // Nothing is left pulsing — the whole point is that the two states differ.
      expect(document.querySelectorAll('[class*="animate-pulse"]')).toHaveLength(0);

      // The heading survives: <SettingsSection aria-labelledby> targets the id
      // SettingsPageTitle mints, so dropping it would dangle that reference.
      expect(screen.getByRole('heading', { name: 'Methodology defaults' })).toBeInTheDocument();
    });

    it('offers a retry that re-runs just the failed request', async () => {
      const user = userEvent.setup();
      renderPage();

      await user.click(within(screen.getByRole('status')).getByRole('button', { name: 'Retry' }));
      expect(refetch).toHaveBeenCalledTimes(1);
    });
  });
});
