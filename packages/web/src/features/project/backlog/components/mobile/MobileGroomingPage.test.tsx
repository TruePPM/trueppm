import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Task } from '@/types';
import type { ProductBacklog } from '../../types';
import { MobileGroomingPage } from './MobileGroomingPage';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// MethodologyEmptyState (#2619) reads useNavigate, so every render needs a
// Router in scope even though this page renders no links of its own.
function render(ui: Parameters<typeof rtlRender>[0]) {
  return rtlRender(<MemoryRouter>{ui}</MemoryRouter>);
}

function story(overrides: Partial<Task> = {}): Task {
  return {
    id: 'T-001',
    shortId: 'S-1',
    name: 'Untitled',
    taskType: 'story',
    dor: 'idea',
    storyPoints: null,
    acMet: 0,
    acTotal: 0,
    assignees: [],
    serverVersion: 1,
    ...overrides,
  } as Task;
}

function makeBacklog(): ProductBacklog {
  return {
    epics: [
      {
        epic: story({ id: 'EP1', name: 'Telemetry', taskType: 'epic' }),
        stories: [
          story({ id: 'S1', name: 'Failover handling', dor: 'ready', storyPoints: 5 }),
          story({ id: 'S2', name: 'Signal smoothing', dor: 'refine', storyPoints: null }),
        ],
        rollup: { storyCount: 2, pointsTotal: 5, pointsDone: 0 },
      },
    ],
    ungrouped: [story({ id: 'S4', name: 'Loose investigation', dor: 'idea', storyPoints: null })],
    health: {
      dorPct: 80,
      readyCount: 1,
      readyPoints: 5,
      capacityPoints: 20,
      unestimated: 2,
      acMet: 0,
      acTotal: 0,
      storyCount: 3,
    },
    scoring: { model: 'none' },
  } as ProductBacklog;
}

const h = vi.hoisted(() => ({
  loadMoreMutate: vi.fn(),
  data: undefined as ProductBacklog | undefined,
  isLoading: false,
  isError: false,
  canManage: true,
  quickAddIsError: false,
  quickAddIsPending: false,
  // Server-resolved methodology (#2619) — HYBRID by default so the pre-#2619
  // empty-state tests keep exercising the generic "backlog is empty" copy.
  effectiveMethodology: 'HYBRID' as string,
  setDorMutate: vi.fn(),
  quickAddMutate: vi.fn((_vars: unknown, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.()),
}));

// The methodology action is withheld from a non-admin; these specs assert it, so they run as one.
vi.mock('@/hooks/useAdminSettingsAccess', () => ({
  useAdminSettingsAccess: () => ({ verdict: 'admin', refetch: () => {} }),
}));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'proj-1' }));
vi.mock('@/features/savedViews/useSavedViews', () => ({
  useSavedViews: () => ({ views: [], activeId: null }),
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({
    data: { effective_methodology: h.effectiveMethodology },
    isLoading: false,
    error: null,
  }),
}));
vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({ lower: 'sprint', lowerPlural: 'sprints', singular: 'Sprint' }),
}));
vi.mock('@/features/project/SprintForecastWidget', () => ({
  SprintForecastWidget: ({ projectId }: { projectId: string }) => (
    <div data-testid="sprint-forecast-widget">{projectId}</div>
  ),
}));
vi.mock('@/hooks/useMyFacets', () => ({ useCanManageBacklog: () => h.canManage }));
vi.mock('../StoryDetailDrawer', () => ({
  StoryDetailDrawer: ({ story: s, onClose }: { story: Task; onClose: () => void }) => (
    <div data-testid="story-drawer">
      {s.name}
      <button type="button" onClick={onClose}>
        close
      </button>
    </div>
  ),
}));
vi.mock('../../hooks/useProductBacklog', () => ({
  useProductBacklog: () => ({ data: h.data, isLoading: h.isLoading, isError: h.isError }),
  useSetDor: () => ({ mutate: h.setDorMutate }),
  useLoadMoreProductBacklog: () => ({ mutate: h.loadMoreMutate, isPending: false }),
  useQuickAddStory: () => ({
    mutate: h.quickAddMutate,
    isError: h.quickAddIsError,
    isPending: h.quickAddIsPending,
  }),
}));

