/**
 * Each v2 navigation surface starts its destination's read before navigating
 * (#5544): a press at once, hover and focus after the dwell.
 */
import type { ReactElement } from 'react';
import { act, fireEvent, screen } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeoplePage } from '@/features/people/PeoplePage';
import { UserMenu } from '@/features/shell/UserMenu';
import { INTENT_DWELL_MS } from '@/hooks/useIntentPrefetch';
import { setFeatureFlag } from '@/lib/featureFlags';
import { queryClient as appQueryClient } from '@/lib/queryClient';
import { useAuthStore } from '@/stores/authStore';
import { renderWithRouter } from '@/test/utils';
import { BottomBar2 } from './BottomBar2';
import { ContextHeader2 } from './ContextHeader2';
import { Rail2 } from './Rail2';
import { SHELL_V2_FLAG } from './shellFlag';

const { get, session } = vi.hoisted(() => ({
  get: vi.fn<(url: string) => Promise<unknown>>(),
  session: { home: 'contributor' },
}));
vi.mock('@/api/client', () => ({ apiClient: { get, post: vi.fn(), patch: vi.fn() } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: {
      id: '1',
      display_name: 'Priya Raman',
      landing: { home: session.home, path: '/me/work' },
      workspace_role: 400,
    },
    isLoading: false,
  }),
}));

// The heat map's payload is not under test here.
vi.mock('@/features/people/LoadHeatMap', () => ({ LoadHeatMap: () => null }));

const EMPTY = {
  count: 0,
  next: null,
  previous: null,
  results: [],
  next_cursor: null,
  weeks: [],
  people: [],
  agents: [],
  areas: [],
};

const requested = () => get.mock.calls.map((c) => c[0]);
const rest = () => act(async () => void (await vi.advanceTimersByTimeAsync(INTENT_DWELL_MS)));

function mount(ui: ReactElement, path = '/me/work') {
  // The app's own defaults: with `staleTime: 0` a read the surface already holds
  // would be requested again and pass for a prefetch.
  const client = new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() });
  return renderWithRouter(<QueryClientProvider client={client}>{ui}</QueryClientProvider>, {
    initialEntries: [path],
  });
}

/** Longer than the app's `staleTime`. */
const STALE_MS = 61_000;

const gestures = [
  (node: HTMLElement) => fireEvent.pointerDown(node),
  (node: HTMLElement) => fireEvent.pointerEnter(node, { pointerType: 'mouse' }),
  (node: HTMLElement) => fireEvent.focus(node),
];

/**
 * Press, hover-dwell and focus-dwell must each request every one of `urls`, on a
 * client that does not hold them fresh. `age` passes that much time after mount,
 * for a surface that reads the same data itself.
 */
async function expectIntent(
  el: () => HTMLElement,
  urls: string | string[],
  render: () => (() => void) | Promise<() => void>,
  age = 0,
) {
  for (const gesture of gestures) {
    const unmount = await render();
    await rest();
    if (age) await act(async () => void (await vi.advanceTimersByTimeAsync(age)));
    get.mockClear();
    gesture(el());
    await rest();
    expect(requested()).toEqual(expect.arrayContaining([urls].flat()));
    unmount();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  setFeatureFlag(SHELL_V2_FLAG, true);
  useAuthStore.setState({ isAuthenticated: true, sessionExpired: false });
  session.home = 'contributor';
  get.mockReset();
  get.mockResolvedValue({ data: EMPTY });
});
afterEach(() => {
  vi.useRealTimers();
  setFeatureFlag(SHELL_V2_FLAG, false);
});

const link = (name: RegExp) => () => screen.getByRole('link', { name });

