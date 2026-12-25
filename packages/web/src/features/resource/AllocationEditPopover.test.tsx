/**
 * Unit tests for AllocationEditPopover (issue #85, ADR-0031).
 *
 * Drives every guard in the popover: the 1–200 validity window, the capacity check
 * before a save, the Escape / Enter keyboard contract, the Tab focus
 * trap in both directions, the unscheduled date-range fallback, and the
 * success / failure / pending outcomes of the PATCH.
 */
import { AxiosError, type AxiosResponse } from 'axios';
import { screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderWithProviders } from '@/test/utils';
import { judgedAt, makeVerdict, notJudged } from '@/test/allocationFixtures';
import { AllocationEditPopover } from './AllocationEditPopover';
import type { AllocationTask } from './resourceUtils';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const { patchMock, getMock } = vi.hoisted(() => ({
  patchMock: vi.fn<(url: string, body: unknown) => Promise<unknown>>(),
  getMock: vi.fn<(url: string, config: unknown) => Promise<unknown>>(),
}));

vi.mock('@/api/client', () => ({ apiClient: { patch: patchMock, get: getMock } }));

function makeTask(overrides: Partial<AllocationTask> = {}): AllocationTask {
  return {
    assignment_id: 'assign-1',
    id: 'task-1',
    name: 'Draft SOW',
    early_start: '2026-04-01',
    early_finish: '2026-04-10',
    // Not-started/complete windows coincide (ADR-0752 §2); most tests below
    // don't care about the in-progress-narrowing distinction.
    scheduled_start: '2026-04-01',
    units: '0.50',
    status: 'IN_PROGRESS',
    ...overrides,
  };
}

interface RenderOpts {
  task?: Partial<AllocationTask>;
  onClose?: () => void;
  onSaved?: (assignmentId: string, newUnits: number) => void;
  projectId?: string | undefined;
}

function renderPopover(opts: RenderOpts = {}) {
  const onClose = opts.onClose ?? vi.fn();
  const onSaved = opts.onSaved ?? vi.fn<(assignmentId: string, newUnits: number) => void>();
  const result = renderWithProviders(
    <AllocationEditPopover
      assignmentId="assign-1"
      task={makeTask(opts.task)}
      resourceId="res-1"
      resourceName="Anna Khoury"
      onClose={onClose}
      onSaved={onSaved}
      projectId={'projectId' in opts ? opts.projectId : 'proj-1'}
    />,
  );
  return { ...result, onClose, onSaved };
}

const saveButton = () => screen.getByRole('button', { name: 'Save changes' });

function allocationInput() {
  return screen.getByLabelText<HTMLInputElement>('Allocation');
}

beforeEach(() => {
  patchMock.mockReset().mockResolvedValue({ data: {} });
  getMock.mockReset().mockResolvedValue({ data: judgedAt(80) });
});