beforeEach(() => {
  h.data = makeBacklog();
  h.isLoading = false;
  h.isError = false;
  h.canManage = true;
  h.quickAddIsError = false;
  h.quickAddIsPending = false;
  h.effectiveMethodology = 'HYBRID';
  h.setDorMutate.mockClear();
  h.quickAddMutate.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('MobileGroomingPage (issue 1044)', () => {
  it('renders the backlog forecast beneath the health strip, and not on an empty backlog (#2411)', () => {
    render(<MobileGroomingPage />);
    const strip = screen.getByTestId('backlog-forecast-strip');
    expect(within(strip).getByTestId('sprint-forecast-widget')).toHaveTextContent('proj-1');
    const health = screen.getByText('Ready (DoR)');
    expect(health.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('omits the forecast on an empty backlog (#2411)', () => {
    h.data = { ...makeBacklog(), epics: [], ungrouped: [] };
    render(<MobileGroomingPage />);
    expect(screen.queryByTestId('backlog-forecast-strip')).toBeNull();
  });

  it('shows a loading state while the backlog query is in flight', () => {
    h.isLoading = true;
    h.data = undefined;
    render(<MobileGroomingPage />);
    expect(screen.getByText('Loading backlog…')).toBeInTheDocument();
  });

  it('shows an error state when the query fails', () => {
    h.isError = true;
    h.data = undefined;
    render(<MobileGroomingPage />);
    expect(screen.getByText('Could not load the product backlog.')).toBeInTheDocument();
  });

  it('shows the empty state when there are no stories', () => {
    h.data = { ...makeBacklog(), epics: [], ungrouped: [] };
    render(<MobileGroomingPage />);
    expect(screen.getByText('The product backlog is empty')).toBeInTheDocument();
  });

  // #2619: WATERFALL hides this view's nav entry (methodologyTabs.ts), but the
  // route stays reachable by direct URL on purpose — the mobile surface must
  // show the same explanatory state the desktop grooming view does.
  it('shows the methodology-mismatch empty state on a WATERFALL project', () => {
    h.data = { ...makeBacklog(), epics: [], ungrouped: [] };
    h.effectiveMethodology = 'WATERFALL';
    render(<MobileGroomingPage />);
    expect(screen.getByText("Backlog isn't part of this project's workflow")).toBeInTheDocument();
    expect(screen.queryByText('The product backlog is empty')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Schedule' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change methodology' })).toBeInTheDocument();
  });

  it('counts the whole backlog in the Waterfall banner when truncated (#2344)', () => {
    h.effectiveMethodology = 'WATERFALL';
    const b = makeBacklog();
    h.data = { ...b, truncated: true, limit: 500, health: { ...b.health, storyCount: 3000 } };
    render(<MobileGroomingPage />);
    expect(screen.getByText(/but 3000 stories already are groomed here/)).toBeInTheDocument();
  });

  it('shows a label filter a link brought, and takes it off (#3886)', () => {
    rtlRender(
      <MemoryRouter initialEntries={['/backlog?label=l1']}>
        <MobileGroomingPage />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Labels: 1' }));
    expect(screen.queryByRole('button', { name: /^Labels:/ })).not.toBeInTheDocument();
    expect(screen.getByText('Failover handling')).toBeInTheDocument();
  });

  it('qualifies the no-match copy as loaded-only when truncated (#2344)', async () => {
    h.data = { ...makeBacklog(), truncated: true, limit: 500 };
    render(<MobileGroomingPage />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search stories' }), {
      target: { value: 'zzz-none' },
    });
    expect(
      await screen.findByText('No stories match your filters among the 3 loaded stories.'),
    ).toBeInTheDocument();
  });

  // #2619 finding A — the mobile half of the populated-backlog signal. Without
  // it a phone user on a groomed backlog flipped to WATERFALL sees the ordinary
  // page with nothing saying the stories now sit outside the workflow.
  it('warns on a POPULATED backlog under WATERFALL, and still renders the cards', () => {
    h.effectiveMethodology = 'WATERFALL';
    render(<MobileGroomingPage />);
    expect(
      screen.getByText(
        /This project is configured as Waterfall, but 3 stories already are groomed here/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review methodology' })).toBeInTheDocument();
    expect(screen.getByText('Failover handling')).toBeInTheDocument();
    // Disjointness: the banner and the empty state never co-occur.
    expect(
      screen.queryByText("Backlog isn't part of this project's workflow"),
    ).not.toBeInTheDocument();
  });

  it('shows no banner on a populated backlog under HYBRID', () => {
    h.effectiveMethodology = 'HYBRID';
    render(<MobileGroomingPage />);
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it("shows no banner on an EMPTY backlog under WATERFALL — that is the empty state's job", () => {
    h.data = { ...makeBacklog(), epics: [], ungrouped: [] };
    h.effectiveMethodology = 'WATERFALL';
    render(<MobileGroomingPage />);
    expect(screen.getByText("Backlog isn't part of this project's workflow")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  // Rule 392 — this page's own early returns sit above the banner.
  it('shows no banner while the backlog query is in flight under WATERFALL', () => {
    h.isLoading = true;
    h.data = undefined;
    h.effectiveMethodology = 'WATERFALL';
    render(<MobileGroomingPage />);
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it('shows no banner after the backlog query failed under WATERFALL', () => {
    h.isError = true;
    h.data = undefined;
    h.effectiveMethodology = 'WATERFALL';
    render(<MobileGroomingPage />);
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it('renders epic-grouped cards plus the ungrouped bucket', () => {
    render(<MobileGroomingPage />);
    expect(screen.getByRole('heading', { name: 'Product backlog' })).toBeInTheDocument();
    expect(screen.getByText('Telemetry')).toBeInTheDocument();
    expect(screen.getByText('No epic')).toBeInTheDocument();
    expect(screen.getByText('Failover handling')).toBeInTheDocument();
    expect(screen.getByText('Loose investigation')).toBeInTheDocument();
    // Health strip
    expect(screen.getByText('80%')).toBeInTheDocument();
  });

  it('renders the readiness health tone as at-risk below 80%', () => {
    h.data = { ...makeBacklog(), health: { ...makeBacklog().health, dorPct: 50 } };
    render(<MobileGroomingPage />);
    expect(screen.getByText('50%').className).toContain('text-semantic-at-risk');
  });

  it('hides the add button when the user cannot manage the backlog', () => {
    h.canManage = false;
    render(<MobileGroomingPage />);
    expect(screen.queryByLabelText('Add story')).not.toBeInTheDocument();
  });

  it('narrows the visible cards via the search box', async () => {
    render(<MobileGroomingPage />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'signal' } });
    await waitFor(() => expect(screen.queryByText('Failover handling')).not.toBeInTheDocument());
    expect(screen.getByText('Signal smoothing')).toBeInTheDocument();
  });

  it('shows a no-results state with a clear-filters action when nothing matches', async () => {
    render(<MobileGroomingPage />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzzznomatch' } });
    await screen.findByText('No stories match your filters.');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('Failover handling')).toBeInTheDocument();
  });

  it('filters to unestimated stories via the toggle chip', () => {
    render(<MobileGroomingPage />);
    fireEvent.click(screen.getByRole('button', { name: /Unestimated/ }));
    expect(screen.getByText('Signal smoothing')).toBeInTheDocument();
    expect(screen.queryByText('Failover handling')).not.toBeInTheDocument();
  });

  it('toggles a story DoR from its card chip', () => {
    render(<MobileGroomingPage />);
    fireEvent.click(screen.getByLabelText('Toggle readiness for Failover handling'));
    expect(h.setDorMutate).toHaveBeenCalledWith({ taskId: 'S1', dor: 'refine' });
  });

  it('opens and closes the story drawer when a card is tapped', () => {
    render(<MobileGroomingPage />);
    fireEvent.click(screen.getByLabelText('Open story Failover handling'));
    const drawer = screen.getByTestId('story-drawer');
    expect(drawer).toBeInTheDocument();
    fireEvent.click(within(drawer).getByText('close'));
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
  });

  it('Add story button meets the 44px touch floor (h-11 w-11)', () => {
    render(<MobileGroomingPage />);
    const btn = screen.getByLabelText('Add story');
    expect(btn).toHaveClass('h-11', 'w-11');
    expect(btn).not.toHaveClass('h-9');
  });

  it('commits a quick-add and closes the sheet on success', () => {
    render(<MobileGroomingPage />);
    fireEvent.click(screen.getByLabelText('Add story'));
    const input = screen.getByLabelText('Story title');
    fireEvent.change(input, { target: { value: 'New groomable story' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(h.quickAddMutate).toHaveBeenCalledTimes(1);
    expect(h.quickAddMutate.mock.calls[0][0]).toEqual({
      name: 'New groomable story',
      type: 'story',
    });
    // The sheet closes on success — the title input is gone.
    expect(screen.queryByLabelText('Story title')).not.toBeInTheDocument();
  });

  it('does not submit an empty quick-add draft', () => {
    render(<MobileGroomingPage />);
    fireEvent.click(screen.getByLabelText('Add story'));
    const sheet = screen.getByRole('dialog', { name: 'Add a story' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add story' }));
    expect(h.quickAddMutate).not.toHaveBeenCalled();
  });

  it('surfaces a quick-add error inside the sheet', () => {
    h.quickAddIsError = true;
    render(<MobileGroomingPage />);
    fireEvent.click(screen.getByLabelText('Add story'));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't add the story");
  });

  it('shows the truncation notice with load-more on the phone too (#2344, rule 296)', () => {
    h.data = {
      ...makeBacklog(),
      truncated: true,
      limit: 500,
      health: { ...makeBacklog().health, storyCount: 1200 },
    };
    render(<MobileGroomingPage />);
    const notice = screen.getByRole('complementary', { name: 'Backlog truncated' });
    expect(notice).toHaveTextContent(/of 1,200 stories by rank/);
    fireEvent.click(within(notice).getByRole('button', { name: 'Load next 500' }));
    expect(h.loadMoreMutate).toHaveBeenCalledTimes(1);
  });

  it('shows no truncation notice when the whole backlog is loaded', () => {
    render(<MobileGroomingPage />);
    expect(screen.queryByTestId('backlog-truncated-notice')).not.toBeInTheDocument();
  });
});
