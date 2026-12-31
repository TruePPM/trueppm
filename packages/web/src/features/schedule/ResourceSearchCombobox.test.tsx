/**
 * Tests for ResourceSearchCombobox — the assignment resource picker.
 *
 * Two modes share one control: a flat name search (no `taskId`) and the skill-fit
 * mode (`taskId` given) that groups results into Best / Partial / No skill match.
 * The API layer is mocked; the real hooks + TanStack Query run so the debounce,
 * grouping, and keyboard traversal are exercised end to end.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';
import { ResourceSearchCombobox } from './ResourceSearchCombobox';
import type { Proficiency } from '@/types';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface ApiSkill {
  id: string;
  resource: string;
  skill: string;
  skill_name: string;
  proficiency: Proficiency;
}

interface ApiMissingSkill {
  skill_id: string;
  skill_name: string;
  required: Proficiency;
  required_label: string;
  actual: number;
  actual_label: string;
}

interface ApiResource {
  id: string;
  name: string;
  /** Omitted entirely (not nulled) below workspace ADMIN — see #3661. */
  email?: string;
  job_role: string;
  max_units: string;
  resource_kind?: 'person' | 'ai_agent' | 'machine' | 'crew';
  calendar: string | null;
  skills: ApiSkill[];
  skill_fit?: 'exact' | 'partial' | 'missing';
  missing_skills?: ApiMissingSkill[];
}

interface GetConfig {
  params?: { search?: string; task?: string };
}

function skill(name: string, proficiency: Proficiency = 2): ApiSkill {
  return {
    id: `rs-${name}`,
    resource: 'r',
    skill: `sk-${name}`,
    skill_name: name,
    proficiency,
  };
}

function missingSkill(name: string): ApiMissingSkill {
  return {
    skill_id: `sk-${name}`,
    skill_name: name,
    required: 3,
    required_label: 'Expert',
    actual: 0,
    actual_label: 'None',
  };
}

function resource(
  id: string,
  name: string,
  extra: Partial<
    Pick<ApiResource, 'skill_fit' | 'skills' | 'missing_skills' | 'resource_kind'>
  > = {},
): ApiResource {
  return {
    id,
    name,
    email: `${id}@example.com`,
    job_role: 'Engineer',
    max_units: '1.00',
    calendar: null,
    skills: [],
    ...extra,
  };
}

function page(results: ApiResource[]) {
  return { data: { count: results.length, next: null, previous: null, results } };
}

/** Resolve every `/resources/` request with the same page. */
function mockResources(results: ApiResource[]) {
  getMock.mockImplementation(() => Promise.resolve(page(results)));
}

function renderCombobox(props: { taskId?: string; excludeIds?: string[]; label?: string } = {}) {
  const onSelect = vi.fn<(id: string, name: string) => void>();
  const onDismiss = vi.fn<() => void>();
  renderWithProviders(
    <ResourceSearchCombobox onSelect={onSelect} onDismiss={onDismiss} {...props} />,
  );
  return { onSelect, onDismiss };
}

function input() {
  return screen.getByRole<HTMLInputElement>('combobox');
}

beforeEach(() => {
  getMock.mockReset();
  mockResources([]);
});

// ---------------------------------------------------------------------------
// Flat (no taskId) mode
// ---------------------------------------------------------------------------

describe.each([undefined, 't1'])('ResourceSearchCombobox — kinds (task %s)', (taskId) => {
  it('leads a non-human option with its tile, and a person with nothing', async () => {
    mockResources([
      resource('r1', 'Ann Rivera', { resource_kind: 'person', skill_fit: 'exact' }),
      resource('r2', 'Planner bot', { resource_kind: 'ai_agent', skill_fit: 'exact' }),
    ]);
    renderCombobox({ taskId });
    const bot = await screen.findByRole('option', { name: 'AI agent Planner bot' });
    expect(within(bot).getByRole('img', { name: 'AI agent' })).toBeInTheDocument();
    expect(
      within(screen.getByRole('option', { name: 'Ann Rivera' })).queryByRole('img'),
    ).toBeNull();
  });

  it("hands the picked resource's kind to the caller", async () => {
    mockResources([
      resource('r2', 'Planner bot', { resource_kind: 'ai_agent', skill_fit: 'exact' }),
    ]);
    const { onSelect } = renderCombobox({ taskId });
    fireEvent.pointerDown(await screen.findByRole('option', { name: 'AI agent Planner bot' }));
    expect(onSelect).toHaveBeenCalledWith('r2', 'Planner bot', 'ai_agent');
  });
});

