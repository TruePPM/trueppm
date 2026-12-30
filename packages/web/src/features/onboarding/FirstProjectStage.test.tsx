import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTemplate } from '@/hooks/useProjectTemplates';
import { OnboardingPage } from './OnboardingPage';
import { templatePreview, templateRow } from './firstProjectFixtures';

type Body = Record<string, unknown>;
const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();
const del = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a) as unknown,
    post: (...a: unknown[]) => post(...a) as unknown,
    patch: (...a: unknown[]) => patch(...a) as unknown,
    delete: (...a: unknown[]) => del(...a) as unknown,
  },
}));
// The board itself is LivePreviewPane's own test; here only which project it is given matters.
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: [], isLoading: false, error: null }),
}));

const WORKSPACE = {
  name: 'Acme',
  subdomain: 'acme',
  timezone: 'UTC',
  fiscal_year_start_month: 1,
  fiscal_year_start_day: 1,
  fiscal_year_start_display: 'Jan 1',
  work_week: [true, true, true, true, true, false, false],
  default_project_view: 'schedule',
  methodology: 'AGILE',
  calendar: null,
  near_critical_threshold_days: 5,
};
const SAMPLE = {
  key: 'atlas',
  title: 'Atlas Platform Launch',
  description: 'A hybrid launch.',
  filename: 'atlas.json',
  available: true,
  size_bytes: 1,
  sha256: 'x',
  schema_version: '1',
  project_count: 3,
  task_count: 88,
  resource_count: 6,
  download_url: '/x',
};

function httpError(status: number, data: unknown) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('x', 'ERR', config, null, {
    status,
    data,
    headers: {},
    statusText: '',
    config,
  });
}

let pathname = '';
function LocationProbe() {
  const l = useLocation();
  pathname = l.pathname + l.search;
  return null;
}

interface Server {
  templates: ProjectTemplate[];
  applyStatus: string;
  apply: () => unknown;
  preview: (body: Body) => unknown;
  create: () => unknown;
}
let server: Server;
let onboarding: Body;

