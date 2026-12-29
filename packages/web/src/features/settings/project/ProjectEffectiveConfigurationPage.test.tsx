import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedSetting } from '@/api/types';
import { SETTINGS_FIELDS } from '../settingsFields';
import { configurationRows } from './effectiveConfiguration';
import { ProjectEffectiveConfigurationPage } from './ProjectEffectiveConfigurationPage';

const state = vi.hoisted(() => ({
  query: {} as Record<string, unknown>,
  provenance: { status: 'unknown' } as Record<string, unknown>,
}));

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { id: 'p1', methodology: 'HYBRID' } }),
}));
vi.mock('@/hooks/useResolvedProjectSettings', () => ({
  useResolvedProjectSettings: () => state.query,
}));
vi.mock('../hooks/useMethodologyProvenance', () => ({
  useMethodologyProvenance: () => state.provenance,
}));
vi.mock('@/hooks/useUserDateFormat', async () =>
  (await import('@/test/mockUserDateFormat')).userDateFormatModule(),
);

const setting = (over: Partial<ResolvedSetting> = {}): ResolvedSetting => ({
  value: true,
  inherited_value: true,
  source: 'workspace',
  overridable: true,
  locked_by: null,
  has_consumer: true,
  ...over,
});

function serve(settings: Record<string, ResolvedSetting>) {
  state.query = {
    data: { project: 'p1', program: null, settings, sections: {}, not_composed: [] },
    isError: false,
    error: null,
    refetch: vi.fn(),
  };
}

const renderPage = (props: { linkToOwners?: boolean; showsTeamFields?: boolean } = {}) =>
  render(
    <MemoryRouter>
      <ProjectEffectiveConfigurationPage linkToOwners {...props} />
    </MemoryRouter>,
  );

const row = (name: string) => within(screen.getByRole('row', { name: new RegExp(`^${name}`) }));

beforeEach(() => {
  state.provenance = { status: 'unknown' };
});

