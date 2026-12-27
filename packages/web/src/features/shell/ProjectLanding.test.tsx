import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { ProjectLanding } from './ProjectLanding';
import { writeLastProjectView } from './lastProjectView';

const project = vi.fn();
const views = vi.fn();
const grouped = vi.fn();
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { hidden_views: [] } }),
}));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({ isPathOff: () => false, isSettling: false }),
}));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useProject', () => ({ useProject: () => project() as unknown }));
vi.mock('@/hooks/useProjectViews', () => ({ useProjectViews: () => views() as unknown }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: 300, isLoading: false }),
}));
vi.mock('./useGroupedProjectViews', () => ({
  useGroupedProjectViews: () => grouped() as unknown,
}));

const user = { id: 'u1', role_context: 'scrum_master', hidden_views: [] } as unknown as CurrentUser;

function Probe() {
  return <p data-testid="at">{useLocation().pathname}</p>;
}

function open() {
  render(
    <MemoryRouter initialEntries={['/projects/p1']}>
      <Routes>
        <Route path="/projects/p1" element={<ProjectLanding user={user} />} />
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  project.mockReturnValue({ isPending: false, isError: false });
  views.mockReturnValue({ isPending: false });
  grouped.mockReturnValue({
    groups: [{ visibleViews: ['overview', 'board', 'product-backlog'] }],
    allows: () => true,
  });
});

describe('ProjectLanding', () => {
  it('opens the last view used on the project', () => {
    writeLastProjectView('u1', 'p1', 'product-backlog');
    open();
    expect(screen.getByTestId('at')).toHaveTextContent('/projects/p1/product-backlog');
  });

  it('falls back to the lens default when the last view is now hidden', () => {
    writeLastProjectView('u1', 'p1', 'sprints');
    open();
    expect(screen.getByTestId('at')).toHaveTextContent('/projects/p1/board');
  });

  it('holds until the project is known, so nothing flashes', () => {
    project.mockReturnValue({ isPending: true, isError: false });
    open();
    expect(screen.queryByTestId('at')).toBeNull();
  });

  it('follows the server-resolved view set in shell v2', () => {
    setFeatureFlag(SHELL_V2_FLAG, true);
    writeLastProjectView('u1', 'p1', 'board');
    views.mockReturnValue({
      isPending: false,
      data: { views: [{ key: 'board', visible: false }] },
    });
    open();
    expect(screen.getByTestId('at')).toHaveTextContent('/projects/p1/overview');
  });
});
