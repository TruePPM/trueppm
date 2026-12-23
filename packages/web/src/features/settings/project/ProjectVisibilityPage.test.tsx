import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProjectVisibilityPage } from './ProjectVisibilityPage';

/**
 * Project > Surface visibility (ADR-0193, #956), with the #3376 correction.
 *
 * The load-bearing case is Time tracking: three of the four surfaces have a
 * reader and it has none, so it alone renders inert with a bound note while its
 * siblings stay editable. That asymmetry is the thing worth pinning — a spec
 * that only checked "four rows render" would pass on the version that offered a
 * Time tracking toggle whose save changed nothing.
 */

const useProjectId = vi.fn();
const useProject = vi.fn();
const useUpdateProject = vi.fn();
const useCurrentUserRole = vi.fn();

vi.mock('@/hooks/useProjectId', () => ({
  useProjectId: () => useProjectId() as string | undefined,
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: (projectId: string | undefined) => useProject(projectId) as { data: unknown },
}));
vi.mock('@/hooks/useProjectMutations', () => ({
  useUpdateProject: (projectId: string | undefined) =>
    useUpdateProject(projectId) as { mutateAsync: (payload: unknown) => Promise<unknown> },
}));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => useCurrentUserRole() as { role: number | null; isLoading: boolean },
}));

const SEED_PROJECT = {
  id: 'p-1',
  server_version: 1,
  name: 'Atlas Migration',
  methodology: 'WATERFALL',
  effective_methodology: 'WATERFALL',
  show_reporting: null,
  show_time_tracking: null,
  show_baselines: null,
  show_monte_carlo: null,
  effective_surface_visibility: {
    reporting: true,
    time_tracking: true,
    baselines: true,
    monte_carlo: true,
  },
  inherited_surface_visibility: {
    reporting: true,
    time_tracking: true,
    baselines: true,
    monte_carlo: true,
  },
  surface_consumers: {
    reporting: true,
    time_tracking: false,
    baselines: true,
    monte_carlo: true,
    default_view: false,
  },
};

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/projects/p-1/settings/surfaces']}>
        <Routes>
          <Route path="/projects/:projectId/settings/surfaces" element={<ProjectVisibilityPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useProjectId.mockReturnValue('p-1');
  useProject.mockReturnValue({ data: SEED_PROJECT });
  useUpdateProject.mockReturnValue({ mutateAsync: vi.fn().mockResolvedValue(undefined) });
  useCurrentUserRole.mockReturnValue({ role: 300, isLoading: false }); // Admin
});

