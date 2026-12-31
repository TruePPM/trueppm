import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setFeatureFlag } from '@/lib/featureFlags';
import { useSettingsSaveStore } from '../hooks/useSettingsSaveStore';
import { ProjectBudgetPage } from './ProjectBudgetPage';

const h = vi.hoisted(() => ({
  role: 300 as number | null,
  cost: {} as Record<string, unknown>,
  urls: [] as string[],
  patches: [] as unknown[],
  getError: null as Error | null,
  roleError: false,
  retryRole: vi.fn(),
}));

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({
    role: h.role,
    isLoading: false,
    isError: h.roleError,
    refetch: h.retryRole,
  }),
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { workspace_role: 300 }, isLoading: false }),
}));
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (url: string) => {
      h.urls.push(url);
      return h.getError ? Promise.reject(h.getError) : Promise.resolve({ data: { ...h.cost } });
    },
    patch: (_url: string, body: { budget?: string | null; show_cost_on_share_links?: boolean }) => {
      h.patches.push(body);
      // One mock answers the cost read and the project read, so both fields live here.
      h.cost = {
        ...h.cost,
        ...body,
        ...(body.budget ? { budget: `${body.budget}.00` } : {}),
      };
      return Promise.resolve({ data: {} });
    },
  },
}));

const COST = {
  currency: 'EUR',
  budget: '250000.00',
  actual_cost: '121000.75',
  cost_computable: true,
  priced_hours: '1240.00',
  missing_rate_count: 0,
  cost_people_count: 3,
};

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectBudgetPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const section = () => Object.values(useSettingsSaveStore.getState().sections)[0];

beforeEach(() => {
  localStorage.clear();
  h.role = 300;
  h.cost = COST;
  h.urls = [];
  h.patches = [];
  h.getError = null;
  h.roleError = false;
  h.retryRole.mockReset();
});

describe('ProjectBudgetPage', () => {
  it('claims the Overview comparison only for the shell that draws it', async () => {
    setFeatureFlag('shell_v2', false);
    const { unmount } = renderPage();
    expect(await screen.findByText(/In the new layout, the Overview/)).toBeVisible();
    unmount();
    setFeatureFlag('shell_v2', true);
    renderPage();
    expect(await screen.findByText(/project\. The Overview compares it/)).toBeVisible();
  });

  it('shows the budget, actual cost, currency and who sees cost', async () => {
    renderPage();
    expect(await screen.findByLabelText('Budget in EUR')).toHaveValue('250000');
    expect(screen.getByTestId('budget-actual')).toHaveTextContent('€121,000.75');
    expect(screen.getByTestId('budget-currency')).toHaveTextContent('EUR');
    expect(screen.getAllByTestId('cost-rates-note')).toHaveLength(1);
    expect(
      screen.getByText(/Project Managers and Project Admins\. Nobody else/),
    ).toBeInTheDocument();
    // One editable field: actual cost and the currency are read-only.
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(section().dirty).toBe(false);
  });

  it('saves only the budget and settles on what the server stored', async () => {
    renderPage();
    const input = await screen.findByLabelText('Budget in EUR');
    await userEvent.clear(input);
    await userEvent.type(input, '300000');
    expect(section().dirty).toBe(true);
    await act(async () => section().onSave());
    expect(h.patches).toEqual([{ budget: '300000' }]);
    expect(input).toHaveValue('300000');
    await waitFor(() => expect(section().dirty).toBe(false));
  });

  it('clears the budget when the box is emptied', async () => {
    renderPage();
    await userEvent.clear(await screen.findByLabelText('Budget in EUR'));
    await act(async () => section().onSave());
    expect(h.patches).toEqual([{ budget: null }]);
  });

  it('refuses a malformed amount without calling the server, and reset clears it', async () => {
    renderPage();
    const input = await screen.findByLabelText('Budget in EUR');
    await userEvent.clear(input);
    await userEvent.type(input, '1,5');
    await act(async () => {
      await expect(section().onSave()).rejects.toThrow('without commas');
    });
    expect(h.patches).toEqual([]);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Enter an amount without commas');
    act(() => section().onReset());
    expect(input).toHaveValue('250000');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('claims no current rates beside an actual that is expenses alone (#5592)', async () => {
    h.cost = { ...COST, priced_hours: '0.00' };
    renderPage();
    expect(await screen.findByTestId('budget-actual')).toBeInTheDocument();
    expect(screen.queryByTestId('cost-rates-note')).not.toBeInTheDocument();
  });

  it('names the missing rates instead of an actual cost', async () => {
    h.cost = { ...COST, cost_computable: false, missing_rate_count: 2 };
    renderPage();
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'no cost rates are set for 2 of 3 people',
    );
    expect(screen.queryByTestId('budget-actual')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cost-rates-note')).not.toBeInTheDocument();
  });

  it.each([null, 200])('asks for nothing and says who to ask at project role %s', (role) => {
    h.role = role;
    renderPage();
    expect(screen.getByText(/Only this project’s Project Managers/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(h.urls).toEqual([]);
  });

  it('offers a retry, not a refusal, when the role read fails', async () => {
    h.role = null;
    h.roleError = true;
    renderPage();
    expect(screen.queryByText(/Only this project’s Project Managers/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(h.retryRole).toHaveBeenCalledOnce();
    expect(h.urls).toEqual([]);
  });

  it('offers a retry when the read fails', async () => {
    h.getError = new Error('boom');
    renderPage();
    expect(await screen.findByText('Budget didn’t load')).toBeInTheDocument();
    h.getError = null;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Budget in EUR')).toBeInTheDocument();
  });
});

describe('Show cost on share links (#4810)', () => {
  const toggle = () => screen.findByRole('switch', { name: 'Show cost on share links' });

  it('is off by default and saves only itself', async () => {
    renderPage();
    await waitFor(async () => expect(await toggle()).toBeEnabled());
    expect(await toggle()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/removes cost from every link at once/)).toBeVisible();
    await userEvent.click(await toggle());
    expect(section().dirty).toBe(true);
    // Nothing is published by the click alone.
    expect(h.patches).toEqual([]);
    await act(async () => section().onSave());
    expect(h.patches).toEqual([{ show_cost_on_share_links: true }]);
    await waitFor(() => expect(section().dirty).toBe(false));
    expect(await toggle()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/anyone holding a status-update link that shows cost/)).toBeVisible();
  });

  it('a budget edit never restates the setting, and Discard puts the switch back', async () => {
    h.cost = { ...COST, show_cost_on_share_links: true };
    renderPage();
    await waitFor(async () => expect(await toggle()).toHaveAttribute('aria-checked', 'true'));
    const input = screen.getByLabelText('Budget in EUR');
    await userEvent.clear(input);
    await userEvent.type(input, '300000');
    await act(async () => section().onSave());
    expect(h.patches).toEqual([{ budget: '300000' }]);
    await userEvent.click(await toggle());
    act(() => section().onReset());
    expect(await toggle()).toHaveAttribute('aria-checked', 'true');
  });
});
