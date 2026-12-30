import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { AxiosError, AxiosHeaders } from 'axios';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RosterList } from './RosterList';
import { ASSIGNMENTS_ONLY_NOTE } from '@/features/allocation/verdictText';
import type { AllocationVerdict, RosterLoad, RosterLoadPerson } from '@/api/types';
import type { ProjectResource } from '@/types';

const { postMock, toastSuccess } = vi.hoisted(() => ({ postMock: vi.fn(), toastSuccess: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { post: postMock } }));
vi.mock('@/components/Toast/toast', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

function renderList(props: Partial<ComponentProps<typeof RosterList>> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const all = {
    items: [makeProjectResource()],
    load: undefined,
    loadFailed: false,
    canBook: false,
    selectedId: null,
    onSelect: vi.fn(),
    filterQuery: '',
    ...props,
  };
  const ui = (next: Partial<typeof all> = {}) => (
    <QueryClientProvider client={client}>
      <RosterList {...all} {...next} />
    </QueryClientProvider>
  );
  const view = render(ui());
  return { ...view, update: (next: Partial<typeof all>) => view.rerender(ui(next)) };
}

function makeProjectResource(overrides: Partial<ProjectResource> = {}): ProjectResource {
  return {
    id: 'pr-1',
    projectId: 'proj-1',
    resourceId: 'res-1',
    resource: {
      id: 'res-1',
      name: 'Alice Smith',
      email: 'alice@example.com',
      jobRole: 'Engineer',
      maxUnits: 1.0,
      calendarId: null,
      skills: [],
    },
    roleTitle: '',
    unitsOverride: null,
    effectiveMaxUnits: 1.0,
    notes: '',
    ...overrides,
  };
}

describe('RosterList', () => {
  it('renders resource names', () => {
    const items = [makeProjectResource()];
    renderList({ items: items });
    expect(screen.getByText('Alice Smith')).toBeInTheDocument();
  });

  it('states availability in the visible text, not a bare percent', () => {
    const items = [makeProjectResource({ effectiveMaxUnits: 0.5 })];
    renderList({ items: items });
    // A bare "50%" next to a filled bar reads as load. The word is what disambiguates
    // it, and it must be on-screen — not only in the accessible name (#3235).
    expect(screen.getByText('50% available')).toBeInTheDocument();
  });

  it('shows empty state when no items', () => {
    renderList({ items: [] });
    expect(screen.getByText('No one on this project yet')).toBeInTheDocument();
  });

  it('shows filtered empty state when query matches nothing', () => {
    const items = [makeProjectResource()];
    renderList({ items: items, filterQuery: 'zzz' });
    expect(screen.getByText('No matching team members')).toBeInTheDocument();
  });

  it('filters by name', () => {
    const items = [
      makeProjectResource({
        id: 'pr-1',
        resource: {
          id: 'r1',
          name: 'Alice Smith',
          email: '',
          jobRole: '',
          maxUnits: 1,
          calendarId: null,
          skills: [],
        },
      }),
      makeProjectResource({
        id: 'pr-2',
        resourceId: 'r2',
        resource: {
          id: 'r2',
          name: 'Bob Jones',
          email: '',
          jobRole: '',
          maxUnits: 1,
          calendarId: null,
          skills: [],
        },
      }),
    ];
    renderList({ items: items, filterQuery: 'alice' });
    expect(screen.getByText('Alice Smith')).toBeInTheDocument();
    expect(screen.queryByText('Bob Jones')).toBeNull();
  });

  it('calls onSelect with the item id when clicked', () => {
    const onSelect = vi.fn();
    const items = [makeProjectResource()];
    renderList({ items: items, onSelect });
    fireEvent.click(screen.getByRole('button', { name: /Alice Smith/ }));
    expect(onSelect).toHaveBeenCalledWith('pr-1');
  });

  it('marks the selected person as current', () => {
    const items = [makeProjectResource()];
    renderList({ items: items, selectedId: 'pr-1' });
    expect(screen.getByRole('button', { name: /Alice Smith/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('shows skill chips for resources with skills', () => {
    const items = [
      makeProjectResource({
        resource: {
          id: 'r1',
          name: 'Alice Smith',
          email: '',
          jobRole: '',
          maxUnits: 1,
          calendarId: null,
          skills: [
            {
              id: 's1',
              resourceId: 'r1',
              skillId: 'sk1',
              skill: { id: 'sk1', name: 'React', normalizedName: 'react', category: '' },
              proficiency: 2,
            },
          ],
        },
      }),
    ];
    renderList({ items: items });
    expect(screen.getByText('React')).toBeInTheDocument();
  });

  // Availability is a quantity, not a verdict: only the server's `over` draws a mark.
  it.each([0.5, 1.0, 1.5])('never marks availability of %s as over-allocated', (units) => {
    renderList({ items: [makeProjectResource({ effectiveMaxUnits: units })] });
    expect(screen.getByText(`${units * 100}% available`)).toBeInTheDocument();
    expect(screen.queryByTestId('overalloc-chip')).not.toBeInTheDocument();
  });

  it('filters by jobRole', () => {
    const items = [
      makeProjectResource({
        id: 'pr-1',
        resource: {
          id: 'r1',
          name: 'Alice Smith',
          email: '',
          jobRole: 'Engineer',
          maxUnits: 1,
          calendarId: null,
          skills: [],
        },
      }),
      makeProjectResource({
        id: 'pr-2',
        resourceId: 'r2',
        resource: {
          id: 'r2',
          name: 'Bob Jones',
          email: '',
          jobRole: 'Designer',
          maxUnits: 1,
          calendarId: null,
          skills: [],
        },
      }),
    ];
    renderList({ items: items, filterQuery: 'designer' });
    expect(screen.getByText('Bob Jones')).toBeInTheDocument();
    expect(screen.queryByText('Alice Smith')).toBeNull();
  });

  it('renders "+N more" chip when a resource has more than 3 skills', () => {
    const skills = Array.from({ length: 5 }, (_, i) => ({
      id: `s${i}`,
      resourceId: 'r1',
      skillId: `sk${i}`,
      skill: { id: `sk${i}`, name: `Skill${i}`, normalizedName: `skill${i}`, category: '' },
      proficiency: 1 as const,
    }));
    const items = [
      makeProjectResource({
        resource: {
          id: 'r1',
          name: 'Alice Smith',
          email: '',
          jobRole: '',
          maxUnits: 1,
          calendarId: null,
          skills,
        },
      }),
    ];
    renderList({ items: items });
    expect(screen.getByText('+2 more')).toBeInTheDocument();
  });
});

function person(overrides: Partial<RosterLoadPerson> = {}): RosterLoadPerson {
  return {
    id: 'pr-1',
    resource: 'res-1',
    resource_name: 'Alice Smith',
    role_title: '',
    booking: { share_pct: 40, start: '2026-03-02', end: '2026-03-29' },
    ceiling_pct: 80,
    peak_pct: 70,
    peak_week: '2026-03-09',
    over: false,
    reason: null,
    shares: [
      { kind: 'this_project', project_id: 'proj-1', project_name: 'Omega', pct: 40 },
      { kind: 'other_project', project_id: 'proj-2', project_name: 'Apollo', pct: 30 },
    ],
    ...overrides,
  };
}

function load(...people: RosterLoadPerson[]): RosterLoad {
  return {
    start: '2026-03-02',
    end: '2026-04-26',
    weeks: 8,
    people,
    as_of: '2026-03-02T09:00:00Z',
    definitions: { 'allocation.load_pct': 'The served definition.' },
  };
}

const WITHHELD = person({
  ceiling_pct: null,
  peak_pct: null,
  peak_week: null,
  over: null,
  reason: 'withheld',
  shares: [],
});

describe('RosterList: booking and load', () => {
  it('names every visible share, the ceiling and the peak', () => {
    renderList({ load: load(person()) });
    expect(screen.getByText('This project 40% · Apollo 30%')).toBeInTheDocument();
    expect(screen.getByText('80%')).toBeInTheDocument();
    expect(screen.getByText('70%')).toBeInTheDocument();
    expect(screen.queryByTestId('overalloc-chip')).not.toBeInTheDocument();
  });

  it('marks a peak over the ceiling with the glyph and the word', () => {
    renderList({ load: load(person({ over: true, peak_pct: 120 })) });
    expect(screen.getByTestId('overalloc-chip')).toHaveTextContent('▲120%');
    expect(screen.getByText('Over, week of Mar 9')).toBeInTheDocument();
  });

  it('shows the server review-bound verdict in place of the peak percent', () => {
    const item = makeProjectResource();
    renderList({
      items: [{ ...item, resource: { ...item.resource, kind: 'ai_agent' } }],
      load: load(
        person({
          resource_kind: 'ai_agent',
          review: {
            status: 'review_bound',
            reason: null,
            throughput: '12.00',
            review_hours_per_day: '2.00',
            review_minutes_per_unit: '15.00',
            review_rate: '8.00',
            effective_rate: '8.00',
          },
        }),
      ),
    });
    expect(screen.getByText('◆ review-bound')).toBeInTheDocument();
    expect(screen.getByText(/tasks? at once$/)).toBeInTheDocument();
    expect(screen.queryByText(/% available/)).not.toBeInTheDocument();
    expect(screen.queryByText('70%')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'AI agent' })).toBeInTheDocument();
    expect(screen.getByTestId('not-costed')).toBeInTheDocument();
  });

  it('writes withheld figures as withheld, never as 0 and never blank', () => {
    const { container } = renderList({ load: load(WITHHELD) });
    expect(screen.getByText('Load withheld')).toBeInTheDocument();
    // Ceiling and peak.
    expect(screen.getAllByText('Withheld')).toHaveLength(2);
    expect(container.textContent).not.toMatch(/(^|[^\d])0%/);
    // The booking stays readable to every member.
    expect(container.textContent).toContain('40%');
  });

  it('withholds a hidden share by name and still says the person is over', () => {
    const { container } = renderList({
      load: load(
        person({
          peak_pct: null,
          reason: 'withheld',
          over: true,
          shares: [
            { kind: 'this_project', project_id: 'proj-1', project_name: 'Omega', pct: 40 },
            { kind: 'other_work', project_id: null, project_name: null, pct: null },
            { kind: 'time_off', project_id: null, project_name: null, pct: 20 },
          ],
        }),
      ),
    });
    expect(
      screen.getByText('This project 40% · Other work withheld · Time off 20%'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('overalloc-chip')).toHaveTextContent('Withheld');
    expect(container.textContent).not.toMatch(/(^|[^\d])0%/);
  });

  it('does not show an unread load as an empty one', () => {
    renderList({ load: undefined, loadFailed: true });
    expect(screen.getAllByText('Not loaded').length).toBeGreaterThan(0);
    expect(screen.queryByText('Not booked')).not.toBeInTheDocument();
  });

  it('has no booking controls when the reader cannot book', () => {
    renderList({ load: load(person()), canBook: false });
    expect(screen.queryByRole('button', { name: /share of this project/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /booking dates/ })).toBeNull();
  });
});

function verdict(overrides: Partial<AllocationVerdict> = {}): AllocationVerdict {
  return {
    fits: true,
    ceiling_pct: 80,
    peak_pct: 75,
    peak_reason: null,
    first_breaking_week: null,
    weeks: [],
    resolutions: null,
    as_of: '2026-03-02T09:00:00Z',
    definitions: {},
    ...overrides,
  };
}

const none = { available: false, start: null, end: null, peak_pct: null, peak_reason: null };
const BREAKS = verdict({
  fits: false,
  peak_pct: 95,
  first_breaking_week: {
    week_start: '2026-03-16',
    load_pct: 95,
    current_load_pct: 70,
    reason: null,
    ceiling_pct: 80,
    contributions: [],
  },
  resolutions: {
    shorten: {
      available: true,
      start: '2026-03-02',
      end: '2026-03-15',
      peak_pct: 75,
      peak_reason: null,
    },
    move: none,
    accept: { ...none, available: true, peak_pct: 95 },
  },
});

function reply(v: AllocationVerdict, saved = false) {
  return { data: { dry_run: !saved, saved, allocation_id: null, verdict: v } };
}

function httpError(status: number, data: unknown) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('failed', undefined, config, null, {
    status,
    statusText: '',
    headers: {},
    config,
    data,
  });
}

const isDryRun = (call: unknown[]) =>
  (call[2] as { params?: { dry_run?: number } } | undefined)?.params?.dry_run === 1;
const saves = () => postMock.mock.calls.filter((c) => !isDryRun(c));
const checks = () => postMock.mock.calls.filter(isDryRun);
const saveButton = () => screen.getByRole('button', { name: /^(Save|Remove) booking$/ });
const raise = () =>
  fireEvent.click(
    screen.getByRole('button', { name: "Increase Alice Smith's share of this project" }),
  );

describe('RosterList: booking someone', () => {
  beforeEach(() => {
    postMock.mockReset();
    toastSuccess.mockReset();
  });

  it('checks once the stepper settles, then saves on Save', async () => {
    postMock.mockResolvedValue(reply(verdict()));
    renderList({ load: load(person()), canBook: true });
    raise();
    raise();
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');

    expect(await screen.findByText(/^Fits\. Peak 75%/)).toBeInTheDocument();
    expect(checks()).toHaveLength(1);
    expect(checks()[0][1]).toEqual({
      project: 'proj-1',
      resource: 'res-1',
      share_pct: 50,
      start: '2026-03-02',
      end: '2026-03-29',
    });
    expect(saves()).toHaveLength(0);

    fireEvent.click(saveButton());
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Booked Alice Smith at 50%.'));
    expect(saves()[0][1]).not.toHaveProperty('accept_overage');
    expect(screen.queryByRole('button', { name: 'Save booking' })).toBeNull();
    expect(screen.getByRole('button', { name: /booking dates/ })).toHaveFocus();
  });

  it('says what a fitting or breaking verdict leaves out, and nothing on a removal', async () => {
    postMock.mockImplementation((_url: string, body: { share_pct: number }) =>
      Promise.resolve(reply(body.share_pct === 15 ? BREAKS : verdict())),
    );
    renderList({
      load: load(person({ booking: { share_pct: 5, start: '2026-03-02', end: '2026-03-29' } })),
      canBook: true,
    });
    raise();
    expect(await screen.findByText(/^Fits\./)).toBeInTheDocument();
    expect(screen.getByText(ASSIGNMENTS_ONLY_NOTE)).toBeInTheDocument();

    raise();
    expect(await screen.findByText(/Over the ceiling in the week of/)).toBeInTheDocument();
    expect(screen.getByText(ASSIGNMENTS_ONLY_NOTE)).toBeInTheDocument();

    const lower = screen.getByRole('button', {
      name: "Decrease Alice Smith's share of this project",
    });
    fireEvent.click(lower);
    fireEvent.click(lower);
    fireEvent.click(lower);
    expect(await screen.findByText('This removes the booking.')).toBeInTheDocument();
    expect(screen.queryByText(ASSIGNMENTS_ONLY_NOTE)).not.toBeInTheDocument();
  });

  it('offers the roster span to someone with no booking', async () => {
    postMock.mockResolvedValue(reply(verdict()));
    renderList({ load: load(person({ booking: null })), canBook: true });
    raise();
    await waitFor(() => expect(checks()).toHaveLength(1));
    expect(checks()[0][1]).toMatchObject({ share_pct: 5, start: '2026-03-02', end: '2026-04-26' });
  });

  it('removes the booking at 0', async () => {
    postMock.mockResolvedValue(reply(verdict()));
    renderList({
      load: load(person({ booking: { share_pct: 5, start: '2026-03-02', end: '2026-03-29' } })),
      canBook: true,
    });
    fireEvent.click(
      screen.getByRole('button', { name: "Decrease Alice Smith's share of this project" }),
    );
    expect(await screen.findByText('This removes the booking.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove booking' }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("Removed Alice Smith's booking."),
    );
    expect(saves()[0][1]).toMatchObject({ share_pct: 0 });
  });

  it('will not save a breaking booking without a reason', async () => {
    postMock.mockResolvedValue(reply(BREAKS));
    renderList({ load: load(person()), canBook: true });
    raise();
    expect(await screen.findByText(/Over the ceiling in the week of/)).toBeInTheDocument();
    fireEvent.click(saveButton());
    fireEvent.click(screen.getByRole('button', { name: 'Save over the ceiling' }));
    expect(screen.getByText('Enter a reason to save over the ceiling.')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(saves()).toHaveLength(0);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' Release week ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save over the ceiling' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0][1]).toMatchObject({ accept_overage: true, reason: 'Release week' });
  });

  it('takes the shorter dates into the draft and checks them, without saving', async () => {
    postMock.mockResolvedValueOnce(reply(BREAKS)).mockResolvedValue(reply(verdict()));
    renderList({ load: load(person()), canBook: true });
    raise();
    fireEvent.click(await screen.findByRole('button', { name: 'Use shorter dates' }));
    expect(screen.getByLabelText('Last day')).toHaveValue('2026-03-15');
    expect(saveButton()).toHaveFocus();
    expect(await screen.findByText(/^Fits\./)).toBeInTheDocument();
    expect(checks()[1][1]).toMatchObject({ end: '2026-03-15' });
    expect(saves()).toHaveLength(0);
  });

  it('holds the change when the check cannot complete', async () => {
    postMock.mockRejectedValue(
      httpError(503, {
        code: 'allocation_check_unavailable',
        detail: 'The allocation check could not complete. Nothing was saved.',
      }),
    );
    renderList({ load: load(person()), canBook: true });
    raise();
    expect(await screen.findByText(/could not complete\. Nothing was saved/)).toBeInTheDocument();
    fireEvent.click(saveButton());
    expect(saves()).toHaveLength(0);

    postMock.mockResolvedValue(reply(verdict()));
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/^Fits\./)).toBeInTheDocument();
  });

  it('shows the new conflict when the save is refused after a clean check', async () => {
    postMock
      .mockResolvedValueOnce(reply(verdict()))
      .mockRejectedValueOnce(
        httpError(409, { code: 'allocation_over_ceiling', detail: 'Refused.', verdict: BREAKS }),
      );
    renderList({ load: load(person()), canBook: true });
    raise();
    await screen.findByText(/^Fits\./);
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Over the ceiling in the week of/)).toBeInTheDocument();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('asks nothing while the dates are the wrong way round', async () => {
    renderList({ load: load(person()), canBook: true });
    fireEvent.click(screen.getByRole('button', { name: /booking dates/ }));
    fireEvent.change(screen.getByLabelText('Last day'), { target: { value: '2026-02-01' } });
    expect(screen.getByRole('alert')).toHaveTextContent('on or after the start date');
    await act(() => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(postMock).not.toHaveBeenCalled();
  });

  it('keeps a row being edited in view when the filter no longer matches it', () => {
    postMock.mockReturnValue(new Promise(() => {}));
    const { update } = renderList({ load: load(person()), canBook: true });
    raise();
    update({ filterQuery: 'zzz' });
    const row = screen.getByRole('listitem');
    expect(within(row).getByText('Alice Smith')).toBeInTheDocument();
  });
});