describe('ProjectVisibilityPage', () => {
  it('renders all four surfaces', () => {
    renderPage();
    expect(
      screen.getByRole('heading', { name: 'Surface visibility' }),
    ).toBeInTheDocument();
    for (const label of ['Reports', 'Time tracking', 'Baselines', 'Monte-Carlo forecast']) {
      expect(screen.getByText(label, { exact: true })).toBeInTheDocument();
    }
  });

  it('leaves the three wired surfaces editable for an Admin', () => {
    renderPage();
    // Exactly three radiogroups: one per surface that has a reader. A fourth
    // would mean Time tracking got its toggle back.
    expect(screen.getAllByRole('radiogroup')).toHaveLength(3);
    for (const name of [
      'Show the Reports surface',
      'Show the Baselines surface',
      'Show the Monte-Carlo forecast surface',
    ]) {
      expect(screen.getByRole('radiogroup', { name })).toBeInTheDocument();
    }
  });

  it('renders Time tracking inert with a bound not-enforced note (#3376)', () => {
    renderPage();
    // No editable control for the surface nothing reads — not even for an Admin,
    // whose edit would be exactly as inert as a Viewer's.
    expect(
      screen.queryByRole('radiogroup', { name: 'Show the Time tracking surface' }),
    ).not.toBeInTheDocument();

    const group = screen.getByRole('group', { name: /^Show the Time tracking surface:/ });
    expect(group.getAttribute('aria-label')).toMatch(/Not enforced\.$/);
    // Never "View only." — that name promises the setting is enforced for
    // somebody with more rights, which is the assurance being withdrawn.
    expect(group.getAttribute('aria-label')).not.toMatch(/View only/);

    const noteId = group.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(noteId)).toHaveTextContent(/no surface reads this setting/i);
  });

  it('says in the row hint that Time tracking is stored but unread', () => {
    renderPage();
    // The hint is what a scanning admin reads before the ⓘ. It must not repeat
    // the old "hides the time-logging chrome (currently mobile)" claim — mobile
    // has never referenced any show_* field.
    expect(screen.getByText(/nothing reads it/i)).toBeInTheDocument();
    expect(screen.queryByText(/hides the time-logging chrome/i)).not.toBeInTheDocument();
  });

  it('shows read-only indicators for a Member and still suppresses Time tracking', () => {
    useCurrentUserRole.mockReturnValue({ role: 200, isLoading: false }); // Member
    renderPage();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    // The wired surfaces fall back to the ADR-0133 read-only indicator. Assert
    // by ROLE, not by getByLabelText alone: every child of that indicator is
    // aria-hidden, so on a bare div (role="generic") a browser drops the name
    // and the row announces nothing — while jsdom computes it anyway and a
    // label-only assertion passes on the broken form (#3376). `img` is the
    // atomic-readout role ReadOnlyIndicator settled on in #2265.
    expect(
      screen.getByRole('img', {
        name: 'Show the Reports surface: On, inherited from the methodology default. View only.',
      }),
    ).toBeInTheDocument();
    // … while Time tracking keeps the honest note, because "View only" would
    // still imply somebody, somewhere, is governed by the value.
    const group = screen.getByRole('group', { name: /^Show the Time tracking surface:/ });
    expect(within(group).getByText(/no surface reads this setting/i)).toBeInTheDocument();
  });

  it('reads correctly on a project that already stored an override', () => {
    // A project that saved show_time_tracking=false before this change has no UI
    // path back to inherit — the write path is gone, not disabled. That is fine
    // because the value has no effect, but it means the note must not describe
    // the ACT of toggling: "turning this off would hide nothing" is the wrong
    // tense for a project where it is already off. The copy states the effect of
    // the value instead, so it is true in both states.
    useProject.mockReturnValue({
      data: { ...SEED_PROJECT, show_time_tracking: false },
    });
    renderPage();
    const group = screen.getByRole('group', {
      name: 'Show the Time tracking surface: Off, set on this project. Not enforced.',
    });
    expect(within(group).getByText(/its value has no effect either way/i)).toBeInTheDocument();
    expect(within(group).queryByText(/turning this off/i)).not.toBeInTheDocument();
  });

  it('makes Time tracking editable once the server says something reads it (#3400)', () => {
    useProject.mockReturnValue({
      data: {
        ...SEED_PROJECT,
        surface_consumers: { ...SEED_PROJECT.surface_consumers, time_tracking: true },
      },
    });
    renderPage();
    expect(
      screen.getByRole('radiogroup', { name: 'Show the Time tracking surface' }),
    ).toBeInTheDocument();
    // None of the "nothing reads it" copy may survive: row hint, note or page subtitle.
    expect(screen.queryByText(/nothing reads it|no surface reads|read by nothing/i)).toBeNull();
  });

  it('makes any other surface inert when the server says nothing reads it (#3400)', () => {
    useProject.mockReturnValue({
      data: {
        ...SEED_PROJECT,
        surface_consumers: { ...SEED_PROJECT.surface_consumers, baselines: false },
      },
    });
    renderPage();
    const group = screen.getByRole('group', { name: /^Show the Baselines surface:/ });
    expect(within(group).getByText(/no surface reads this setting/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Time tracking and Baselines are stored but read by nothing/),
    ).toBeInTheDocument();
  });

  it('keeps every toggle editable against an API that does not send the fact', () => {
    useProject.mockReturnValue({ data: { ...SEED_PROJECT, surface_consumers: undefined } });
    renderPage();
    expect(screen.getAllByRole('radiogroup')).toHaveLength(4);
  });

  it('never promises a roadmap it does not have', () => {
    // "yet" / "coming soon" is a version claim with no version behind it —
    // rule 361(a)'s future tense is licensed by a version checked against the
    // roadmap, and nothing is filed here.
    renderPage();
    const group = screen.getByRole('group', { name: /^Show the Time tracking surface:/ });
    expect(group.textContent ?? '').not.toMatch(/\byet\b|coming soon/i);
    expect(within(group).getByText(/No issue is open to build one/i)).toBeInTheDocument();
  });
});
