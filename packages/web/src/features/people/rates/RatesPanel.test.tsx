import { QueryClient } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { RatesPanel } from './RatesPanel';

const h = vi.hoisted(() => ({
  bp: 'lg' as 'sm' | 'lg',
  online: true,
  rows: [] as Record<string, unknown>[],
  get: vi.fn(),
  post: vi.fn(),
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => h.bp }));
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => h.online }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { timezone: 'UTC', date_format: 'us' }, isLoading: false }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: h.get, post: h.post } }));

const COVERAGE = {
  currency: 'USD',
  as_of: new Date().toISOString(),
  resource_count: 3,
  missing_rate_count: 2,
  logged_hours: '480.00',
  priced_hours: '312.00',
  unpriced_hours: '168.00',
  definitions: { priced_hours: 'Server sentence about priced hours.' },
};
// Deliberately NOT 312 x 118: a client that multiplied would print another number.
const CHANGE = {
  resource_id: 'r1',
  currency: 'USD',
  cost_rate_before: null,
  cost_rate_after: '118.00',
  dry_run: true,
  as_of: COVERAGE.as_of,
  total_hours: '312.00',
  total_delta: '36800.12',
  missing_rate_count_after: 1,
};

function refusal(status: number, data: unknown) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('refused', undefined, config, null, {
    status,
    data,
    statusText: '',
    headers: {},
    config,
  });
}

const render = (props: Partial<Parameters<typeof RatesPanel>[0]> = {}) =>
  renderWithRouter(<RatesPanel isAdmin grant={null} {...props} />);
const consequence = () => screen.getByTestId('rate-consequence');
const save = () => screen.getByRole('button', { name: 'Save rate' });

