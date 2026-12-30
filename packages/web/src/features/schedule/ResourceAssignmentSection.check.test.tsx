/** The capacity check in the task drawer's picker: what saves, what is held, and why. */
import { AxiosError, type AxiosResponse } from 'axios';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssignmentCheck, AssignmentNotJudgedReason } from '@/api/types';
import { judgedAt, makeVerdict, notJudged } from '@/test/allocationFixtures';
import { renderWithProviders } from '@/test/utils';
import { ResourceAssignmentSection } from './ResourceAssignmentSection';

const { getMock, postMock, patchMock, breakpoint } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  patchMock: vi.fn(),
  breakpoint: { current: 'lg' },
}));
vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, patch: patchMock, delete: vi.fn() },
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => breakpoint.current }));
vi.mock('./ResourceSearchCombobox', () => ({
  ResourceSearchCombobox: ({ onSelect }: { onSelect: (id: string, name: string) => void }) => (
    <button onClick={() => onSelect('r1', 'Aisha')}>Pick Aisha</button>
  ),
}));

const SAVED = { id: 'a2', resource: 'r2', resource_name: 'Ben', units: '0.50' };

function httpError(status: number, data: unknown) {
  return new AxiosError('failed', undefined, undefined, undefined, {
    status,
    data,
  } as AxiosResponse);
}

let answer: () => Promise<{ data: AssignmentCheck }>;
const checks = () =>
  getMock.mock.calls.filter(([url]) => String(url).endsWith('/assignment-check/'));

beforeEach(() => {
  breakpoint.current = 'lg';
  answer = () => Promise.resolve({ data: judgedAt(99) });
  getMock.mockReset().mockImplementation((url: string) =>
    url.endsWith('/assignment-check/') ? answer() : Promise.resolve({ data: { results: [SAVED] } }),
  );
  postMock.mockReset().mockResolvedValue({
    data: { id: 'a1', resource: 'r1', resource_name: 'Aisha', units: '1.00', warnings: [] },
  });
  patchMock.mockReset().mockResolvedValue({ data: { ...SAVED, units: '0.80' } });
});

async function pickAisha() {
  renderWithProviders(<ResourceAssignmentSection taskId="t1" projectId="p1" />);
  await screen.findByText('Ben');
  fireEvent.click(screen.getByRole('button', { name: /add resource/i }));
  fireEvent.click(screen.getByRole('button', { name: 'Pick Aisha' }));
}