describe('AllocationEditPopover — initial render', () => {
  it('seeds the input from the decimal units and labels the dialog with the task', () => {
    renderPopover();
    expect(allocationInput().value).toBe('50');
    expect(
      screen.getByRole('dialog', { name: 'Edit allocation for Draft SOW' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Draft SOW')).toBeInTheDocument();
  });

  it('shows the resource name and the task date range', () => {
    renderPopover();
    expect(screen.getByText('Anna Khoury · Apr 1, 2026 – Apr 10, 2026')).toBeInTheDocument();
  });

  it('falls back to "Unscheduled" when the task has no CPM finish date', () => {
    renderPopover({ task: { early_finish: null } });
    expect(screen.getByText('Anna Khoury · Unscheduled')).toBeInTheDocument();
  });

  it('falls back to "Unscheduled" when the task has no CPM start date', () => {
    renderPopover({ task: { early_start: null, scheduled_start: null } });
    expect(screen.getByText('Anna Khoury · Unscheduled')).toBeInTheDocument();
  });

  it('renders the SPAN start (scheduled_start), not the narrowed early_start, for an in-progress task (#2677)', () => {
    // early_start has narrowed to the remaining-work window; scheduled_start
    // (ADR-0752) still carries the real span start.
    renderPopover({
      task: {
        early_start: '2026-04-08',
        scheduled_start: '2026-04-01',
        early_finish: '2026-04-10',
      },
    });
    expect(screen.getByText('Anna Khoury · Apr 1, 2026 – Apr 10, 2026')).toBeInTheDocument();
  });

  it('falls back to early_start when scheduled_start is null (not yet recalculated)', () => {
    renderPopover({ task: { early_start: '2026-04-01', scheduled_start: null } });
    expect(screen.getByText('Anna Khoury · Apr 1, 2026 – Apr 10, 2026')).toBeInTheDocument();
  });

  it('focuses the allocation input on mount', () => {
    renderPopover();
    expect(document.activeElement).toBe(allocationInput());
  });
});

describe('AllocationEditPopover — validity window (1–200)', () => {
  it('accepts a value inside the window: no error message, Save enabled', () => {
    renderPopover();
    expect(screen.queryByText('Enter a value between 1 and 200.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    expect(allocationInput().className).toContain('border-neutral-border');
  });

  it('rejects a value above 200 with an inline message and a critical border', async () => {
    const user = userEvent.setup();
    renderPopover();
    const input = allocationInput();
    await user.clear(input);
    await user.type(input, '201');

    expect(screen.getByText('Enter a value between 1 and 200.')).toBeInTheDocument();
    expect(input.className).toContain('border-semantic-critical');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('rejects a value below 1', async () => {
    const user = userEvent.setup();
    renderPopover();
    const input = allocationInput();
    await user.clear(input);
    await user.type(input, '0');

    expect(screen.getByText('Enter a value between 1 and 200.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('accepts exactly 1 and exactly 200 (inclusive bounds)', async () => {
    const user = userEvent.setup();
    renderPopover();
    const input = allocationInput();

    await user.clear(input);
    await user.type(input, '1');
    expect(screen.queryByText('Enter a value between 1 and 200.')).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, '200');
    expect(screen.queryByText('Enter a value between 1 and 200.')).not.toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it('an emptied field is invalid but shows no error message yet (nothing typed)', async () => {
    const user = userEvent.setup();
    renderPopover();
    const input = allocationInput();
    await user.clear(input);

    expect(input.value).toBe('');
    expect(screen.queryByText('Enter a value between 1 and 200.')).not.toBeInTheDocument();
    expect(input.className).toContain('border-neutral-border');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });
});

describe('AllocationEditPopover — capacity check before saving', () => {
  async function enter(value: string) {
    const user = userEvent.setup();
    const rendered = renderPopover();
    await user.clear(allocationInput());
    await user.type(allocationInput(), value);
    return { user, ...rendered };
  }

  it.each([99, 100])('lets a load of %i% save, with no warning', async (load) => {
    getMock.mockResolvedValue({ data: judgedAt(load) });
    await enter('75');
    expect(saveButton()).toBeDisabled();
    expect(await screen.findByText(new RegExp(`Fits. Peak ${load}%`))).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByTestId('overalloc-glyph')).not.toBeInTheDocument();
    expect(getMock).toHaveBeenLastCalledWith(
      '/projects/proj-1/assignment-check/',
      expect.objectContaining({ params: { task: 'task-1', resource: 'res-1', units: '0.75' } }),
    );
  });

  it('saves a load of 130% only with a reason', async () => {
    getMock.mockResolvedValue({ data: judgedAt(130) });
    const { user, onSaved } = await enter('100');
    expect(await screen.findByRole('alert')).toHaveTextContent('takes Anna Khoury to 130%');
    expect(saveButton()).toBeDisabled();
    await user.type(allocationInput(), '{Enter}');
    expect(patchMock).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText(/why is this OK/), 'Agreed with Anna');
    await user.click(screen.getByRole('button', { name: 'Save over the ceiling' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('assign-1', 1));
    expect(patchMock).toHaveBeenCalledWith('/task-resources/assign-1/', {
      units: 1,
      accept_overage: true,
      reason: 'Agreed with Anna',
    });
  });

  it('says when the load was not checked, and still saves', async () => {
    getMock.mockResolvedValue({ data: notJudged('no_upcoming_dates') });
    await enter('75');
    expect(await screen.findByText(/Load not checked for Anna Khoury/)).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
  });

  it('shows the verdict of a save refused after a clean check', async () => {
    patchMock.mockRejectedValue(
      new AxiosError('conflict', undefined, undefined, undefined, {
        status: 409,
        data: { code: 'allocation_over_ceiling', detail: 'x', verdict: makeVerdict(140) },
      } as AxiosResponse),
    );
    const { user, onClose } = await enter('75');
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('takes Anna Khoury to 140%');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('AllocationEditPopover — saving', () => {
  it('PATCHes the assignment, notifies the parent, and closes on success', async () => {
    const user = userEvent.setup();
    const { onClose, onSaved } = renderPopover();
    const input = allocationInput();
    await user.clear(input);
    await user.type(input, '75');
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('assign-1', 0.75));
    expect(patchMock).toHaveBeenCalledWith('/task-resources/assign-1/', {
      units: 0.75,
      accept_overage: false,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('saves on Enter from the input', async () => {
    const user = userEvent.setup();
    const { onSaved } = renderPopover();
    const input = allocationInput();
    await user.clear(input);
    await user.type(input, '120');
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.type(input, '{Enter}');

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('assign-1', 1.2));
  });

  it('ignores Enter while the value is out of range', async () => {
    const user = userEvent.setup();
    const { onSaved, onClose } = renderPopover();
    const input = allocationInput();
    await user.clear(input);
    await user.type(input, '400{Enter}');

    expect(patchMock).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores a non-Enter key in the input', async () => {
    const user = userEvent.setup();
    renderPopover();
    await user.type(allocationInput(), '{ArrowUp}');
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('surfaces a retryable message and keeps the popover open when the PATCH fails', async () => {
    patchMock.mockRejectedValue(new Error('boom'));
    const user = userEvent.setup();
    const { onClose, onSaved } = renderPopover();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText('Save failed — please try again.')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows a pending label and disables Save while the PATCH is in flight', async () => {
    patchMock.mockImplementation(() => new Promise(() => undefined));
    const user = userEvent.setup();
    renderPopover();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const saving = await screen.findByRole('button', { name: 'Saving…' });
    expect(saving).toBeDisabled();
  });

  it('closes without saving from Cancel', async () => {
    const user = userEvent.setup();
    const { onClose } = renderPopover();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(patchMock).not.toHaveBeenCalled();
  });
});

describe('AllocationEditPopover — keyboard contract', () => {
  it('closes on Escape', async () => {
    const user = userEvent.setup();
    const { onClose } = renderPopover();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on an unrelated key', async () => {
    const user = userEvent.setup();
    const { onClose } = renderPopover();
    await user.keyboard('{Shift}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stops listening for Escape once unmounted', async () => {
    const user = userEvent.setup();
    const { onClose, unmount } = renderPopover();
    unmount();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('wraps Tab from the last control back to the first', async () => {
    const user = userEvent.setup();
    renderPopover();
    const save = screen.getByRole('button', { name: 'Save changes' });
    save.focus();
    await user.tab();
    expect(document.activeElement).toBe(allocationInput());
  });

  it('wraps Shift+Tab from the first control to the last', async () => {
    const user = userEvent.setup();
    renderPopover();
    allocationInput().focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save changes' }));
  });

  it('leaves Tab alone in the middle of the trap', async () => {
    const user = userEvent.setup();
    renderPopover();
    allocationInput().focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('leaves Shift+Tab alone in the middle of the trap', async () => {
    const user = userEvent.setup();
    renderPopover();
    screen.getByRole('button', { name: 'Cancel' }).focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(allocationInput());
  });

  it('excludes a disabled Save button from the trap, wrapping from Cancel instead', async () => {
    const user = userEvent.setup();
    renderPopover();
    const input = allocationInput();
    await user.clear(input);
    await user.type(input, '999');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    screen.getByRole('button', { name: 'Cancel' }).focus();
    await user.tab();
    expect(document.activeElement).toBe(allocationInput());
  });
});
