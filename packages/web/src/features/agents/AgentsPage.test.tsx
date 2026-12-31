import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { renderWithRouter } from '@/test/utils';
import type { AgentDetail, AgentRow } from '@/api/types';
import { AgentsPage } from './AgentsPage';

const m = vi.hoisted(() => ({
  agents: vi.fn(),
  agent: vi.fn(),
  verify: vi.fn(),
  control: vi.fn(),
  scope: vi.fn(),
}));

vi.mock('./useAgents', () => ({
  useAgents: m.agents,
  useAgent: m.agent,
  useAgentAuditVerify: m.verify,
  useAgentControl: () => ({ mutate: m.control, isPending: false, isError: false }),
  useEditAgentScope: () => ({ mutate: m.scope, isPending: false, isError: false }),
}));

const AREAS = [
  { key: 'schedule', label: 'Schedule & tasks', covers: 'Projects, tasks and forecasts.' },
  { key: 'dependencies', label: 'Dependencies', covers: 'Dependency links and the driving chain.' },
  { key: 'resources', label: 'Resources', covers: 'Project cost and task assignments.' },
  { key: 'baselines', label: 'Baselines', covers: 'Baselines and their task snapshots.' },
];
const READ_ALL = {
  schedule: 'read',
  dependencies: 'read',
  resources: 'read',
  baselines: 'read',
} as const;

function row(overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: 'ag1',
    name: 'Claude',
    token_prefix: 'ab12cd34',
    principal: { id: 1, name: 'Priya Shah' },
    created_at: '2026-11-01T00:00:00Z',
    last_used_at: null,
    expires_at: null,
    revoked_at: null,
    paused: null,
    scope: { ...READ_ALL },
    effective_scope: { ...READ_ALL },
    last_action: {
      occurred_at: '2026-11-22T10:00:00Z',
      verdict: 'allowed',
      summary: 'MCP GET overview',
      redacted: false,
    },
    refusals_7d: 2,
    programs: [{ id: 'pg1', name: 'Atlas' }],
    can_manage: true,
    ...overrides,
  };
}