async function changeBen(value: string) {
  renderWithProviders(<ResourceAssignmentSection taskId="t1" projectId="p1" />);
  const input = await screen.findByLabelText<HTMLInputElement>('Allocation percent for Ben');
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

const alert = () => screen.findByRole('alert');

describe('adding a person', () => {
  it.each([99, 100])('saves at %i% of a 100% ceiling, with no warning', async (load) => {
    answer = () => Promise.resolve({ data: judgedAt(load) });
    await pickAisha();
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith('/task-resources/', {
      task: 't1',
      resource: 'r1',
      units: 1,
      accept_overage: false,
    });
    expect(checks()[0][1]).toMatchObject({ params: { task: 't1', resource: 'r1', units: '1.00' } });
    const saved = await screen.findByText(new RegExp(`Fits. Peak ${load}%`));
    // The sentence that outlives the check still says what it did not count (#3882).
    expect(saved).toHaveTextContent('work held only by an assignee is not counted');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('holds the save at 130%, inline, until a reason is given', async () => {
    answer = () => Promise.resolve({ data: judgedAt(130) });
    await pickAisha();
    expect(await alert()).toHaveTextContent('takes Aisha to 130% against a ceiling of 100%');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(screen.getByRole('alert')).getByTestId('overalloc-glyph')).toHaveTextContent('▲');

    fireEvent.click(screen.getByRole('button', { name: 'Save over the ceiling' }));
    expect(screen.getByText('Enter a reason to save over the ceiling.')).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/why is this OK/), { target: { value: 'Launch week' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save over the ceiling' }));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/task-resources/',
        expect.objectContaining({ accept_overage: true, reason: 'Launch week' }),
      ),
    );
    await waitFor(() => expect(screen.queryByText(/Over the ceiling in/)).toBeNull());
  });

  it('drops the change on Cancel and returns focus to the picker', async () => {
    answer = () => Promise.resolve({ data: judgedAt(130) });
    await pickAisha();
    await alert();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: /add resource/i })).toHaveFocus());
  });

  it.each<[AssignmentNotJudgedReason, RegExp]>([
    ['not_on_your_roster', /aren't on the roster/],
    ['no_upcoming_dates', /no scheduled days/],
    ['not_counted', /add no load/],
    ['window_too_long', /longer than the check covers/],
  ])('says "not checked" and why for %s, and never "fits"', async (reason, why) => {
    answer = () => Promise.resolve({ data: notJudged(reason) });
    await pickAisha();
    const note = await screen.findByText(/Load not checked for Aisha/);
    expect(note).toHaveTextContent(why);
    expect(note).not.toHaveTextContent(/fits/i);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  });

  it('holds the change when the check fails, and saves once a retry answers', async () => {
    answer = () => Promise.reject(httpError(503, { detail: 'The check could not complete.' }));
    await pickAisha();
    expect(await alert()).toHaveTextContent('The check could not complete.');
    expect(postMock).not.toHaveBeenCalled();
    answer = () => Promise.resolve({ data: judgedAt(80) });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  });

  it('explains a role refusal and offers no retry', async () => {
    answer = () => Promise.reject(httpError(403, { detail: 'No.' }));
    await pickAisha();
    expect(await alert()).toHaveTextContent('needs the Resource Manager role');
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
  });

  it('shows the verdict of a save refused after a clean check, and does not resend', async () => {
    postMock.mockRejectedValueOnce(
      httpError(409, { code: 'allocation_over_ceiling', detail: 'x', verdict: makeVerdict(120) }),
    );
    await pickAisha();
    expect(await alert()).toHaveTextContent('takes Aisha to 120%');
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('puts the verdict in a bottom sheet on a phone, and keeps the change when it closes', async () => {
    breakpoint.current = 'sm';
    answer = () => Promise.resolve({ data: judgedAt(130) });
    await pickAisha();
    const sheet = await screen.findByRole('dialog', { name: 'Over the ceiling: Aisha' });
    expect(within(sheet).getByRole('alert')).toHaveTextContent('130%');
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    document.removeEventListener('keydown', underneath);
    expect(screen.queryByRole('dialog')).toBeNull();
    // A drawer below listens on the document; the sheet's Escape must not reach it.
    expect(underneath).not.toHaveBeenCalled();
    expect(screen.getByText(/Over the ceiling. Not saved/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
  });
});

describe('changing an allocation', () => {
  it('checks the new units and saves them when they fit', async () => {
    await changeBen('80');
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/task-resources/a2/', {
        units: 0.8,
        accept_overage: false,
      }),
    );
    expect(patchMock).toHaveBeenCalledTimes(1);
  });

  it('puts the saved number back on Cancel', async () => {
    answer = () => Promise.resolve({ data: judgedAt(130) });
    await changeBen('90');
    expect(await alert()).toHaveTextContent('takes Ben to 130%');
    expect(screen.getByLabelText('Allocation percent for Ben')).toHaveValue(90);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Allocation percent for Ben')).toHaveValue(50);
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('drops the held change when the saved number is typed back', async () => {
    answer = () => Promise.resolve({ data: judgedAt(130) });
    await changeBen('90');
    await alert();
    const input = screen.getByLabelText('Allocation percent for Ben');
    fireEvent.change(input, { target: { value: '50' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(patchMock).not.toHaveBeenCalled();
  });
});
