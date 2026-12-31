import { screen, fireEvent } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { MyWorkEmptyState } from './MyWorkEmptyState';

function throttled(retryAfter = '17') {
  return new AxiosError('throttled', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 429,
    statusText: 'Too Many Requests',
    data: {},
    headers: new AxiosHeaders({ 'retry-after': retryAfter }),
    config: { headers: new AxiosHeaders() },
  });
}

const loadSampleMutate = vi.fn();
let loadSampleState = { isPending: false };

vi.mock('@/hooks/useProgramSeedIo', () => ({
  useLoadSampleProgram: () => ({ mutate: loadSampleMutate, ...loadSampleState }),
}));

const navigateMock = vi.fn();
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => navigateMock,
}));

// Stub the heavy multi-step create modal — we only assert it opens (#2034).
vi.mock('@/features/shell/NewProjectModal', () => ({
  NewProjectModal: () => <div data-testid="new-project-modal" role="dialog" />,
}));

beforeEach(() => {
  loadSampleMutate.mockReset();
  navigateMock.mockReset();
  loadSampleState = { isPending: false };
  vi.restoreAllMocks();
});

describe('MyWorkEmptyState v2 (#499 / ADR-0129)', () => {
  it('flavor A (no projects) — warm welcome + Explore a demo project CTA + Learn more', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    expect(screen.getByRole('heading', { name: /get you started/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Explore a demo project' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Learn more/i })).toBeInTheDocument();
  });

  it('flavor A — leads with a Create your first project CTA + Browse programs link (#2034)', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    expect(screen.getByRole('button', { name: 'Create your first project' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Browse programs/i })).toHaveAttribute(
      'href',
      '/programs',
    );
  });

  it('flavor A — Create your first project opens the new-project modal (#2034)', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    expect(screen.queryByTestId('new-project-modal')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create your first project' }));
    expect(screen.getByTestId('new-project-modal')).toBeInTheDocument();
  });

  it('flavor A — clicking the demo CTA fires the load-sample mutation', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Explore a demo project' }));
    expect(loadSampleMutate).toHaveBeenCalledTimes(1);
  });

  it('flavor A — on success routes the contributor to the assigned board with the sample key (issue 1054)', () => {
    loadSampleMutate.mockImplementation(
      (_arg: unknown, opts: { onSuccess: (r: unknown) => void }) => {
        opts.onSuccess({
          program: { id: 'prog-1' },
          landing_project_id: 'proj-9',
          sample_key: 'atlas-platform-launch',
        });
      },
    );
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Explore a demo project' }));
    expect(navigateMock).toHaveBeenCalledWith('/projects/proj-9/board', {
      state: { startExploringSample: 'atlas-platform-launch' },
    });
  });

  it('flavor A — falls back to the program overview when the sample has no open sprint (issue 1054)', () => {
    loadSampleMutate.mockImplementation(
      (_arg: unknown, opts: { onSuccess: (r: unknown) => void }) => {
        opts.onSuccess({
          program: { id: 'prog-1' },
          landing_project_id: null,
          sample_key: 'bayside-civic-center',
        });
      },
    );
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Explore a demo project' }));
    expect(navigateMock).toHaveBeenCalledWith('/programs/prog-1/overview', {
      state: { startExploringSample: 'bayside-civic-center' },
    });
  });

  it('flavor A — a 429 names the Retry-After wait and disables the CTA instead of a generic failure (#2432)', () => {
    loadSampleMutate.mockImplementation((_arg: unknown, opts: { onError: (e: unknown) => void }) =>
      opts.onError(throttled()),
    );
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Explore a demo project' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      /loaded several demos in a row\. Try again in 17 seconds/,
    );
    expect(screen.queryByText(/Couldn.t load the demo/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Explore a demo project' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('flavor A — a non-429 failure still shows the generic message (#2432)', () => {
    loadSampleMutate.mockImplementation((_arg: unknown, opts: { onError: (e: unknown) => void }) =>
      opts.onError(new Error('boom')),
    );
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Explore a demo project' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn.t load the demo/);
    expect(screen.getByRole('button', { name: 'Explore a demo project' })).toBeEnabled();
  });

  it('flavor B (has projects, no assignments) — refreshed copy, NO demo CTA', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects />);
    expect(screen.getByRole('heading', { name: /all caught up/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Explore a demo project/i })).toBeNull();
    expect(screen.getByRole('link', { name: /Learn more/i })).toBeInTheDocument();
  });

  it('flavor B — offers a Connect Jira nudge when no external source is connected (#1422)', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects hasConnectedExternalSource={false} />);
    const link = screen.getByRole('link', { name: /Connect Jira/i });
    expect(link).toHaveAttribute('href', '/me/settings/connected-accounts');
  });

  it('flavor B — no Connect Jira nudge once a source is already connected (#1422)', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects hasConnectedExternalSource />);
    expect(screen.queryByRole('link', { name: /Connect Jira/i })).toBeNull();
  });

  it('offline — shows the offline copy and disables the demo CTA', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderWithRouter(<MyWorkEmptyState hasProjects={false} />);
    expect(screen.getByRole('heading', { name: /offline/i })).toBeInTheDocument();
    expect(screen.getByText(/Your work will appear here once you reconnect/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Explore a demo project' })).toBeDisabled();
  });
});

/**
 * Flavor B for a caller who is only here via a program (#3469).
 *
 * The count fix stops calling a program Owner with no `ProjectMembership` a
 * brand-new user — correctly — but flavor B's copy assumes project membership
 * ("when a teammate assigns you a task") and its links point at Jira and the docs.
 * Without a route to the program they run, the fix moves them from the wrong page
 * to a different wrong page.
 */
describe('MyWorkEmptyState — reachable only via a program (#3469)', () => {
  it('adds the Browse programs link to flavor B', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects reachableOnlyViaProgram />);
    expect(screen.getByRole('heading', { name: /all caught up/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Browse programs/i })).toBeInTheDocument();
    // Still flavor B, not the onboarding flavor.
    expect(screen.queryByRole('button', { name: /Create your first project/i })).toBeNull();
  });

  it('leaves flavor B untouched for everyone else', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects />);
    expect(screen.getByRole('heading', { name: /all caught up/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Browse programs/i })).toBeNull();
  });

  it('is inert on flavor A, which already carries the link', () => {
    renderWithRouter(<MyWorkEmptyState hasProjects={false} reachableOnlyViaProgram />);
    expect(screen.getAllByRole('link', { name: /Browse programs/i })).toHaveLength(1);
  });
});