function setup(overrides: Partial<Server> = {}) {
  server = {
    templates: [templateRow()],
    applyStatus: 'success',
    apply: () => ({ queued: true, application: 'app-1' }),
    preview: () => templatePreview(),
    create: () => ({ id: 'p1', name: 'Clinic' }),
    ...overrides,
  };
  onboarding = { state: 'pending', stage: 'first_project', completed_at: null };
  const reply = (fn: () => unknown) =>
    new Promise((resolve, reject) => {
      try {
        resolve({ data: fn() });
      } catch (err) {
        reject(err as Error);
      }
    });
  get.mockImplementation((url: string) =>
    reply(() => {
      if (url === '/workspace/onboarding/') return onboarding;
      if (url === '/workspace/') return WORKSPACE;
      if (url === '/project-templates/')
        return {
          count: server.templates.length,
          next: null,
          previous: null,
          results: server.templates,
        };
      if (url === '/programs/samples/') return [SAMPLE];
      if (url === '/calendars/')
        return [{ id: 'cal-1', name: 'Site calendar', working_days: 31, exceptions: [] }];
      if (url === '/template-applications/app-1/')
        return { id: 'app-1', status: server.applyStatus };
      if (url === '/workspace/invite-link/') return { active: false };
      return { count: 0, next: null, previous: null, results: [] };
    }),
  );
  post.mockImplementation((url: string, body: Body) =>
    reply(() => {
      if (url === '/project-templates/tpl-1/preview/') return server.preview(body);
      if (url === '/project-templates/tpl-1/apply/') return server.apply();
      if (url === '/projects/') return server.create();
      if (url === '/programs/load-sample/')
        return {
          program: { id: 'prog-1', name: 'Atlas' },
          landing_project_id: 'p9',
          sample_key: 'atlas',
        };
      throw new Error(`unmocked POST ${url}`);
    }),
  );
  patch.mockImplementation((_url: string, body: Body) =>
    reply(() => (onboarding = { ...onboarding, ...body })),
  );
  del.mockResolvedValue({ data: null });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/onboarding']}>
        <LocationProbe />
        <OnboardingPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const click = async (name: string | RegExp) =>
  userEvent.click(await screen.findByRole('button', { name }));

async function toPreview() {
  await click('Continue');
  await userEvent.click(await screen.findByRole('radio', { name: /Construction schedule/ }));
  await click('Preview schedule');
  await screen.findByRole('heading', { name: 'Set a start date' });
}

const previewBodies = () =>
  post.mock.calls.filter(([u]) => String(u).endsWith('/preview/')).map(([, b]) => b as Body);

beforeEach(() => {
  vi.clearAllMocks();
  pathname = '';
});

describe('first_project stage', () => {
  it('offers template first and recommended, and can be skipped', async () => {
    setup();
    const ways = await screen.findAllByRole('radio');
    expect(ways[0]).toBeChecked();
    expect(ways[0]).toHaveAccessibleName(/Start from a template Recommended/);
    expect(ways).toHaveLength(4);
    await click('Skip for now');
    expect(await screen.findByRole('heading', { name: 'Invite your team' })).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('template: previews without creating, then creates, applies, and finishes in the project', async () => {
    setup();
    await toPreview();
    expect(await screen.findByText('Jan 15, 2027')).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(previewBodies()[0]).not.toHaveProperty('calendar');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();

    await userEvent.type(screen.getByLabelText('Project name'), 'Clinic');
    expect(
      within(screen.getByRole('region', { name: 'Live preview' })).getByText('Clinic'),
    ).toBeInTheDocument();
    // Typing the name asks the server nothing.
    expect(post).toHaveBeenCalledTimes(1);

    await click('Create project');
    expect(await screen.findByRole('heading', { name: 'Invite your team' })).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith(
      '/projects/',
      expect.objectContaining({ name: 'Clinic', methodology: 'WATERFALL' }),
    );
    expect(post).toHaveBeenCalledWith('/project-templates/tpl-1/apply/', { project: 'p1' });
    expect(del).not.toHaveBeenCalled();
    expect(screen.getByText('Your workspace is live')).toBeInTheDocument();

    await click('Open my workspace');
    await waitFor(() => expect(pathname).toBe('/projects/p1/schedule?templateApplication=app-1'));
  });

  it('debounces the start date and re-previews with the calendar', async () => {
    setup();
    await toPreview();
    await screen.findByText('Jan 15, 2027');
    const start = screen.getByLabelText('Start date');
    fireEvent.change(start, { target: { value: '2027-02-01' } });
    fireEvent.change(start, { target: { value: '2027-02-02' } });
    fireEvent.change(start, { target: { value: '2027-02-03' } });
    await userEvent.selectOptions(screen.getByLabelText('Working calendar'), 'Site calendar');
    await waitFor(() => expect(previewBodies()).toHaveLength(2), { timeout: 2000 });
    expect(previewBodies()[1]).toEqual({ start: '2027-02-03', calendar: 'cal-1' });
  });

  it('drops a calendar the workspace locks and previews the one the project will get', async () => {
    setup({
      preview: (body) => {
        if (body.calendar) throw httpError(403, { detail: 'locked' });
        return templatePreview();
      },
    });
    await toPreview();
    await screen.findByText('Jan 15, 2027');
    await userEvent.selectOptions(screen.getByLabelText('Working calendar'), 'Site calendar');
    await waitFor(() => expect(screen.getByLabelText('Working calendar')).toBeDisabled(), {
      timeout: 2000,
    });
    expect(screen.getByLabelText('Working calendar')).toHaveValue('');
    expect(screen.getByText(/sets one calendar for every project/)).toBeInTheDocument();
  });

  it.each([
    [
      'the apply request is refused',
      {
        apply: () => {
          throw httpError(500, {});
        },
      },
    ],
    ['the apply job fails', { applyStatus: 'failed' }],
  ])('removes the empty project and keeps the answers when %s', async (_label, overrides) => {
    setup(overrides);
    await toPreview();
    await userEvent.type(screen.getByLabelText('Project name'), 'Clinic');
    await click('Create project');
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was created.');
    expect(del).toHaveBeenCalledWith('/projects/p1/');
    expect(screen.getByLabelText('Project name')).toHaveValue('Clinic');
    expect(patch).not.toHaveBeenCalled();
  });

  it('names the leftover project when it cannot be removed, and removes it on the next try', async () => {
    setup({ applyStatus: 'failed' });
    del.mockRejectedValueOnce(new Error('down'));
    await toPreview();
    await userEvent.type(screen.getByLabelText('Project name'), 'Clinic');
    await click('Create project');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'An empty project named “Clinic” is left in your project list.',
    );
    server.applyStatus = 'success';
    await click('Create project');
    expect(await screen.findByRole('heading', { name: 'Invite your team' })).toBeInTheDocument();
    expect(del).toHaveBeenCalledTimes(2);
  });

  it('shows the server’s reason when the project itself is refused', async () => {
    setup({
      create: () => {
        throw httpError(400, { name: ['Ensure this field has no more than 255 characters.'] });
      },
    });
    await toPreview();
    await userEvent.type(screen.getByLabelText('Project name'), 'Clinic');
    await click('Create project');
    expect(await screen.findByRole('alert')).toHaveTextContent('no more than 255 characters');
    expect(del).not.toHaveBeenCalled();
  });

  it('offers the TruePPM templates when the workspace has none of its own', async () => {
    setup();
    await click('Continue');
    await userEvent.click(await screen.findByRole('radio', { name: 'Workspace' }));
    expect(screen.getByText('No workspace templates yet')).toBeInTheDocument();
    await click('Show TruePPM templates');
    expect(screen.getByRole('radio', { name: 'TruePPM' })).toBeChecked();
    const card = screen.getByRole('radio', { name: /Construction schedule/ });
    expect(card).toHaveAccessibleName(/v2/);
    expect(card).toHaveAccessibleName(/finish date only/);
  });

  it('sample: says demo accounts are added before loading, then finishes on the seeded board', async () => {
    setup();
    await userEvent.click(await screen.findByRole('radio', { name: /sample data/ }));
    await click('Continue');
    expect(await screen.findByText(/adds demo people to this workspace/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('radio', { name: /Atlas Platform Launch/ }));
    expect(
      within(screen.getByRole('region', { name: 'Live preview' })).getByText(
        '3 projects · 88 tasks',
      ),
    ).toBeInTheDocument();
    await click('Load sample');
    await click('Open my workspace');
    await waitFor(() => expect(pathname).toBe('/projects/p9/board'));
  });

  it('blank: creates in the workspace methodology and finishes in the backlog', async () => {
    setup();
    await userEvent.click(await screen.findByRole('radio', { name: /Start blank/ }));
    await click('Continue');
    await userEvent.type(await screen.findByLabelText('Project name'), 'Clinic');
    await click('Create project');
    await click('Open my workspace');
    expect(post).toHaveBeenCalledWith('/projects/', expect.objectContaining({ name: 'Clinic' }));
    // The workspace default is the server's to fill: nobody chose it here (ADR-1721).
    expect(post).not.toHaveBeenCalledWith(
      '/projects/',
      expect.objectContaining({ methodology: expect.anything() as unknown }),
    );
    await waitFor(() => expect(pathname).toBe('/projects/p1/product-backlog'));
  });

  it('import opens the import dialog', async () => {
    setup();
    await userEvent.click(await screen.findByRole('radio', { name: /Import a file/ }));
    await click('Continue');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('going Back after creating shows the project instead of making a second one', async () => {
    setup();
    await userEvent.click(await screen.findByRole('radio', { name: /Start blank/ }));
    await click('Continue');
    await userEvent.type(await screen.findByLabelText('Project name'), 'Clinic');
    await click('Create project');
    await screen.findByRole('heading', { name: 'Invite your team' });
    await click('← Back');
    expect(await screen.findByRole('heading', { name: 'Clinic is ready' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create project' })).not.toBeInTheDocument();
  });
});
