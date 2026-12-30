import { screen, waitFor, within, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaselineComparison } from '@/api/types';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { BaselineComparisonPage, formatMove, resolvePair } from './BaselineComparisonPage';
import type { ApiBaseline } from '@/hooks/useBaselines';

const getMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));

const baseline = (id: string, name: string, active = false): ApiBaseline => ({
  id,
  project: 'p1',
  name,
  created_by: 1,
  created_at: '2026-03-03T00:00:00Z',
  is_active: active,
  has_cpm_dates: true,
  task_count: 1,
});
const B1 = baseline('b1', 'Baseline 1');
const B2 = baseline('b2', 'Baseline 2', true);

function comparison(over: Partial<BaselineComparison> = {}): BaselineComparison {
  const side = (b: ApiBaseline) => ({
    id: b.id,
    name: b.name,
    created_at: b.created_at,
    is_active: b.is_active,
    has_cpm_dates: true,
    calendar_matches_capture: true,
  });
  return {
    count: 1,
    next: null,
    previous: null,
    results: [
      {
        task_id: 't1',
        task_qualified_id: 'PLAT-T-1',
        task_name: 'Pour',
        is_milestone: false,
        is_summary: false,
        presence: 'both',
        from_start: '2026-03-09',
        from_finish: '2026-03-20',
        to_start: '2026-03-16',
        to_finish: '2026-03-30',
        start_delta_working_days: 5,
        finish_delta_working_days: 6,
      },
    ],
    from_baseline: side(B1),
    to_baseline: side(B2),
    calendar: { calendars: [], working_days: 31 },
    min_days: 1,
    only_in_from: 1,
    only_in_to: 3,
    summary: {
      tasks_compared: 86,
      tasks_moved: 14,
      tasks_finishing_later: 14,
      tasks_finishing_earlier: 0,
      finish_slip_working_days_total: 41,
      top_slip: null,
      project_finish: {
        from_finish: '2026-09-04',
        to_finish: '2026-09-18',
        delta_working_days: 10,
      },
    },
    definitions: {},
    as_of: '2026-06-09T00:00:00Z',
    ...over,
  };
}

function serve(baselines: ApiBaseline[], body: BaselineComparison | Error) {
  getMock.mockImplementation((url: string) => {
    if (url.includes('/compare/')) {
      return body instanceof Error ? Promise.reject(body) : Promise.resolve({ data: body });
    }
    return Promise.resolve({ data: { results: baselines } });
  });
}

const render = () =>
  renderWithProvidersAndRouter(<BaselineComparisonPage />, {
    initialEntries: ['/projects/p1/baselines/compare'],
  });

describe('BaselineComparisonPage', () => {
  // Braces: a function returned from beforeEach runs as its teardown.
  beforeEach(() => {
    getMock.mockReset();
  });

  it('signs and words every move', () => {
    expect(formatMove(6)).toBe('+6d later');
    expect(formatMove(-2)).toBe('−2d earlier');
    expect(formatMove(0)).toBe('0d');
    expect(formatMove(null)).toBe('—');
  });

  it('falls back to the two newest when the ids are missing, unknown or equal', () => {
    const b3 = baseline('b3', 'Baseline 3');
    const ids = (f: string | null, t: string | null) =>
      resolvePair([B1, B2, b3], f, t)?.map((b) => b.id);
    expect(ids(null, null)).toEqual(['b2', 'b3']);
    expect(ids('b1', 'b1')).toEqual(['b2', 'b3']);
    expect(ids('b1', 'nope')).toEqual(['b2', 'b3']);
    expect(ids('b3', 'b1')).toEqual(['b3', 'b1']);
    expect(resolvePair([B1], null, null)).toBeNull();
  });

  it('prints the server figures and compares older to newer', async () => {
    serve([B1, B2], comparison());
    render();
    expect(await screen.findByText('14 of 86')).toBeInTheDocument();
    expect(screen.getByText('41 working days')).toBeInTheDocument();
    expect(screen.getByText('3 / 1')).toBeInTheDocument();
    expect(screen.getByText('+6d later')).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledWith('/projects/p1/baselines/b1/compare/b2/', {
      params: { min_days: 1, page: 1 },
    });
  });

  it('sends min_days=0 for unmoved tasks, and Swap reverses the pair', async () => {
    serve([B1, B2], comparison());
    render();
    fireEvent.click(await screen.findByLabelText('Include tasks that did not move'));
    await waitFor(() =>
      expect(getMock).toHaveBeenCalledWith('/projects/p1/baselines/b1/compare/b2/', {
        params: { min_days: 0, page: 1 },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    await waitFor(() =>
      expect(getMock).toHaveBeenCalledWith('/projects/p1/baselines/b2/compare/b1/', {
        params: { min_days: 0, page: 1 },
      }),
    );
  });

  it('says why the project finish cannot be computed and when the calendar changed', async () => {
    const body = comparison();
    body.from_baseline.has_cpm_dates = false;
    body.from_baseline.calendar_matches_capture = false;
    body.results = [];
    serve([B1, B2], body);
    render();
    const tile = await screen.findByTestId('not-computable');
    expect(within(tile).getByText(/Baseline 1 was captured before/)).toBeInTheDocument();
    expect(screen.getByText(/working calendar changed after Baseline 1/)).toBeInTheDocument();
    expect(screen.getByText('No task moved between these baselines.')).toBeInTheDocument();
  });

  it('asks for a second baseline', async () => {
    serve([B1], comparison());
    render();
    expect(await screen.findByText('Capture a second baseline to compare.')).toBeInTheDocument();
  });

  it('offers Retry when the comparison fails', async () => {
    serve([B1, B2], new Error('boom'));
    render();
    expect(await screen.findByText("Couldn't load the comparison.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('keeps the checkbox focused and marks the old rows busy while refetching', async () => {
    serve([B1, B2], comparison());
    render();
    const box = await screen.findByLabelText('Include tasks that did not move');
    getMock.mockImplementation(() => new Promise(() => {}));
    box.focus();
    fireEvent.click(box);
    expect(box).toHaveFocus();
    expect(screen.getByText('+6d later').closest('[aria-busy]')).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('says a baseline was deleted meanwhile, until the reader picks again', async () => {
    let first = true;
    getMock.mockImplementation((url: string) => {
      if (!url.includes('/compare/')) return Promise.resolve({ data: { results: [B1, B2] } });
      if (!first) return Promise.resolve({ data: comparison() });
      first = false;
      return Promise.reject(Object.assign(new Error('gone'), { response: { status: 404 } }));
    });
    render();
    const notice = await screen.findByText(/A baseline in this comparison was deleted/);
    fireEvent.click(await screen.findByRole('button', { name: 'Swap' }));
    expect(notice).toBeEmptyDOMElement();
    expect(notice).toBeInTheDocument();
  });

  it('shows 50 more, and offers Retry when the next page fails', async () => {
    const row = comparison().results[0];
    let fail = true;
    getMock.mockImplementation((url: string, config?: { params?: { page?: number } }) => {
      if (!url.includes('/compare/')) return Promise.resolve({ data: { results: [B1, B2] } });
      if (config?.params?.page === 1) {
        return Promise.resolve({ data: comparison({ next: 'page=2' }) });
      }
      if (fail) return Promise.reject(new Error('boom'));
      return Promise.resolve({
        data: comparison({ results: [{ ...row, task_id: 't2', task_name: 'Cure' }] }),
      });
    });
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Show 50 more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load more. Retry");
    expect(screen.getByText('Pour')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Cure')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show 50 more' })).toBeNull();
  });
});
