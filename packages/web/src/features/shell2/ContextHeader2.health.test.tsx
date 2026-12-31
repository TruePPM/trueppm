import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { HEALTH_REASON_HELP } from '@/features/project/HealthEvidence';
import { ROLE_ADMIN, ROLE_MEMBER, ROLE_OWNER, ROLE_SCHEDULER } from '@/lib/roles';
import { ContextHeader2 } from './ContextHeader2';

const { get } = vi.hoisted(() => ({ get: vi.fn<(url: string) => Promise<unknown>>() }));
vi.mock('@/api/client', () => ({ apiClient: { get, post: vi.fn(), patch: vi.fn() } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: '1', hidden_views: [] }, isLoading: false }),
}));

const ID = '11111111-1111-4111-8111-111111111111';

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

interface Options {
  band?: string;
  /** What the engine says; differs from `band` under a project manager's report. */
  engine?: string;
  reason?: string | null;
  role?: number;
}

function renderHeader({
  band = 'not_computable',
  engine = band,
  reason = 'no_commitment',
  role = ROLE_ADMIN,
}: Options = {}) {
  get.mockImplementation((url) => {
    if (url === `/projects/${ID}/`)
      return Promise.resolve({ data: { id: ID, name: 'Atlas', lifecycle: 'active' } });
    if (url === `/projects/${ID}/members/`) return Promise.resolve({ data: [{ id: 'm', role }] });
    if (url === `/projects/${ID}/status-summary/`)
      return Promise.resolve({
        data: {
          health_band: band,
          health_band_source: engine === band ? 'derived' : 'reported',
          band_basis: 'p80_vs_commitment',
          engine_band: engine,
          health_reason: reason,
        },
      });
    return Promise.resolve({
      data: { count: 0, next: null, previous: null, results: [], areas: [] },
    });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/projects/${ID}/board`]}>
        <Where />
        <Routes>
          <Route path="projects/:projectId/*" element={<ContextHeader2 />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const chip = () => screen.findByTestId('shell2-health');
const dialog = () => screen.queryByRole('dialog', { name: 'Why health is not computable' });

async function openPopover() {
  const user = userEvent.setup();
  await user.click(await chip());
  return { user, panel: within(dialog()!) };
}

describe('header "Not computable" help (#5655)', () => {
  it.each([
    ['no_commitment', 'Not computable. No commitment date to measure against.'],
    ['no_forecast', 'Not computable. No forecast to measure yet.'],
  ] as const)('names the reason and explains it on hover: %s', async (reason, name) => {
    renderHeader({ reason });
    const trigger = await chip();
    expect(trigger).toHaveAccessibleName(name);
    expect(trigger).toHaveTextContent('Not computable');
    await userEvent.setup().hover(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent(HEALTH_REASON_HELP[reason]);
  });

  it('explains it on keyboard focus', async () => {
    renderHeader();
    const trigger = await chip();
    const user = userEvent.setup();
    while (document.activeElement !== trigger) await user.tab();
    expect(screen.getByRole('tooltip')).toHaveTextContent(HEALTH_REASON_HELP.no_commitment);
  });

  it('opens from the keyboard without the tooltip, and Escape returns to the chip', async () => {
    renderHeader();
    const trigger = await chip();
    const user = userEvent.setup();
    while (document.activeElement !== trigger) await user.tab();
    await user.keyboard('{Enter}');
    expect(dialog()).toHaveFocus();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(dialog()).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    // Back on the chip, the same words do not reappear over it.
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('keeps the tooltip suppressed while open, even under the pointer', async () => {
    renderHeader();
    const { user } = await openPopover();
    // Leave and come back: the click left the pointer on the chip, so no enter would fire.
    await user.unhover(await chip());
    await user.hover(await chip());
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('closes and returns to the chip when Shift+Tab leaves the panel', async () => {
    renderHeader();
    const { user } = await openPopover();
    await user.tab({ shift: true });
    expect(dialog()).not.toBeInTheDocument();
    expect(await chip()).toHaveFocus();
  });

  it.each([ROLE_ADMIN, ROLE_OWNER])('offers Set commitment to role %i', async (role) => {
    renderHeader({ role });
    const { user, panel } = await openPopover();
    expect(panel.getByText(HEALTH_REASON_HELP.no_commitment)).toBeInTheDocument();
    await user.click(await panel.findByRole('button', { name: 'Set commitment' }));
    expect(screen.getByTestId('where')).toHaveTextContent(`/projects/${ID}/overview?commitment=1`);
    expect(dialog()).not.toBeInTheDocument();
  });

  it.each([ROLE_MEMBER, ROLE_SCHEDULER])('tells role %i who can set it', async (role) => {
    renderHeader({ role });
    const { panel } = await openPopover();
    expect(
      await panel.findByText('A Project Manager or Project Admin can set the commitment date.'),
    ).toBeInTheDocument();
    expect(panel.queryByRole('button')).not.toBeInTheDocument();
  });

  it('leads a role that can run the forecast to the Forecast page', async () => {
    renderHeader({ reason: 'no_forecast', role: ROLE_SCHEDULER });
    const { user, panel } = await openPopover();
    const link = await panel.findByRole('link', { name: 'Run the forecast' });
    expect(panel.queryByRole('button')).not.toBeInTheDocument();
    await user.click(link);
    expect(screen.getByTestId('where')).toHaveTextContent(`/projects/${ID}/forecast`);
    expect(dialog()).not.toBeInTheDocument();
  });

  it('tells a role that cannot run the forecast who can', async () => {
    renderHeader({ reason: 'no_forecast', role: ROLE_MEMBER });
    const { panel } = await openPopover();
    expect(
      await panel.findByText('A Resource Manager, Project Manager or Project Admin can run it.'),
    ).toBeInTheDocument();
    expect(panel.queryByRole('link')).not.toBeInTheDocument();
  });

  it.each([
    ['on_track', 'On track'],
    ['at_risk', 'At risk'],
    ['critical', 'Critical'],
    ['not_computable', 'Not computable'],
  ])('leaves a %s chip with no reason as a plain chip', async (band, word) => {
    renderHeader({ band, reason: null });
    const plain = await chip();
    expect(plain).toHaveTextContent(word);
    expect(plain.tagName).toBe('SPAN');
    await waitFor(() => expect(screen.queryByRole('button', { name: word })).toBeNull());
  });

  // A PM's report decides the band while the server still says why the engine has none.
  it('leaves a reported band as a plain chip even when a reason is sent', async () => {
    renderHeader({ band: 'critical', engine: 'not_computable', reason: 'no_commitment' });
    const plain = await chip();
    expect(plain).toHaveTextContent('Critical');
    expect(plain.tagName).toBe('SPAN');
    expect(screen.queryByRole('button', { name: /Not computable/ })).not.toBeInTheDocument();
  });
});
