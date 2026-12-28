import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { ATLAS, WHAT_IF, WHAT_IF_EMPTY, WHAT_IF_LATE } from './whatIfFixture';
import { WhatIfPage } from './WhatIfPage';

const breakpoint = vi.hoisted(() => ({ current: 'lg' }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => breakpoint.current }));
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get } }));
vi.mock('@/hooks/useUserDateFormat', () => ({
  useUserDateFormat: () => ({ fmtDateLong: (v: string) => v }),
}));

const httpError = (status: number) =>
  new AxiosError('x', undefined, undefined, undefined, {
    status,
    statusText: '',
    data: {},
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

function Address() {
  const { pathname, search } = useLocation();
  return <output data-testid="address">{pathname + search}</output>;
}
const address = () => new URL(screen.getByTestId('address').textContent ?? '', 'https://x.test');
const lastParams = () => (get.mock.calls.at(-1)?.[1] as { params: Record<string, string> }).params;

const open = (at = '/people/what-if') =>
  renderWithProvidersAndRouter(
    <>
      <WhatIfPage />
      <Address />
    </>,
    { initialEntries: [at] },
  );
const grid = (name: string) => screen.findByRole('grid', { name });

describe('WhatIfPage', () => {
  beforeEach(() => {
    breakpoint.current = 'lg';
    get.mockReset();
    get.mockResolvedValue({ data: WHAT_IF });
    setFeatureFlag(SHELL_V2_FLAG, true);
  });

  it('bands both grids, marks over cells and the modeled seat, and prints one legend', async () => {
    open();
    const before = await grid('Load before the hire');
    const after = await grid('Load after the hire');
    const bands = (table: HTMLElement, name: RegExp) =>
      within(within(table).getByRole('row', { name }))
        .getAllByRole('gridcell')
        .map((c) => c.dataset.band);
    expect(bands(before, /Ana/).slice(3, 6)).toEqual(['gt115', 'gt115', 'gt115']);
    // 115 is the last week of the first over band, 116 the first of the next, 100 is full.
    expect(bands(after, /Ana/).slice(3, 6)).toEqual(['gt115', '101-115', '80-100']);
    expect(bands(after, /Ben/)[5]).toBe('gt115');
    expect(bands(after, /modeled seat/).slice(3, 9)).toEqual([
      'none',
      '80-100',
      '80-100',
      '60-79',
      '40-59',
      '40-59',
    ]);
    for (const cell of screen.getAllByRole('gridcell')) {
      expect(cell.textContent?.includes('▲')).toBe(
        ['101-115', 'gt115'].includes(cell.dataset.band ?? ''),
      );
    }
    expect(within(before).queryByText('(modeled seat)')).toBeNull();
    expect(screen.getAllByRole('list', { name: 'Load legend' })).toHaveLength(1);
  });

  it('states both figures, what the hire does not fix, and that nothing is saved', async () => {
    open();
    const effect = await screen.findByRole('region', { name: 'Effect of the hire' });
    expect(effect).toHaveTextContent('14 to 9');
    expect(effect).toHaveTextContent('140% to 120%');
    expect(effect).toHaveTextContent(
      'Of the 9 that remain, 6 fall before the start date; 3 are more than the hire can take that week.',
    );
    expect(effect).toHaveTextContent('3 more person-weeks over 100% are in other roles.');
    expect(screen.getByText(/Nothing is saved or booked\./)).toBeInTheDocument();
    expect(screen.queryByText(/save|scenario|enterprise|upgrade/i)?.textContent).toMatch(
      /Nothing is saved/,
    );
  });

  it('keeps every input in the address, sends it, and resets to none', async () => {
    open();
    await grid('Load after the hire');
    expect(lastParams()).toEqual({});
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'Designer' } });
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-05-04' } });
    fireEvent.click(screen.getByRole('button', { name: 'Increase Ramp-up' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Decrease Productivity in the first week' }),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Decrease Weekly capacity, share of full time' }),
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'Borealis' }));
    const expected = {
      role: 'Designer',
      start: '2026-05-04',
      ramp_weeks: '5',
      ramp_from: '20',
      capacity: '90',
      projects: ATLAS,
    };
    expect(Object.fromEntries(address().searchParams)).toEqual(expected);
    await waitFor(() => expect(lastParams()).toEqual(expected));

    // Every project ticked is "all", which is the address saying nothing.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Borealis' }));
    expect(address().searchParams.has('projects')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(address().search).toBe('');
    // Back to the first question, whose answer is still fresh: the controls show it.
    expect(await screen.findByText('4 weeks')).toBeInTheDocument();
    expect(screen.getByLabelText('Role')).toHaveValue('Backend engineer');
  });

  it('copies a link of the inputs, and says when it cannot', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    open();
    await grid('Load after the hire');
    const copy = screen.getByRole('button', { name: 'Copy link' });
    fireEvent.click(copy);
    expect(await screen.findByText(/Link copied\. It holds these inputs/)).toBeInTheDocument();
    expect(new URL(writeText.mock.calls[0][0] as string).searchParams.get('start')).toBe(
      '2026-03-30',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Increase Ramp-up' }));
    expect(screen.queryByText(/Link copied/)).toBeNull();
    writeText.mockRejectedValue(new Error('denied'));
    fireEvent.click(copy);
    expect(await screen.findByText(/Couldn’t copy/)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('says the peak cannot be computed when the hire starts after the window', async () => {
    get.mockResolvedValue({ data: WHAT_IF_LATE });
    open('/people/what-if?start=2026-07-20');
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'Peak after the start date can’t be computed',
    );
    expect(screen.getByText('The 14 that remain fall before the start date.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pick an earlier start date' }));
    expect(screen.getByLabelText('Start date')).toHaveFocus();
  });

  it('blames capacity, not the date, when an in-window start has no computable week', async () => {
    get.mockResolvedValue({
      data: { ...WHAT_IF, peak_after_start_pct: { before: null, after: null } },
    });
    open('/people/what-if');
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'nobody with this role has capacity after the start date',
    );
    expect(screen.queryByRole('button', { name: 'Pick an earlier start date' })).toBeNull();
  });

  it.each([
    ['no_projects', 'No load to model'],
    ['no_people', 'No people to model'],
    ['all_withheld', 'Load is withheld for your projects'],
    ['no_roles', 'No job roles to hire for'],
    ['no_people_in_role', 'Nobody on your projects is a Pilot'],
  ] as const)('names the empty reason %s', async (reason, title) => {
    get.mockResolvedValue({
      data: { ...WHAT_IF_EMPTY, reason, inputs: { ...WHAT_IF_EMPTY.inputs, role: 'Pilot' } },
    });
    open();
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('offers Reset, not Retry, for an input the server refuses', async () => {
    get.mockRejectedValue(httpError(400));
    open('/people/what-if?start=soon');
    expect(await screen.findByRole('heading', { name: 'An input can’t be used' })).toBeVisible();
    get.mockResolvedValue({ data: WHAT_IF });
    fireEvent.click(screen.getByRole('button', { name: 'Reset inputs' }));
    expect(await grid('Load after the hire')).toBeInTheDocument();
  });

  it('keeps the inputs on screen when a later read fails', async () => {
    open();
    await grid('Load after the hire');
    get.mockRejectedValue(httpError(503));
    fireEvent.click(screen.getByRole('button', { name: 'Increase Ramp-up' }));
    expect(await screen.findByText('Couldn’t load the capacity model.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Inputs' })).toBeInTheDocument();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('shows one grid and six weeks at a time on a phone', async () => {
    breakpoint.current = 'sm';
    open();
    const after = await grid('Load after the hire');
    expect(within(after).getAllByRole('columnheader')).toHaveLength(7);
    expect(within(after).getByRole('columnheader', { name: /Starts/ })).toBeInTheDocument();
    expect(screen.queryByRole('grid', { name: 'Load before the hire' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Before' }));
    expect(screen.getByRole('grid', { name: 'Load before the hire' })).toBeInTheDocument();
    const later = screen.getByRole('button', { name: 'Later weeks' });
    fireEvent.click(later);
    expect(later).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Earlier weeks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Earlier weeks' }));
    expect(screen.getByRole('button', { name: 'Earlier weeks' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('is behind the shell v2 flag', () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    open();
    expect(address().pathname).toBe('/resources');
    expect(get).not.toHaveBeenCalled();
  });
});