describe('ResourceSearchCombobox — flat search', () => {
  it('preloads on mount and lists the returned resources as options', async () => {
    mockResources([resource('r1', 'Alice'), resource('r2', 'Bob')]);
    renderCombobox();

    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Alice', 'Bob']);
    expect(getMock).toHaveBeenCalledWith('/resources/', { params: { search: '' } });
    expect(input()).toHaveAttribute('aria-expanded', 'true');
  });

  it('leaves excluded people out and takes its accessible name from the caller (#5513)', async () => {
    mockResources([resource('r1', 'Alice'), resource('r2', 'Bob')]);
    renderCombobox({ excludeIds: ['r1'], label: 'Replacement for Alice' });

    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Bob']);
    expect(screen.getByRole('combobox', { name: 'Replacement for Alice' })).toBeInTheDocument();
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });

  it('never asks for the skill-fit annotation without a taskId', async () => {
    mockResources([resource('r1', 'Alice')]);
    renderCombobox();

    await screen.findByRole('option', { name: 'Alice' });
    for (const call of getMock.mock.calls) {
      const config = call[1] as GetConfig | undefined;
      expect(config?.params?.task).toBeUndefined();
    }
  });

  it('caps the list at 20 options even when the API returns more', async () => {
    mockResources(Array.from({ length: 25 }, (_, i) => resource(`r${i}`, `Person ${String(i)}`)));
    renderCombobox();

    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(20);
  });

  it('shows no listbox and collapses the combobox while the search is in flight', () => {
    getMock.mockImplementation(() => new Promise(() => {}));
    renderCombobox();

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows no listbox when the search returns nothing', async () => {
    mockResources([]);
    renderCombobox();

    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input()).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('debounces typing into a single search request for the settled query', async () => {
    mockResources([resource('r1', 'Alice')]);
    renderCombobox();
    await screen.findByRole('option', { name: 'Alice' });

    fireEvent.change(input(), { target: { value: 'al' } });
    fireEvent.change(input(), { target: { value: 'ali' } });
    expect(input().value).toBe('ali');

    await waitFor(() =>
      expect(getMock).toHaveBeenCalledWith('/resources/', { params: { search: 'ali' } }),
    );
    // The intermediate keystroke never reached the API.
    expect(getMock).not.toHaveBeenCalledWith('/resources/', { params: { search: 'al' } });
  });

  it('selects a resource on pointer down', async () => {
    mockResources([resource('r1', 'Alice'), resource('r2', 'Bob')]);
    const { onSelect } = renderCombobox();

    fireEvent.pointerDown(await screen.findByRole('option', { name: 'Bob' }));

    expect(onSelect).toHaveBeenCalledWith('r2', 'Bob', undefined);
  });
});

describe('ResourceSearchCombobox — keyboard traversal', () => {
  async function renderWithTwo() {
    mockResources([resource('r1', 'Alice'), resource('r2', 'Bob')]);
    const handles = renderCombobox();
    await screen.findByRole('option', { name: 'Alice' });
    return handles;
  }

  it('starts with no active option', async () => {
    await renderWithTwo();
    expect(input()).not.toHaveAttribute('aria-activedescendant');
    expect(screen.getByRole('option', { name: 'Alice' })).toHaveAttribute('aria-selected', 'false');
  });

  it('ArrowDown activates the first option and points aria-activedescendant at it', async () => {
    await renderWithTwo();

    fireEvent.keyDown(input(), { key: 'ArrowDown' });

    expect(screen.getByRole('option', { name: 'Alice' })).toHaveAttribute('aria-selected', 'true');
    expect(input().getAttribute('aria-activedescendant')).toMatch(/-option-0$/);
  });

  it('ArrowDown stops at the last option instead of running off the end', async () => {
    await renderWithTwo();

    for (let i = 0; i < 4; i++) fireEvent.keyDown(input(), { key: 'ArrowDown' });

    expect(screen.getByRole('option', { name: 'Bob' })).toHaveAttribute('aria-selected', 'true');
    expect(input().getAttribute('aria-activedescendant')).toMatch(/-option-1$/);
  });

  it('ArrowUp stops at the first option instead of going back to none', async () => {
    await renderWithTwo();

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowUp' });
    fireEvent.keyDown(input(), { key: 'ArrowUp' });

    expect(screen.getByRole('option', { name: 'Alice' })).toHaveAttribute('aria-selected', 'true');
  });

  it('Enter selects the active option', async () => {
    const { onSelect } = await renderWithTwo();

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('r2', 'Bob', undefined);
  });

  it('Enter does nothing while no option is active', async () => {
    const { onSelect } = await renderWithTwo();

    fireEvent.keyDown(input(), { key: 'Enter' });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('Escape dismisses the picker', async () => {
    const { onDismiss, onSelect } = await renderWithTwo();

    fireEvent.keyDown(input(), { key: 'Escape' });

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('ignores keys it does not handle', async () => {
    const { onDismiss, onSelect } = await renderWithTwo();

    fireEvent.keyDown(input(), { key: 'a' });
    fireEvent.keyDown(input(), { key: 'Tab' });

    expect(onDismiss).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(input()).not.toHaveAttribute('aria-activedescendant');
  });

  it('drops the active option when a new query loads a different result set', async () => {
    getMock.mockImplementation((_url: string, config?: GetConfig) =>
      Promise.resolve(
        page(
          config?.params?.search === 'z'
            ? [resource('r9', 'Zoe')]
            : [resource('r1', 'Alice'), resource('r2', 'Bob')],
        ),
      ),
    );
    renderCombobox();
    await screen.findByRole('option', { name: 'Alice' });

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(input().getAttribute('aria-activedescendant')).toMatch(/-option-0$/);

    fireEvent.change(input(), { target: { value: 'z' } });
    await screen.findByRole('option', { name: 'Zoe' });

    expect(input()).not.toHaveAttribute('aria-activedescendant');
    expect(screen.getByRole('option', { name: 'Zoe' })).toHaveAttribute('aria-selected', 'false');
  });
});

// ---------------------------------------------------------------------------
// Skill-fit (taskId) mode
// ---------------------------------------------------------------------------

describe('ResourceSearchCombobox — skill-fit mode', () => {
  const graded = [
    resource('r1', 'Alice', { skill_fit: 'exact', skills: [skill('React', 3)] }),
    resource('r2', 'Bob', {
      skill_fit: 'partial',
      skills: [skill('React', 1)],
      missing_skills: [missingSkill('Rust')],
    }),
    resource('r3', 'Cara', { skill_fit: 'missing', missing_skills: [missingSkill('React')] }),
  ];

  it('requests the skill-fit annotation for the task', async () => {
    mockResources(graded);
    renderCombobox({ taskId: 'task-1' });

    await screen.findByRole('option', { name: /Alice/ });
    expect(getMock).toHaveBeenCalledWith('/resources/', {
      params: { search: '', task: 'task-1' },
    });
  });

  it('groups results under Best fit / Partial fit / No skill match', async () => {
    mockResources(graded);
    renderCombobox({ taskId: 'task-1' });

    await screen.findByRole('option', { name: /Alice/ });
    expect(screen.getByText('Best fit')).toBeInTheDocument();
    expect(screen.getByText('Partial fit')).toBeInTheDocument();
    expect(screen.getByText('No skill match')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('exposes each fit band as a named group so options are announced with it (#3219)', async () => {
    mockResources(graded);
    renderCombobox({ taskId: 'task-1' });

    await screen.findByRole('option', { name: /Alice/ });
    const best = screen.getByRole('group', { name: /^Best fit$/ });
    expect(within(best).getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    expect(within(best).queryByRole('option', { name: /Bob/ })).toBeNull();
    const partial = screen.getByRole('group', { name: /^Partial fit$/ });
    expect(within(partial).getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    expect(
      within(screen.getByRole('group', { name: /^No skill match$/ })).getByRole('option', {
        name: /Cara/,
      }),
    ).toBeInTheDocument();
  });

  it('renders every option when the server withheld email (#3661)', async () => {
    // The catalog serializer pops `email` entirely for every caller below
    // workspace ADMIN, which is what most callers are. The picker must render
    // the row regardless — it never displays an address — so this is the
    // negative control for the widened `ApiResourceSkillFit.email` type.
    mockResources(graded.map(({ email: _withheld, ...withoutEmail }) => withoutEmail));
    renderCombobox({ taskId: 'task-1' });

    await screen.findByRole('option', { name: /Alice/ });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Alice'),
      expect.stringContaining('Bob'),
      expect.stringContaining('Cara'),
    ]);
  });

  it('omits a group header when that bucket is empty', async () => {
    mockResources([graded[0], graded[2]]);
    renderCombobox({ taskId: 'task-1' });

    await screen.findByRole('option', { name: /Alice/ });
    expect(screen.getByText('Best fit')).toBeInTheDocument();
    expect(screen.getByText('No skill match')).toBeInTheDocument();
    expect(screen.queryByText('Partial fit')).toBeNull();
  });

  it('shows at most four skill chips and two missing-skill chips per resource', async () => {
    mockResources([
      resource('r1', 'Alice', {
        skill_fit: 'partial',
        skills: [skill('React'), skill('Go'), skill('Rust'), skill('SQL'), skill('Elm')],
        missing_skills: [missingSkill('Kafka'), missingSkill('Terraform'), missingSkill('Helm')],
      }),
    ]);
    renderCombobox({ taskId: 'task-1' });

    const option = await screen.findByRole('option', { name: /Alice/ });
    expect(within(option).getByText('React')).toBeInTheDocument();
    expect(within(option).getByText('SQL')).toBeInTheDocument();
    expect(within(option).queryByText('Elm')).toBeNull();
    expect(within(option).getByText('Missing: Kafka')).toBeInTheDocument();
    expect(within(option).getByText('Missing: Terraform')).toBeInTheDocument();
    expect(within(option).queryByText('Missing: Helm')).toBeNull();
  });

  it('traverses groups in Best → Partial → No-match order with the keyboard', async () => {
    mockResources(graded);
    const { onSelect } = renderCombobox({ taskId: 'task-1' });
    await screen.findByRole('option', { name: /Alice/ });

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });

    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('option', { name: /Alice/ })).toHaveAttribute('aria-selected', 'false');

    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('r2', 'Bob', undefined);
  });

  it('clamps the keyboard cursor to the last grouped option', async () => {
    mockResources(graded);
    const { onSelect } = renderCombobox({ taskId: 'task-1' });
    await screen.findByRole('option', { name: /Alice/ });

    for (let i = 0; i < 6; i++) fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('r3', 'Cara', undefined);
  });

  it('selects a grouped resource on pointer down', async () => {
    mockResources(graded);
    const { onSelect } = renderCombobox({ taskId: 'task-1' });

    fireEvent.pointerDown(await screen.findByRole('option', { name: /Cara/ }));

    expect(onSelect).toHaveBeenCalledWith('r3', 'Cara', undefined);
  });

  it('shows no listbox when no resource matches the task', async () => {
    mockResources([]);
    renderCombobox({ taskId: 'task-1' });

    await waitFor(() => expect(getMock).toHaveBeenCalled());
    await waitFor(() => expect(input()).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByText('Best fit')).toBeNull();
  });
});

describe('ResourceSearchCombobox — cut-off list', () => {
  it('says so in skill mode when the server has another page', async () => {
    const data = page([resource('r1', 'Alice', { skill_fit: 'exact' })]).data;
    getMock.mockResolvedValue({ data: { ...data, next: '/api/v1/resources/?page=2' } });
    renderCombobox({ taskId: 't1' });
    expect(await screen.findByText(/Showing the first 1\. Type to narrow/)).toBeInTheDocument();
  });

  it('says so in flat mode past 20 results, and stays quiet otherwise', async () => {
    mockResources(Array.from({ length: 21 }, (_, i) => resource(`r${i}`, `P ${String(i)}`)));
    renderCombobox();
    expect(await screen.findByText(/Showing the first 20\./)).toBeInTheDocument();
  });

  it('is silent when everything fits', async () => {
    mockResources([resource('r1', 'Alice')]);
    renderCombobox();
    await screen.findByRole('option', { name: 'Alice' });
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });
});

describe('ResourceSearchCombobox — Escape', () => {
  it('closes only the picker, so the host drawer stays open', () => {
    const onDocumentKey = vi.fn();
    document.addEventListener('keydown', onDocumentKey);
    try {
      const { onDismiss } = renderCombobox();
      fireEvent.keyDown(input(), { key: 'Escape' });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(onDocumentKey).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', onDocumentKey);
    }
  });
});
