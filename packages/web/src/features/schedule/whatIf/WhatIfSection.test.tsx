import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AxiosResponse } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIXTURE_TASKS } from '@/fixtures/tasks';
import { RECALCULATION_DEBOUNCE_MS } from '@/hooks/useAfterRecalculation';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { axiosRefusal } from '@/test/axiosError';
import type { Task } from '@/types';
import { WhatIfSection } from './WhatIfSection';
import { whatIfResponse } from './whatIfFixture';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: null, isLoading: false }),
}));

const TASK: Task = { ...FIXTURE_TASKS[0], id: 'frame', name: 'Frame walls', duration: 5 };

const WHATIF = '/projects/p1/monte-carlo/whatif/';
const DERIVATION = '/projects/p1/schedule/derivation/';

const DERIVED = {
  quantity: 'p80',
  pass: 'monte_carlo',
  value: '2027-06-11',
  value_at_day_start: false,
  cpm_finish: '2027-06-02',
  cpm_finish_at_day_start: false,
  delta_vs_cpm_days: 9,
  drivers: [{ task_id: 'frame', index: 0.72, qualified_id: 'WHAT-T-2' }],
  external_inputs: null,
  n_simulations: 1000,
  last_run_at: '2027-05-01T10:00:00Z',
  forecast_staleness: 'project_changed',
  plan_version: 1,
  plan_version_current: 2,
};

function ok(body: unknown) {
  return Promise.resolve({ data: body } as AxiosResponse);
}

function refusal(status: number, body: unknown, retryAfter?: string) {
  const err = axiosRefusal(status, body);
  (err.response as AxiosResponse).headers = retryAfter ? { 'retry-after': retryAfter } : {};
  return Promise.reject(err);
}

function renderSection() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WhatIfSection projectId="p1" task={TASK} tasks={[TASK]} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'What if the duration changes?' }));
}

const run = () => fireEvent.click(screen.getByRole('button', { name: 'See the effect' }));

