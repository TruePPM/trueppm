import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ProjectIndexRedirect } from './router';

const areas = vi.hoisted(() => ({ off: new Set<string>(), isSettling: false }));
vi.mock('@/features/capabilities/useCapabilities', async () => {
  const { areaForPath } = await import('@/lib/capabilities');
  return {
    useCapabilities: () => ({
      isPathOff: (path: string) => areas.off.has(areaForPath(path) ?? ''),
      isSettling: areas.isSettling,
    }),
  };
});
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/features/shell/useVisibleProjectViews', () => ({
  useVisibleProjectViews: () => ({
    visibleViews: new Set(['overview', 'board']),
    isPending: false,
    isError: false,
    roleLoading: false,
  }),
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { role_context: 'scrum_master' }, isLoading: false }),
}));

function Where() {
  return <p>at {useLocation().pathname}</p>;
}

function open() {
  return render(
    <MemoryRouter initialEntries={['/projects/p1']}>
      <Routes>
        <Route path="/projects/:projectId">
          <Route index element={<ProjectIndexRedirect />} />
          <Route path="*" element={<Where />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectIndexRedirect with a workspace area off (ADR-1460)', () => {
  it('opens a Scrum Master on the Board while Agile is on', () => {
    areas.off = new Set();
    open();
    expect(screen.getByText('at /projects/p1/board')).toBeInTheDocument();
  });

  it('opens them on the Dashboard while Agile is off', () => {
    areas.off = new Set(['agile']);
    open();
    expect(screen.getByText('at /projects/p1/overview')).toBeInTheDocument();
  });

  it('holds until the switches have been read', () => {
    areas.off = new Set();
    areas.isSettling = true;
    open();
    expect(screen.queryByText(/^at /)).not.toBeInTheDocument();
    areas.isSettling = false;
  });
});