describe('ProjectEffectiveConfigurationPage', () => {
  it('shows the value, the scope that decided it, and a link to the control', () => {
    serve({
      near_critical_threshold_days: setting({ value: 5, source: 'program' }),
      'surface_visibility.baselines': setting({ value: false, source: 'default' }),
    });
    renderPage();
    expect(row('Near-critical threshold').getByText('5 working days')).toBeInTheDocument();
    expect(row('Near-critical threshold').getByText('Program')).toBeInTheDocument();
    expect(
      row('Near-critical threshold').getByRole('link', {
        name: 'Open the Near-critical threshold setting',
      }),
    ).toHaveAttribute('href', '/projects/p1/settings?field=Near-critical%20threshold#general');
    expect(row('Baseline comparison').getByText('Hidden')).toBeInTheDocument();
    expect(row('Baseline comparison').getByText('Methodology default')).toBeInTheDocument();
  });

  it.each([
    ['inherit_policy', 'workspace', 'No. The workspace policy is to inherit.'],
    ['enforce_policy', 'workspace', 'No. The workspace enforces this value.'],
    ['parent_denial', 'program', 'No. The program blocked it, and a project can’t allow it again.'],
    ['instance', 'instance', 'No. The server operator sets this.'],
  ] as const)(
    'names what holds a setting locked by %s, and offers no link',
    (lock, source, copy) => {
      serve({
        mcp_enabled: setting({ value: false, source, overridable: false, locked_by: lock }),
      });
      renderPage();
      expect(row('Agent read access').getByText(copy)).toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    },
  );

  it('does not show a setting nothing reads like the wired ones', () => {
    serve({
      'surface_visibility.reporting': setting(),
      'surface_visibility.time_tracking': setting({ has_consumer: false }),
    });
    renderPage();
    const note = /Not enforced. Nothing in TruePPM reads this setting/;
    expect(row('Time tracking view').getByText(note)).toBeInTheDocument();
    expect(row('Time tracking view').getByText(/Yes, with no effect/)).toBeInTheDocument();
    expect(row('Reports view').queryByText(note)).not.toBeInTheDocument();
  });

  it('says a value has no effect while the operator has it off for the server', () => {
    const off = setting({
      value: false,
      source: 'instance',
      overridable: false,
      locked_by: 'instance',
    });
    serve({ mcp_enabled: setting(), 'instance.mcp_enabled': off, public_sharing: setting() });
    renderPage();
    expect(row('Agent read access').getByText(/off for the whole server/)).toBeInTheDocument();
    expect(row('Public sharing').queryByText(/off for the whole server/)).not.toBeInTheDocument();
  });

  describe('methodology', () => {
    const methodology = setting({
      value: 'HYBRID',
      inherited_value: 'HYBRID',
      source: 'project',
    });

    it('never claims nobody chose a value that has not changed', () => {
      state.provenance = { status: 'never', createdAt: '2026-01-02T00:00:00Z' };
      serve({ methodology });
      renderPage();
      const cells = row('Methodology');
      expect(
        cells.getByText('No choice recorded since the project was created'),
      ).toBeInTheDocument();
      expect(cells.getByText(/Same as the value a new project here would get/)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(/nobody|never set|never configured|not set/i);
    });

    it('says when it changed, and by whom only when the server says so', () => {
      state.provenance = { status: 'changed', setAt: '2026-03-04T10:00:00Z', setBy: 'Ana' };
      serve({ methodology });
      const { rerender } = renderPage();
      expect(row('Methodology').getByText(/^Set on .* by Ana$/)).toBeInTheDocument();

      state.provenance = { status: 'changed', setAt: '2026-03-04T10:00:00Z', setBy: null };
      rerender(
        <MemoryRouter>
          <ProjectEffectiveConfigurationPage linkToOwners />
        </MemoryRouter>,
      );
      expect(row('Methodology').getByText(/^Set on/)).not.toHaveTextContent(' by ');
    });

    it('says nothing when the server does not know', () => {
      serve({ methodology });
      renderPage();
      expect(row('Methodology').queryByText(/changed/i)).not.toBeInTheDocument();
    });

    it('leaves the project’s own history out when a policy decides the value', () => {
      state.provenance = { status: 'changed', setAt: '2026-03-04T10:00:00Z', setBy: 'Ana' };
      serve({ methodology: { ...methodology, source: 'workspace', locked_by: 'inherit_policy' } });
      renderPage();
      expect(row('Methodology').queryByText(/Last changed/)).not.toBeInTheDocument();
    });
  });

  it('offers a member no links, because the sections are not on their page', () => {
    serve({ public_sharing: setting() });
    renderPage({ linkToOwners: false });
    expect(row('Public sharing').getByText('Yes')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('links iteration terminology only where its control renders', () => {
    serve({ iteration_label: setting({ value: 'Sprint' }) });
    const { unmount } = renderPage({ showsTeamFields: false });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    unmount();
    renderPage({ showsTeamFields: true });
    expect(screen.getByRole('link')).toBeInTheDocument();
  });

  it('keeps its heading and offers a retry when the read fails', async () => {
    const refetch = vi.fn();
    state.query = { data: undefined, isError: true, error: new Error('x'), refetch };
    renderPage();
    expect(screen.getByRole('heading', { name: 'Effective configuration' })).toBeInTheDocument();
    expect(screen.getByText("Couldn't load the effective configuration.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('shows the column names while loading', () => {
    state.query = { data: undefined, isError: false, error: null, refetch: vi.fn() };
    renderPage();
    expect(
      screen.getByRole('status', { name: 'Loading the effective configuration' }),
    ).toHaveTextContent('Can this project change it?');
  });
});

describe('configurationRows', () => {
  it('formats each kind of value', () => {
    const value = (key: string, v: unknown) =>
      configurationRows({ [key]: setting({ value: v }) })[0].value;
    expect(value('calendar', null)).toBe('Monday to Friday, 8 hours a day');
    expect(value('calendar', { name: 'Site', working_days: 31 })).toBe('Site (Mon – Fri)');
    expect(value('allowed_attachment_types', [])).toBe('No file types');
    expect(value('allowed_attachment_types', ['application/pdf', 'x/y'])).toBe('PDF, x/y');
    expect(value('mc_history_retention_cap', 1)).toBe('1 run');
    expect(value('estimation_scale', 'from-a-newer-server')).toBe('from-a-newer-server');
    expect(value('methodology', 'FROM_A_NEWER_SERVER')).toBe('FROM_A_NEWER_SERVER');
  });

  it('lists a setting this build does not know instead of dropping it', () => {
    const rows = configurationRows({ brand_new: setting(), public_sharing: setting() });
    expect(rows.map((r) => r.label)).toEqual(['Public sharing', 'brand_new']);
  });

  it('links only to controls that exist', () => {
    // Not in the registry, but carry the anchor by hand in ProjectMethodologyPage.
    const byHand = ['Methodology', 'Estimation scale'];
    const keys = [
      'methodology',
      'iteration_label',
      'estimation_scale',
      'sprint_picker_ready_only_default',
      'calendar',
      'near_critical_threshold_days',
      'task_duration_change_percent_policy',
      'mc_history_enabled',
      'mc_history_retention_cap',
      'mc_history_attribution_audience',
      'surface_visibility.reporting',
      'surface_visibility.time_tracking',
      'surface_visibility.baselines',
      'surface_visibility.monte_carlo',
      'attachments_enabled',
      'allowed_attachment_types',
      'public_sharing',
      'allow_guests',
      'mcp_enabled',
    ];
    const rows = configurationRows(Object.fromEntries(keys.map((k) => [k, setting()])));
    expect(rows).toHaveLength(keys.length);
    for (const { label, owner } of rows) {
      expect(owner, label).toBeDefined();
      if (byHand.includes(owner!.field)) continue;
      expect(
        SETTINGS_FIELDS.some(
          (f) => f.scope === 'project' && f.section === owner!.section && f.label === owner!.field,
        ),
        `${label}: ${owner!.section} / ${owner!.field}`,
      ).toBe(true);
    }
  });
});