beforeEach(() => {
  getMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('WhatIfSection', () => {
  it('asks nothing until the user runs it, and says nothing is saved first', () => {
    renderSection();
    expect(screen.getByText(/Nothing is saved\./)).toBeInTheDocument();
    expect(screen.getByText('Planned duration: 5 working days.')).toBeInTheDocument();
    expect(getMock).not.toHaveBeenCalled();
  });

  it('shows the answer in words and as a table', async () => {
    getMock.mockReturnValue(ok(whatIfResponse()));
    renderSection();
    run();
    await screen.findByText(/moves 7 calendar days later, to Jun 18, 2027/);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledWith(
      WHATIF,
      expect.objectContaining({ params: { task_id: 'frame', duration_delta: 5 } }),
    );
    const table = screen.getByRole('table', { name: 'Project finish now and with the change' });
    expect(
      within(table).getByRole('row', { name: /P95.*Jun 28, 2027.*10 cal d later/ }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('row', { name: /Calculated finish.*Jun 2, 2027.*Jun 9, 2027/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/The critical path changes/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was saved\./)).toBeInTheDocument();
    expect(screen.getByText(/1,000 simulations each/)).toBeInTheDocument();
  });

  it('an absolute duration starts from the planned one and is sent as new_duration', async () => {
    getMock.mockReturnValue(ok(whatIfResponse()));
    renderSection();
    const field = screen.getByLabelText('working days');
    fireEvent.change(field, { target: { value: '9' } });
    fireEvent.change(screen.getByLabelText('Kind of change'), { target: { value: 'shorter' } });
    expect(field).toHaveValue('9');
    fireEvent.change(screen.getByLabelText('Kind of change'), { target: { value: 'exactly' } });
    expect(field).toHaveValue('5');
    fireEvent.change(field, { target: { value: '12' } });
    run();
    await screen.findByRole('table');
    expect(getMock).toHaveBeenCalledWith(
      WHATIF,
      expect.objectContaining({ params: { task_id: 'frame', new_duration: 12 } }),
    );
  });

  it('refuses a bad entry on the field, without a request', () => {
    renderSection();
    const field = screen.getByLabelText('working days');
    fireEvent.change(field, { target: { value: 'soon' } });
    run();
    expect(field).toHaveAccessibleDescription(/whole number of working days, 1 or more/);
    expect(field).toHaveFocus();
    expect(getMock).not.toHaveBeenCalled();
  });

  it('stays visibly pending and ignores a second press while it runs', async () => {
    let answer: (v: unknown) => void = () => {};
    getMock.mockReturnValue(new Promise((r) => (answer = r)));
    renderSection();
    run();
    await screen.findByText(/Simulating the project with and without the change/);
    const busy = screen.getByRole('button', { name: 'Working…' });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    expect(busy).toBeEnabled();
    fireEvent.click(busy);
    expect(getMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer({ data: whatIfResponse() });
      await Promise.resolve();
    });
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });

  it('the same change can be asked again', async () => {
    getMock.mockReturnValue(ok(whatIfResponse()));
    renderSection();
    run();
    await screen.findByRole('table');
    run();
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['429', 429, { detail: 'throttled' }],
    ['a busy simulation slot', 503, { code: 'simulation_busy', detail: 'busy' }],
  ])('%s counts down and never retries on its own', async (_name, status, body) => {
    vi.useFakeTimers();
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    getMock.mockImplementation(() => refusal(status, body, '2'));
    renderSection();
    run();
    await advance(0);
    expect(screen.getByText(/too many requests came in at once/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again in 2 s' }));
    expect(getMock).toHaveBeenCalledTimes(1);
    await advance(2100);
    expect(screen.getByText('Ready to try again.')).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledTimes(1);
    run();
    await advance(0);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("shows the server's own reason for a refusal", async () => {
    getMock.mockImplementation(() =>
      refusal(400, { detail: 'task_id is not a committed task in this project.' }),
    );
    renderSection();
    run();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'task_id is not a committed task in this project.',
    );
  });

  it('a run stopped at the time budget offers the same change with fewer simulations', async () => {
    getMock.mockImplementationOnce(() =>
      refusal(503, { code: 'simulation_time_exceeded', detail: 'Retry with fewer.' }),
    );
    getMock.mockReturnValue(ok(whatIfResponse({ n_simulations: 200 })));
    renderSection();
    run();
    fireEvent.click(await screen.findByRole('button', { name: 'Try with 200 simulations' }));
    expect(await screen.findByText(/200 simulations each/)).toBeInTheDocument();
    expect(getMock).toHaveBeenLastCalledWith(
      WHATIF,
      expect.objectContaining({
        params: { task_id: 'frame', duration_delta: 5, n_simulations: 200 },
      }),
    );
  });

  it('a recalculation flags the answer instead of rerunning it', async () => {
    getMock.mockReturnValue(ok(whatIfResponse()));
    renderSection();
    run();
    await screen.findByRole('table');
    vi.useFakeTimers();
    act(() => useSchedulerStore.setState((s) => ({ recalcSeq: s.recalcSeq + 1 })));
    act(() => void vi.advanceTimersByTime(RECALCULATION_DEBOUNCE_MS + 10));
    expect(screen.getByText(/The schedule changed after this what-if ran/)).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  describe('What drives the P80 date?', () => {
    async function openDrivers(answer: () => unknown) {
      getMock.mockImplementation((url: string) =>
        url === DERIVATION ? answer() : ok(whatIfResponse()),
      );
      renderSection();
      run();
      const toggle = await screen.findByRole('button', { name: 'What drives the P80 date?' });
      expect(getMock).toHaveBeenCalledTimes(1);
      fireEvent.click(toggle);
    }

    it('explains the saved forecast and says that is what it explains', async () => {
      await openDrivers(() => ok(DERIVED));
      expect(await screen.findByText(/From the saved forecast of/)).toHaveTextContent(
        /P80 Jun 11, 2027.*A what-if never changes it.*The plan has changed since it ran/,
      );
      expect(screen.getByRole('img', { name: /Frame walls: 72% sensitivity/ })).toBeInTheDocument();
      expect(getMock).toHaveBeenLastCalledWith(
        DERIVATION,
        expect.objectContaining({ params: { quantity: 'p80' } }),
      );
    });

    it('says so when no forecast was ever saved', async () => {
      await openDrivers(() => refusal(404, { detail: 'No simulation result available' }));
      expect(await screen.findByText(/no saved forecast yet/)).toBeInTheDocument();
    });

    it('offers a retry on a failure', async () => {
      await openDrivers(() => refusal(500, { detail: 'boom' }));
      expect(await screen.findByText(/Couldn't load what drives the P80 date/)).toBeInTheDocument();
      const before = getMock.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(getMock.mock.calls.length).toBe(before + 1));
    });
  });
});
