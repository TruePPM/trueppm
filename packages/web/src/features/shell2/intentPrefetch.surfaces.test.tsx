/**
 * Each v2 navigation surface starts its destination's read before navigating
 * (#5544): a press at once, hover and focus after the dwell.
 */
import type { ReactElement } from 'react';
import { act, fireEvent, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeoplePage } from '@/features/people/PeoplePage';
import { UserMenu } from '@/features/shell/UserMenu';
import { INTENT_DWELL_MS } from '@/hooks/useIntentPrefetch';
import { setFeatureFlag } from '@/lib/featureFlags';
import { useAuthStore } from '@/stores/authStore';
import { renderWithRouter } from '@/test/utils';
import { BottomBar2 } from './BottomBar2';
import { MoreMenu } from './ContextHeader2';
import type { ContextTabsModel } from './contextTabs';
import { Rail2 } from './Rail2';
import { SHELL_V2_FLAG } from './shellFlag';

const { get } = vi.hoisted(() => ({ get: vi.fn<(url: string) => Promise<unknown>>() }));
vi.mock('@/api/client', () => ({ apiClient: { get, post: vi.fn(), patch: vi.fn() } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: {
      id: '1',
      display_name: 'Priya Raman',
      landing: { home: 'contributor', path: '/me/work' },
      workspace_role: 400,
    },
    isLoading: false,
  }),
}));

// The heat map's payload is not under test here.
vi.mock('@/features/people/LoadHeatMap', () => ({ LoadHeatMap: () => null }));

const requested = () => get.mock.calls.map((c) => c[0]);
const rest = () => act(async () => void (await vi.advanceTimersByTimeAsync(INTENT_DWELL_MS)));

function mount(ui: ReactElement, path = '/me/work') {
  const client = new QueryClient();
  return renderWithRouter(<QueryClientProvider client={client}>{ui}</QueryClientProvider>, {
    initialEntries: [path],
  });
}

/** Press, hover-dwell and focus-dwell must each request `url`, from a cold cache. */
async function expectIntent(el: () => HTMLElement, url: string, render: () => () => void) {
  const gestures = [
    (node: HTMLElement) => fireEvent.pointerDown(node),
    (node: HTMLElement) => fireEvent.pointerEnter(node, { pointerType: 'mouse' }),
    (node: HTMLElement) => fireEvent.focus(node),
  ];
  for (const gesture of gestures) {
    const unmount = render();
    await rest();
    get.mockClear();
    gesture(el());
    await rest();
    expect(requested()).toContain(url);
    unmount();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  setFeatureFlag(SHELL_V2_FLAG, true);
  useAuthStore.setState({ isAuthenticated: true, sessionExpired: false });
  get.mockReset();
  get.mockResolvedValue({
    data: {
      count: 0,
      next: null,
      previous: null,
      results: [],
      next_cursor: null,
      weeks: [],
      people: [],
      agents: [],
      areas: [],
    },
  });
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
    [/People$/, '/me/people-load/', true],
    [/Agents$/, '/agents/', true],
    [/Work$/, '/programs/', true],
  ])('rail %s reads %s (collapsed: %s)', async (name, url, collapsed) => {
    await expectIntent(
      link(name),
      url,
      () => mount(<Rail2 collapsed={collapsed} canExpand />).unmount,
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
  ])('bottom bar %s reads %s', async (name, url) => {
    await expectIntent(link(name), url, () => mount(<BottomBar2 />, '/agents').unmount);
  });

  it.each([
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

  it('More menu Assets item reads the feed the page opens on', async () => {
    const model: ContextTabsModel = {
      tabs: [],
      more: [{ view: 'assets', label: 'Assets', to: '/projects/p1/assets', active: false }],
      hidden: [],
      off: [],
    };
    const viewIntent = vi.fn(() => ({}));
    mount(<MoreMenu model={model} viewIntent={viewIntent} />);
    fireEvent.click(screen.getByRole('button', { name: /More/ }));
    await rest();
    expect(viewIntent).toHaveBeenCalledWith('assets');
  });
});