describe('intent prefetch on the v2 surfaces', () => {
  it.each([
    [/Work$/, '/programs/', false],
    [/People$/, '/me/people-load/', false],
    [/Agents$/, '/agents/', false],
    [/Home$/, '/me/work/', false],
    [/Inbox/, '/me/notifications/', false],
    [/Inbox/, '/me/notifications/', true],
    [/People$/, '/me/people-load/', true],
    [/Agents$/, '/agents/', true],
  ])('rail %s reads %s (collapsed: %s)', async (name, url, collapsed) => {
    await expectIntent(
      link(name),
      url,
      () => mount(<Rail2 collapsed={collapsed} canExpand />).unmount,
    );
  });

  // The collapsed rail's flyout holds the program list itself, so intent asks
  // again only once that copy has aged.
  it('collapsed rail Work does not request a fresh list again', async () => {
    mount(<Rail2 collapsed canExpand />);
    await rest();
    expect(requested()).toContain('/programs/');
    get.mockClear();
    for (const gesture of gestures) gesture(link(/Work$/)());
    await rest();
    expect(requested()).not.toContain('/programs/');
  });

  it('collapsed rail Work refreshes a stale list on intent', async () => {
    await expectIntent(
      link(/Work$/),
      '/programs/',
      () => mount(<Rail2 collapsed canExpand />).unmount,
      STALE_MS,
    );
  });

  it.each([
    [/People$/, '/me/people-load/'],
    [/Agents$/, '/agents/'],
  ])('a sweep across the rail fires only where it rests (%s)', async (name, url) => {
    mount(<Rail2 collapsed={false} canExpand />);
    await rest();
    get.mockClear();
    for (const other of [/Inbox/, /Work$/, name]) {
      const node = link(other)();
      fireEvent.pointerEnter(node, { pointerType: 'mouse' });
      if (other !== name) fireEvent.pointerLeave(node);
    }
    await rest();
    expect(requested()).toEqual([url]);
  });

  it.each([
    [/Home$/, '/me/work/'],
    [/Work$/, '/programs/'],
    [/Inbox/, '/me/notifications/'],
  ])('bottom bar %s reads %s', async (name, url) => {
    await expectIntent(link(name), url, () => mount(<BottomBar2 />, '/agents').unmount);
  });

  it.each([
    ['rail', <Rail2 key="rail" collapsed={false} canExpand />],
    ['bottom bar', <BottomBar2 key="bar" />],
  ])('%s Home reads the load map for a resource manager', async (_surface, ui) => {
    session.home = 'rm';
    await expectIntent(link(/Home$/), '/me/people-load/', () => mount(ui, '/agents').unmount);
  });

  it.each([
    ['Capacity', '/me/people-load/'],
    ['Directory', '/resources/?page_size=200'],
    ['Timesheets', '/me/reports/'],
  ])('People tab %s reads %s', async (name, url) => {
    await expectIntent(
      () => screen.getByRole('tab', { name }),
      url,
      () => mount(<PeoplePage />, '/people?view=grants').unmount,
    );
  });

  it.each([
    ['My Work', '/me/work/'],
    ['Notifications', '/me/notification-preferences/'],
    ['Workspace settings', ['/workspace/members/', '/workspace/invites/']],
  ])('user menu %s reads %s', async (name, url) => {
    await expectIntent(
      () => screen.getAllByRole('link', { name })[0],
      url,
      () => {
        const view = mount(<UserMenu />, '/agents');
        fireEvent.click(screen.getAllByRole('button', { name: /Account/ })[0]);
        return view.unmount;
      },
    );
  });

  describe('context header', () => {
    const id = '11111111-1111-4111-8111-111111111111';

    /** The header's own reads; `views` null leaves the tab row on its unseeded composition. */
    function serve(views: unknown) {
      get.mockImplementation((url) => {
        if (url === `/projects/${id}/` || url === `/programs/${id}/`) {
          return Promise.resolve({ data: { id, name: 'Atlas', my_role: 400 } });
        }
        if (url === `/projects/${id}/views/`) {
          return views ? Promise.resolve({ data: views }) : Promise.reject(new Error('no set'));
        }
        return Promise.resolve({ data: EMPTY });
      });
    }

    const header = (scope: 'projects' | 'programs', openMore: boolean) => async () => {
      const param = scope === 'projects' ? ':projectId' : ':programId';
      const view = mount(
        <Routes>
          <Route path={`${scope}/${param}/*`} element={<ContextHeader2 />} />
        </Routes>,
        `/${scope}/${id}/overview`,
      );
      await rest();
      await rest();
      if (openMore) fireEvent.click(screen.getByRole('button', { name: /More/ }));
      return view.unmount;
    };

    it('the Risks tab reads the register', async () => {
      serve(null);
      await expectIntent(
        () => screen.getByRole('link', { name: 'Risks' }),
        `/projects/${id}/risks/`,
        header('projects', false),
      );
    });

    it.each(['projects', 'programs'] as const)(
      'the More menu Assets item reads the %s feed',
      async (scope) => {
        serve(null);
        await expectIntent(
          () => screen.getByRole('menuitem', { name: 'Assets' }),
          `/${scope}/${id}/assets/`,
          header(scope, true),
        );
      },
    );

    it('an Assets item hidden from the tabs reads the feed too', async () => {
      const view = (key: string, visible: boolean) => ({
        key,
        visible,
        source: visible ? 'default' : 'user',
        binding: 'advisory',
        lens: null,
      });
      serve({ views: [view('overview', true), view('today', true), view('assets', false)] });
      await expectIntent(
        () => screen.getByRole('menuitem', { name: /Assets/ }),
        `/projects/${id}/assets/`,
        header('projects', true),
      );
    });
  });
});
