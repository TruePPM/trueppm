import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ContextHeader2 } from './ContextHeader2';

const { get } = vi.hoisted(() => ({ get: vi.fn<(url: string) => Promise<unknown>>() }));
vi.mock('@/api/client', () => ({ apiClient: { get, post: vi.fn(), patch: vi.fn() } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: '1', hidden_views: [] }, isLoading: false }),
}));

const ID = '11111111-1111-4111-8111-111111111111';

const EMPTY = { count: 0, next: null, previous: null, results: [], areas: [] };

function renderHeader(lifecycle: 'draft' | 'active', views: object = EMPTY) {
  get.mockImplementation((url) =>
    Promise.resolve({
      data:
        url === `/projects/${ID}/`
          ? { id: ID, name: 'Atlas', my_role: 100, lifecycle }
          : url === `/projects/${ID}/views/`
            ? views
            : EMPTY,
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/projects/${ID}/board`]}>
        <Routes>
          <Route path="projects/:projectId/*" element={<ContextHeader2 />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('project header plan state (#4758)', () => {
  it('marks a draft project on every view', async () => {
    renderHeader('draft');
    await screen.findByTestId('shell2-context-title');
    expect(screen.getByText('Draft')).toBeInTheDocument();
  });

  it('marks nothing once the plan is committed', async () => {
    renderHeader('active');
    await screen.findByTestId('shell2-context-title');
    expect(screen.queryByText('Draft')).not.toBeInTheDocument();
  });
});

describe('project header More menu (ADR-1478)', () => {
  it('says a view is hidden by the project default', async () => {
    renderHeader('active', {
      views: [
        {
          key: 'risk',
          visible: false,
          source: 'project',
          binding: 'advisory',
          lens: null,
          at: null,
        },
      ],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'More' }));
    expect(await screen.findByText('Hidden by project default')).toBeInTheDocument();
  });
});
