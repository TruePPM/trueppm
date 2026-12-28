import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { ResourcesPage } from './ResourcesPage';

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, patch: vi.fn(), delete: vi.fn() },
}));
const userRef = vi.hoisted(() => ({ user: undefined as { workspace_role: number } | undefined }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: userRef.user }) }));

const wire = (id: string, name: string) => ({
  id,
  server_version: 1,
  name,
  job_role: '',
  calendar: null,
  max_units: '1.00',
  is_deleted: false,
  skills: [],
});

const paginated = (results: object[]) => ({
  data: { count: results.length, next: null, previous: null, results },
});

const isList = (url: string) => url.startsWith('/resources/?');

function serve(list: () => object[], detail: Record<string, object> = {}) {
  getMock.mockImplementation((url: string) => {
    if (isList(url)) return Promise.resolve(paginated(list()));
    const id = /^\/resources\/([^/]+)\/$/.exec(url)?.[1];
    if (id) {
      if (detail[id]) return Promise.resolve({ data: detail[id] });
      return Promise.reject(
        Object.assign(new Error('not found'), { isAxiosError: true, response: { status: 404 } }),
      );
    }
    return Promise.resolve(paginated([]));
  });
}

function Url() {
  return <output data-testid="url">{useLocation().search}</output>;
}

function renderPage(path = '/resources') {
  return renderWithProvidersAndRouter(
    <>
      <ResourcesPage />
      <Url />
    </>,
    { initialEntries: [path] },
  );
}

const url = () => screen.getByTestId('url').textContent;

// The detail panel loads assignments after the person renders. A test that ends before
// then updates the tree outside act(), which fails the run (#3443).
const assignmentsLoaded = () => screen.findByText('No current assignments.');

// The router applies location changes in a React transition, so the page can render the
// new selection before the URL catches up. Wait for any URL the page itself writes.
// Testing Library's waitFor, not vi.waitFor: only the former suspends the act environment,
// so a query that resolves during the wait is not reported as an act() warning.
const expectUrl = (search: string) => waitFor(() => expect(url()).toBe(search));

beforeEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  userRef.user = { workspace_role: 300 };
});

describe('ResourcesPage selection (#2188)', () => {
  it('shows a linked person who is beyond the loaded page and leaves the URL alone', async () => {
    serve(() => [wire('res-1', 'Alice')], { 'res-X': wire('res-X', 'Xavier') });
    renderPage('/resources?person=res-X');

    expect(await screen.findByDisplayValue('Xavier')).toBeInTheDocument();
    expect(url()).toBe('?person=res-X');
    await assignmentsLoaded();
  });

  it('falls back to the first person on a 404 and drops the stale param', async () => {
    serve(() => [wire('res-1', 'Alice')]);
    renderPage('/resources?person=gone');

    expect(await screen.findByDisplayValue('Alice')).toBeInTheDocument();
    await expectUrl('');
    await assignmentsLoaded();
  });

  it('auto-selects on a plain load without writing the param', async () => {
    serve(() => [wire('res-1', 'Alice')]);
    renderPage();

    expect(await screen.findByDisplayValue('Alice')).toBeInTheDocument();
    expect(url()).toBe('');
    await assignmentsLoaded();
  });

  it('keeps a person created from an empty catalog selected', async () => {
    const user = userEvent.setup();
    let people: object[] = [];
    serve(() => people);
    postMock.mockImplementation(() => {
      // The refetch orders someone else first, so a reselect would be visible.
      people = [wire('res-0', 'Aaron'), wire('res-new', 'Maria')];
      return Promise.resolve({ data: wire('res-new', 'Maria') });
    });
    renderPage();

    await user.click(await screen.findByRole('button', { name: '+ Add your first resource' }));
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Maria');
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    expect(await screen.findByRole('button', { name: /Maria/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByDisplayValue('Maria')).toBeInTheDocument();
    await expectUrl('?person=res-new');
    await assignmentsLoaded();
  });

  it('keeps a new person who sorts past the loaded page selected', async () => {
    const user = userEvent.setup();
    serve(() => [wire('res-1', 'Alice')]);
    postMock.mockResolvedValue({ data: wire('res-new', 'Zed') });
    renderPage();

    await screen.findByDisplayValue('Alice');
    await user.click(screen.getByRole('button', { name: '+ Add resource' }));
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Zed');
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    expect(await screen.findByDisplayValue('Zed')).toBeInTheDocument();
    await expectUrl('?person=res-new');
    await assignmentsLoaded();
  });

  it('keeps the selected person when a search excludes them', async () => {
    const user = userEvent.setup();
    let people = [wire('res-1', 'Alice'), wire('res-2', 'Bob')];
    serve(() => people, { 'res-2': wire('res-2', 'Bob') });
    renderPage();

    await user.click(await screen.findByRole('button', { name: /Bob/ }));
    people = [wire('res-1', 'Alice')];
    await user.type(screen.getByRole('searchbox', { name: 'Search the Directory' }), 'Ali');

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Bob/ })).not.toBeInTheDocument(),
    );
    expect(await screen.findByDisplayValue('Bob')).toBeInTheDocument();
    expect(url()).toBe('?person=res-2');
    await assignmentsLoaded();
  });

  it('does not reselect someone else when a later by-id lookup 404s', async () => {
    const user = userEvent.setup();
    let people = [wire('res-1', 'Alice'), wire('res-2', 'Bob')];
    serve(() => people);
    renderPage();

    await user.click(await screen.findByRole('button', { name: /Bob/ }));
    people = [wire('res-1', 'Alice')];
    await user.type(screen.getByRole('searchbox', { name: 'Search the Directory' }), 'Ali');

    await waitFor(() => expect(getMock).toHaveBeenCalledWith('/resources/res-2/'));
    expect(await screen.findByText('Select a resource to view details.')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Alice')).not.toBeInTheDocument();
    expect(url()).toBe('?person=res-2');
  });
});

describe('ResourcesPage catalog-write gate (#3583)', () => {
  it('hides the add controls from a non-admin', async () => {
    userRef.user = { workspace_role: 100 };
    serve(() => [wire('res-1', 'Alice')]);
    renderPage();
    await screen.findByDisplayValue('Alice');
    expect(screen.queryByRole('button', { name: '+ Add resource' })).not.toBeInTheDocument();
  });

  it('hides the empty-state add button from a non-admin', async () => {
    userRef.user = { workspace_role: 100 };
    serve(() => []);
    renderPage();
    expect(await screen.findByText('The Directory is empty')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /add your first resource/i }),
    ).not.toBeInTheDocument();
  });

  it('shows the add controls to a workspace Admin', async () => {
    userRef.user = { workspace_role: 300 };
    serve(() => [wire('res-1', 'Alice')]);
    renderPage();
    await screen.findByDisplayValue('Alice');
    expect(screen.getByRole('button', { name: '+ Add resource' })).toBeInTheDocument();
    await assignmentsLoaded();
  });
});