describe('RatesPanel', () => {
  beforeEach(() => {
    h.bp = 'lg';
    h.online = true;
    h.rows = [
      { id: 'r1', name: 'Diego', job_role: 'Backend', cost_rate: null },
      { id: 'r2', name: 'Jon', job_role: '', cost_rate: '104.00' },
      { id: 'r3', name: 'Wei', job_role: 'QA', cost_rate: null },
    ];
    h.get.mockReset().mockImplementation((url: string) =>
      Promise.resolve({
        data: url.startsWith('/resources/rate-coverage')
          ? COVERAGE
          : { count: h.rows.length, next: null, previous: null, results: h.rows },
      }),
    );
    h.post
      .mockReset()
      .mockImplementation((_url: string, body: { dry_run: boolean; cost_rate: string | null }) =>
        Promise.resolve({ data: { ...CHANGE, dry_run: body.dry_run } }),
      );
  });

  it('shows rates, a dashed Add rate for each missing one, and the coverage line', async () => {
    render();
    expect(
      await screen.findByRole('button', { name: 'Edit rate for Jon, $104.00/h' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add rate for Diego' })).toHaveClass('border-dashed');
    expect(screen.getByTestId('rate-coverage')).toHaveTextContent(
      '312 of 480 logged hours have a rate.',
    );
    expect(screen.queryByTestId('rate-editor-banner')).toBeNull();
  });

  it('links each name to the Directory record, except a deactivated one (#5589)', async () => {
    h.rows.push({ id: 'r4', name: 'Gone', job_role: '', cost_rate: null, is_deleted: true });
    render();
    expect(await screen.findByRole('link', { name: 'Diego' })).toHaveAttribute(
      'href',
      '/people?view=directory&person=r1',
    );
    expect(screen.getByText('Gone')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Gone' })).toBeNull();
  });

  it('focuses the person named by the link (#5590)', async () => {
    renderWithRouter(<RatesPanel isAdmin grant={null} />, {
      initialEntries: ['/people?view=rates&person=r2'],
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Edit rate for Jon/ })).toHaveFocus(),
    );
  });

  it('lists deactivated people when the link asks for them', async () => {
    renderWithRouter(<RatesPanel isAdmin grant={null} />, {
      initialEntries: ['/people?view=rates&person=r9&deactivated=1'],
    });
    expect(await screen.findByText('The person you opened isn’t in this list.')).toBeVisible();
    expect(h.get).toHaveBeenCalledWith('/resources/', {
      params: { page_size: 200, resource_kind: 'person', include_deleted: 'true' },
    });
  });

  it('combines name search, job role and Missing rate (#5591)', async () => {
    const user = userEvent.setup();
    render();
    const search = await screen.findByRole('searchbox', { name: 'Search by name' });
    const role = screen.getByRole('combobox', { name: 'Job role' });
    expect(
      within(role)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All job roles', 'Backend', 'QA', 'No role set']);

    await user.type(search, 'jo');
    expect(screen.getByText('Jon')).toBeInTheDocument();
    expect(screen.queryByText('Wei')).toBeNull();
    expect(screen.getByText('Showing 1 of 3 people.')).toBeInTheDocument();

    // Jon has a rate, so adding Missing rate empties the list without claiming all are rated.
    await user.click(screen.getByRole('button', { name: 'Missing rate · 2' }));
    expect(screen.getByText('No people match these filters.')).toBeInTheDocument();
    expect(screen.queryByText('Nobody is missing a rate.')).toBeNull();

    await user.clear(search);
    await user.selectOptions(role, 'QA');
    expect(screen.getByText('Wei')).toBeInTheDocument();
    expect(screen.queryByText('Diego')).toBeNull();

    await user.selectOptions(role, 'No role set');
    expect(screen.getByText('No people match these filters.')).toBeInTheDocument();
  });

  it('keeps the edited row while filters exclude it, then hands focus to the search', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: /Edit rate for Jon/ }));
    const search = screen.getByRole('searchbox', { name: 'Search by name' });
    await user.type(search, 'wei');
    const box = screen.getByRole('textbox', { name: 'Hourly rate (USD)' });
    expect(screen.getByText('Jon')).toBeInTheDocument();
    box.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByText('Jon')).toBeNull();
    expect(search).toHaveFocus();
  });

  it('filters to missing rates from the chip', async () => {
    render();
    const chip = await screen.findByRole('button', { name: 'Missing rate · 2' });
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Jon')).toBeNull();
    expect(screen.getByText('Wei')).toBeInTheDocument();
  });

  it('shows the server’s consequence before Save turns on, then saves the same amount', async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
    const box = screen.getByRole('textbox', { name: 'Hourly rate (USD)' });
    expect(box).toHaveFocus();
    expect(save()).toBeDisabled();
    await user.type(box, '118');
    expect(save()).toBeDisabled();
    await waitFor(() =>
      expect(consequence()).toHaveTextContent(
        'Saving costs all 312 of Diego’s logged hours at $118.00/h, past and future. ' +
          'Adds $36,800.12 to cost to date. 1 in the Directory will still have no rate.',
      ),
    );
    expect(h.post.mock.calls).toEqual([
      ['/resources/r1/rate/', { cost_rate: '118', dry_run: true }],
    ]);
    await user.click(save());
    expect(await screen.findByText('Saved. Diego costs $118.00/h.')).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['project-cost'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['program-rollup'] });
    invalidate.mockRestore();
    expect(h.post).toHaveBeenLastCalledWith('/resources/r1/rate/', {
      cost_rate: '118',
      dry_run: false,
    });
    expect(screen.getByRole('button', { name: 'Add rate for Diego' })).toHaveFocus();
  });

  it('drops the consequence and turns Save off as soon as the amount changes', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
    const box = screen.getByRole('textbox');
    await user.type(box, '118');
    await waitFor(() => expect(save()).toBeEnabled());
    await user.type(box, '9');
    expect(save()).toBeDisabled();
    expect(consequence()).not.toHaveTextContent('$118.00');
  });

  it('refuses a malformed amount without asking the server', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
    await user.type(screen.getByRole('textbox'), '-5');
    expect(consequence()).toHaveTextContent('Enter an amount such as 85 or 85.50.');
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('does not treat the same rate written differently as a change', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: /Edit rate for Jon/ }));
    await user.clear(screen.getByRole('textbox'));
    await user.type(screen.getByRole('textbox'), '104');
    expect(consequence()).toHaveTextContent('This is the current rate.');
    expect(save()).toBeDisabled();
  });

  it('says what clearing a rate does', async () => {
    h.post.mockResolvedValue({
      data: {
        ...CHANGE,
        cost_rate_after: null,
        total_hours: '10.00',
        total_delta: '-1040.00',
        missing_rate_count_after: 3,
      },
    });
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: /Edit rate for Jon/ }));
    await user.clear(screen.getByRole('textbox'));
    await waitFor(() =>
      expect(consequence()).toHaveTextContent(
        'Saving leaves all 10 of Jon’s logged hours without a price. ' +
          'Takes $1,040.00 off cost to date. 3 in the Directory will have no rate.',
      ),
    );
    expect(h.post).toHaveBeenLastCalledWith('/resources/r2/rate/', {
      cost_rate: null,
      dry_run: true,
    });
  });

  it('keeps the form and shows the server’s reason when the save is refused', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
    await user.type(screen.getByRole('textbox'), '118');
    await waitFor(() => expect(save()).toBeEnabled());
    h.post.mockRejectedValueOnce(refusal(403, { detail: 'You need the Rate editor grant.' }));
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Rate not saved. You need the Rate editor grant.',
    );
    expect(screen.getByRole('textbox')).toHaveValue('118');
  });

  it('says a failed check failed, and offers another try', async () => {
    h.post.mockRejectedValueOnce(refusal(500, {}));
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
    await user.type(screen.getByRole('textbox'), '118');
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t check this rate.');
    expect(save()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(save()).toBeEnabled());
  });

  it('asks for nothing while offline', async () => {
    h.online = false;
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
    await user.type(screen.getByRole('textbox'), '118');
    expect(consequence()).toHaveTextContent('You’re offline.');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('Escape closes the editor and returns focus to the rate', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: /Edit rate for Jon/ }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('button', { name: /Edit rate for Jon/ })).toHaveFocus();
  });

  it('lets a workspace admin list deactivated people', async () => {
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Show deactivated' }));
    await waitFor(() =>
      expect(h.get).toHaveBeenCalledWith('/resources/', {
        params: { page_size: 200, resource_kind: 'person', include_deleted: 'true' },
      }),
    );
  });

  it('offers a retry when rates do not load', async () => {
    h.get.mockRejectedValue(refusal(500, {}));
    render();
    expect(await screen.findByText('Rates didn’t load.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  describe('for a Rate editor', () => {
    const grant = {
      scope_all: true,
      granted_by_name: 'Dana M.',
      granted_at: '2026-11-03T10:00:00Z',
    };

    it('says who gave the grant and that a new rate reaches past hours', async () => {
      render({ isAdmin: false, grant });
      const banner = await screen.findByTestId('rate-editor-banner');
      expect(banner).toHaveTextContent(/Granted by Dana M\. on .*2026/);
      expect(banner).toHaveTextContent('re-prices hours already logged');
      // There is no start date on a rate, so nothing may promise one.
      expect(banner).not.toHaveTextContent(/earlier costs|from the date/);
      expect(screen.queryByRole('button', { name: 'Show deactivated' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Granting Rate editor' })).toBeNull();
    });

    it('edits one rate in a sheet on a phone, and leaves granting to the desktop', async () => {
      h.bp = 'sm';
      const user = userEvent.setup();
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
      render({ isAdmin: false, grant });
      await user.click(await screen.findByRole('button', { name: 'Add rate for Diego' }));
      const sheet = screen.getByRole('dialog', { name: 'Diego' });
      await user.type(within(sheet).getByRole('textbox'), '118');
      await waitFor(() => expect(consequence()).toHaveTextContent('Adds $36,800.12'));
      await user.click(within(sheet).getByRole('button', { name: 'Save rate' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      const note = screen.getByRole('region', { name: 'Granting Rate editor' });
      expect(note).toHaveTextContent('Granting Rate editor is on desktop People › Grants.');
      await user.click(within(note).getByRole('button', { name: 'Copy link' }));
      expect(await within(note).findByText('Link copied.')).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/people?view=grants`);
    });
  });
});