function detail(overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    ...row(),
    recent_actions: [
      {
        id: 'x1',
        occurred_at: '2026-11-22T10:00:00Z',
        actor_kind: 'mcp_token',
        action: 'projects:project-overview',
        verdict: 'refused',
        constraint: 'capability_scope',
        summary: 'MCP GET projects:project-overview — refused (403)',
        redacted: false,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.verify.mockReturnValue({
    data: {
      ok: true,
      record_count: 42,
      checked_at: new Date().toISOString(),
      anchor: 'genesis',
      break_sequence: null,
    },
    isLoading: false,
    isError: false,
  });
  m.agents.mockReturnValue({
    data: {
      agents: [row()],
      truncated: false,
      areas: AREAS,
      grantable_levels: ['none', 'read', 'propose'],
      can_verify_log: true,
    },
    isLoading: false,
    isError: false,
  });
  m.agent.mockReturnValue({ data: detail(), isLoading: false, isError: false, refetch: vi.fn() });
});

describe('AgentsPage', () => {
  it('lists agents with who they act for, scope in words, refusals and the verified line', () => {
    renderWithRouter(<AgentsPage />);
    const list = screen.getByRole('list', { name: 'Agents' });
    expect(within(list).getByText('Acts for Priya Shah')).toBeTruthy();
    expect(within(list).getByText('Reads everything')).toBeTruthy();
    expect(within(list).getByText('2 refused in 7 days')).toBeTruthy();
    expect(screen.getByTestId('agents-verified').textContent).toMatch(
      /Action log verified · 42 records/,
    );
  });

  it('shows the scope matrix with Dry run and a disabled Write column', () => {
    renderWithRouter(<AgentsPage />);
    expect(screen.getByRole('columnheader', { name: 'Dry run' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /Write\s*Ships in 0.6/ })).toBeTruthy();
    // Read-only states glyph and word; only the editor renders boxes.
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByText(/Proposals land in your Inbox/)).toBeNull();
  });

  it('keeps every Write box disabled while editing the scope', () => {
    renderWithRouter(<AgentsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit scope' }));
    const writes = screen.getAllByRole('checkbox', { name: /: Write$/ });
    expect(writes.length).toBeGreaterThan(0);
    for (const cb of writes) {
      expect(cb).toBeDisabled();
      expect(cb).not.toBeChecked();
    }
  });

  it('pauses through the API and never decides locally', () => {
    renderWithRouter(<AgentsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(m.control).toHaveBeenCalledWith({ action: 'pause' });
  });

  it('edits scope: Dry run implies Read, and Save sends the draft', () => {
    renderWithRouter(<AgentsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit scope' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Dependencies: Dry run' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Resources: Read' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save scope' }));
    expect(m.scope.mock.calls[0][0]).toEqual({
      scope: { schedule: 'read', dependencies: 'propose', resources: 'none', baselines: 'read' },
    });
  });

  it('omits the verified line for a viewer who is not a workspace Admin', () => {
    m.agents.mockReturnValue({
      data: {
        agents: [row()],
        truncated: false,
        areas: AREAS,
        grantable_levels: ['none', 'read', 'propose'],
        can_verify_log: false,
      },
      isLoading: false,
      isError: false,
    });
    renderWithRouter(<AgentsPage />);
    expect(screen.queryByTestId('agents-verified')).toBeNull();
    expect(m.verify).not.toHaveBeenCalled();
  });

  it('says what each area covers, in the server words', () => {
    renderWithRouter(<AgentsPage />);
    expect(
      screen.getByRole('rowheader', { name: /Resources\s*Project cost and task assignments/ }),
    ).toBeTruthy();
    expect(screen.getByTestId('agents-export-note').textContent).toMatch(
      /exports carry every area, so they need Read on all four/,
    );
  });

  it('keeps a stored level above the ceiling and lets the person lower it', () => {
    const scope = { ...READ_ALL, dependencies: 'propose' as const };
    m.agent.mockReturnValue({
      data: detail({ scope, effective_scope: { ...READ_ALL } }),
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    renderWithRouter(<AgentsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit scope' }));
    const dry = screen.getByRole('checkbox', { name: 'Dependencies: Dry run' });
    expect(dry).toBeChecked();
    fireEvent.click(dry);
    fireEvent.click(screen.getByRole('button', { name: 'Save scope' }));
    expect(m.scope.mock.calls[0][0]).toEqual({
      scope: { ...READ_ALL, dependencies: 'read' },
    });
  });

  it('asks before revoking', () => {
    renderWithRouter(<AgentsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke token' }));
    expect(m.control).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke now' }));
    expect(m.control.mock.calls[0][0]).toEqual({ action: 'revoke' });
  });

  it('shows a refused action as a neutral chip naming the guard', () => {
    renderWithRouter(<AgentsPage />);
    const recent = screen.getByRole('list', { name: 'Recent actions' });
    expect(within(recent).getByText('Refused')).toBeTruthy();
    expect(within(recent).getByText(/outside scope/)).toBeTruthy();
  });

  it('hides controls for an agent the viewer cannot manage, and names who paused it', () => {
    m.agent.mockReturnValue({
      data: detail({
        can_manage: false,
        paused: { paused_at: '2026-11-22T10:00:00Z', paused_by: { id: 9, name: 'Diego Alvarez' } },
      }),
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    renderWithRouter(<AgentsPage />);
    expect(screen.queryByRole('button', { name: /Pause|Resume/ })).toBeNull();
    expect(screen.getByText(/Paused by Diego Alvarez/)).toBeTruthy();
  });

  it('says when the server capped the list, and is silent otherwise', () => {
    const { unmount } = renderWithRouter(<AgentsPage />);
    expect(screen.queryByText(/More exist than this list carries/)).toBeNull();
    unmount();
    m.agents.mockReturnValue({
      data: {
        agents: [row()],
        truncated: true,
        areas: AREAS,
        grantable_levels: ['none', 'read', 'propose'],
      },
      isLoading: false,
      isError: false,
    });
    renderWithRouter(<AgentsPage />);
    expect(screen.getByText(/Showing the first 1 agents/)).toBeTruthy();
  });

  it('does not claim a Dry run verdict is recorded before plan mode ships', () => {
    renderWithRouter(<AgentsPage />);
    expect(screen.queryByText(/recorded in the action log/)).toBeNull();
    expect(screen.getByText(/takes effect when plan mode ships/)).toBeTruthy();
  });

  it('renders the empty and error states', () => {
    m.agents.mockReturnValue({
      data: { agents: [], truncated: false, areas: AREAS, grantable_levels: [] },
      isLoading: false,
      isError: false,
    });
    const { unmount } = renderWithRouter(<AgentsPage />);
    expect(screen.getByText('No agents configured')).toBeTruthy();
    unmount();
    m.agents.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error('x'),
      refetch: vi.fn(),
    });
    renderWithRouter(<AgentsPage />);
    expect(screen.getByText('Agents could not be loaded.')).toBeTruthy();
  });

  describe('on a phone (Pass 5 frame 5A-5)', () => {
    beforeEach(() => {
      // Every min-width query fails: useBreakpoint reports the phone tier.
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }));
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('collapses the grid into one row per area, headed by who the agent acts for', () => {
      renderWithRouter(<AgentsPage />);
      expect(screen.queryByRole('table')).toBeNull();
      const list = screen.getByRole('list', { name: 'Capability scope for Claude' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(AREAS.length);
      expect(screen.getByText('Claude · acts for Priya Shah')).toBeTruthy();
      expect(
        screen.getByText(
          /Write ships in 0.6. An agent can never have more than the person it acts for./,
        ),
      ).toBeTruthy();
    });

    it('edits Read and Dry run as switches and never renders Write as a control', () => {
      renderWithRouter(<AgentsPage />);
      const list = screen.getByRole('list', { name: 'Capability scope for Claude' });
      for (const item of within(list).getAllByRole('listitem')) {
        expect(within(item).getByText(/Ships in 0.6/)).toBeTruthy();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Edit scope' }));
      expect(screen.getAllByRole('switch')).toHaveLength(AREAS.length * 2);
      expect(screen.queryAllByRole('switch', { name: /Write/ })).toHaveLength(0);
      expect(screen.queryAllByRole('checkbox', { name: /Write/ })).toHaveLength(0);
      fireEvent.click(screen.getByRole('switch', { name: 'Dry run · Off, Dependencies' }));
      fireEvent.click(screen.getByRole('switch', { name: 'Read · On, Resources' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save scope' }));
      expect(m.scope.mock.calls[0][0]).toEqual({
        scope: { schedule: 'read', dependencies: 'propose', resources: 'none', baselines: 'read' },
      });
    });
  });

  describe('opened from a refused-agent Inbox item (#5110)', () => {
    function twoAgents() {
      m.agents.mockReturnValue({
        data: {
          agents: [row(), row({ id: 'ag2', name: 'Cursor', token_prefix: 'ff00ee11' })],
          truncated: false,
          areas: AREAS,
          grantable_levels: ['none', 'read', 'propose'],
          can_verify_log: true,
        },
        isLoading: false,
        isError: false,
      });
    }

    it('selects the agent the item names', () => {
      twoAgents();
      renderWithRouter(<AgentsPage />, { initialEntries: ['/agents?agent=ag2'] });
      expect(m.agent).toHaveBeenLastCalledWith('ag2');
      const list = screen.getByRole('list', { name: 'Agents' });
      expect(within(list).getByRole('button', { current: true }).textContent).toMatch(/Cursor/);
      expect(screen.getByTestId('agents-requested-notice').textContent).toBe('');
    });

    it('lets the person pick another agent afterwards', () => {
      twoAgents();
      renderWithRouter(<AgentsPage />, { initialEntries: ['/agents?agent=ag2'] });
      const list = screen.getByRole('list', { name: 'Agents' });
      fireEvent.click(within(list).getByText('Claude'));
      expect(m.agent).toHaveBeenLastCalledWith('ag1');
    });

    it('says so when the agent is no longer listed, and shows the first one', () => {
      twoAgents();
      renderWithRouter(<AgentsPage />, { initialEntries: ['/agents?agent=gone'] });
      expect(screen.getByTestId('agents-requested-notice').textContent).toMatch(
        /The agent from your Inbox item is no longer on this list/,
      );
      expect(m.agent).toHaveBeenLastCalledWith('ag1');
    });

    it('says only that the list is partial when the server truncated it', () => {
      m.agents.mockReturnValue({
        data: {
          agents: [row(), row({ id: 'ag2', name: 'Cursor', token_prefix: 'ff00ee11' })],
          truncated: true,
          areas: AREAS,
          grantable_levels: ['none', 'read', 'propose'],
          can_verify_log: true,
        },
        isLoading: false,
        isError: false,
      });
      renderWithRouter(<AgentsPage />, { initialEntries: ['/agents?agent=past-the-cap'] });
      const notice = screen.getByTestId('agents-requested-notice');
      expect(notice.textContent).toMatch(/not among the first 2 agents this list shows/);
      expect(notice.textContent).not.toMatch(/no longer on this list|revoked/);
    });

    it('mounts the live region empty while loading, then fills it', () => {
      m.agents.mockReturnValue({ data: undefined, isLoading: true, isError: false });
      const client = new QueryClient();
      const tree = () => (
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/agents?agent=gone']}>
            <AgentsPage />
          </MemoryRouter>
        </QueryClientProvider>
      );
      const { rerender } = render(tree());
      const loading = screen.getByTestId('agents-requested-notice');
      expect(loading.getAttribute('role')).toBe('status');
      expect(loading.textContent).toBe('');
      twoAgents();
      rerender(tree());
      const loaded = screen.getByTestId('agents-requested-notice');
      expect(loaded).toBe(loading);
      expect(loaded.textContent).toMatch(/no longer on this list/);
    });
  });
});
