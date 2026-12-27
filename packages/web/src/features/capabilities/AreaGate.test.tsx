import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AreaGate, LocationAreaGate } from './AreaGate';

const settings = vi.hoisted(() => ({ data: undefined as unknown }));
const account = vi.hoisted(() => ({ user: null as unknown }));
vi.mock('@/features/settings/hooks/useWorkspaceSettings', () => ({
  useWorkspaceSettings: () => ({ data: settings.data }),
}));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: account.user }) }));
vi.mock('@/hooks/useUserDateFormat', () => ({
  useUserDateFormat: () => ({ formatInstantDate: () => 'Dec 1' }),
}));

const renderGate = () =>
  render(
    <MemoryRouter>
      <AreaGate area="agile">
        <p>the board</p>
      </AreaGate>
    </MemoryRouter>,
  );

const off = {
  name: 'Acme',
  capabilities: [
    {
      key: 'agile',
      enabled: false,
      enforced: false,
      changed_by: 'Dana',
      changed_at: '2026-12-01T00:00:00Z',
    },
  ],
};

describe('AreaGate', () => {
  beforeEach(() => {
    settings.data = undefined;
    account.user = { workspace_role: 100 };
  });

  it('fails open while the switches are unread', () => {
    renderGate();
    expect(screen.getByText('the board')).toBeInTheDocument();
  });

  it('explains an off area to a member without a settings link', () => {
    settings.data = off;
    renderGate();
    expect(screen.queryByText('the board')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Agile is off in Acme' })).toBeInTheDocument();
    expect(screen.getByText('Ask a workspace admin to turn it on.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Manage areas' })).not.toBeInTheDocument();
  });

  it('gives a workspace admin the link and who turned it off', () => {
    settings.data = off;
    account.user = { workspace_role: 300 };
    renderGate();
    expect(screen.getByRole('link', { name: 'Manage areas' })).toHaveAttribute(
      'href',
      '/settings#areas',
    );
    expect(screen.getByText('Turned off Dec 1 by Dana.')).toBeInTheDocument();
  });
});

describe('LocationAreaGate', () => {
  const at = (entry: string) =>
    render(
      <MemoryRouter initialEntries={[entry]}>
        <LocationAreaGate>
          <p>the page</p>
        </LocationAreaGate>
      </MemoryRouter>,
    );
  const offOnly = (key: string) => ({ name: 'Acme', capabilities: [{ key, enabled: false }] });

  it('keeps the approval queue reachable while Resources is off', () => {
    settings.data = offOnly('resources');
    at('/people?view=timesheets');
    expect(screen.getByText('the page')).toBeInTheDocument();
  });

  it('explains the queue while Time & cost is off', () => {
    settings.data = offOnly('time_cost');
    at('/people?view=timesheets');
    expect(screen.getByRole('heading', { name: 'Time & cost is off in Acme' })).toBeInTheDocument();
  });
});
