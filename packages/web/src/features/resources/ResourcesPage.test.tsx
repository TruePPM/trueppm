import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { ResourcesPage } from './ResourcesPage';

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: undefined }) }));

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

beforeEach(() => {
  getMock.mockReset();
  postMock.mockReset();
});

describe('ResourcesPage selection (#2188)', () => {
  it('shows a linked person who is beyond the loaded page and leaves the URL alone', async () => {
    serve(() => [wire('res-1', 'Alice')], { 'res-X': wire('res-X', 'Xavier') });
    renderPage('/resources?person=res-X');

    expect(await screen.findByDisplayValue('Xavier')).toBeInTheDocument();
    expect(url()).toBe('?person=res-X');
  });

  it('falls back to the first person on a 404 and drops the stale param', async () => {
    serve(() => [wire('res-1', 'Alice')]);
    renderPage('/resources?person=gone');

    expect(await screen.findByDisplayValue('Alice')).toBeInTheDocument();
    expect(url()).toBe('');
  });

  it('auto-selects on a plain load without writing the param', async () => {
    serve(() => [wire('res-1', 'Alice')]);
    renderPage();

    expect(await screen.findByDisplayValue('Alice')).toBeInTheDocument();
    expect(url()).toBe('');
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
    expect(url()).toBe('?person=res-new');
  });
});
