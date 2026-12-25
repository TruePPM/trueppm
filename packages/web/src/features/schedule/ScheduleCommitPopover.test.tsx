import { screen, fireEvent } from '@testing-library/react';
import { renderWithProviders as render } from '@/test/utils';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ComponentProps } from 'react';
import { ScheduleCommitPopover, type CommitAction } from './ScheduleCommitPopover';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

function makeRescheduleAction(
  overrides: Partial<Extract<CommitAction, { kind: 'reschedule' }>> = {},
): CommitAction {
  return {
    kind: 'reschedule',
    oldStartIso: '2026-05-17',
    newStartIso: '2026-06-05',
    ...overrides,
  };
}

function makeResizeAction(
  overrides: Partial<Extract<CommitAction, { kind: 'resize' }>> = {},
): CommitAction {
  return {
    kind: 'resize',
    oldDurationDays: 14,
    newDurationDays: 21,
    ...overrides,
  };
}

function renderPopover(props: Partial<ComponentProps<typeof ScheduleCommitPopover>> = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const onDismissByOutsideClick = vi.fn();
  const utils = render(
    <ScheduleCommitPopover
      anchor={{ x: 500, y: 300 }}
      activeSprintName={null}
      action={makeRescheduleAction()}
      isPending={false}
      error={null}
      onConfirm={onConfirm}
      onCancel={onCancel}
      onDismissByOutsideClick={onDismissByOutsideClick}
      {...props}
    />,
  );
  return { ...utils, onConfirm, onCancel, onDismissByOutsideClick };
}

describe('ScheduleCommitPopover', () => {
  beforeEach(() => {
    // Stable viewport for layout math.
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  });

  describe('cascade line (#4314)', () => {
    it('states downstream count and finish shift for a reschedule', () => {
      renderPopover({
        action: makeRescheduleAction({
          cascade: { taskId: 't1', movedCount: 3, finishDeltaDays: 2 },
        }),
      });
      expect(screen.getByTestId('commit-popover-cascade')).toHaveTextContent(
        '3 downstream tasks move; finish 2d later',
      );
    });

    it('states "finish unchanged" for a resize that leaves the finish alone', () => {
      renderPopover({
        action: makeResizeAction({
          cascade: { taskId: 't1', movedCount: 1, finishDeltaDays: 0 },
        }),
      });
      expect(screen.getByTestId('commit-popover-cascade')).toHaveTextContent(
        '1 downstream task moves; finish unchanged',
      );
    });

    it('renders no cascade line when the preview has not answered', () => {
      renderPopover();
      expect(screen.queryByTestId('commit-popover-cascade')).not.toBeInTheDocument();
    });

    it('is part of the dialog description, not only visible text', () => {
      renderPopover({
        action: makeRescheduleAction({
          cascade: { taskId: 't1', movedCount: 0, finishDeltaDays: 0 },
        }),
      });
      expect(screen.getByRole('dialog')).toHaveAttribute(
        'aria-describedby',
        'schedule-commit-change schedule-commit-cascade',
      );
    });
  });

  it('renders the Reschedule title and date range for drag actions', () => {
    renderPopover();
    expect(screen.getByText('Reschedule task?')).toBeInTheDocument();
    expect(screen.getByText('May 17 → Jun 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reschedule' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('names the date being saved and the hold when another project keeps the task in place', () => {
    renderPopover({
      action: makeRescheduleAction({
        oldStartIso: '2026-06-05',
        newStartIso: '2026-06-05',
        heldSaveIso: '2026-05-20',
      }),
    });
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      /^Saves: start no earlier than May 20 A task in another project holds this one at Jun 5 ?\. After you save, the schedule is recalculated and may keep it there\.$/,
    );
    expect(screen.queryByText(/→/)).toBeNull();
    // Only the dates are monospaced, not the sentences around them.
    expect(screen.getByText('May 20')).toHaveClass('tppm-mono');
    expect(screen.getByText('May 20').parentElement).not.toHaveClass('tppm-mono');
  });

  it('keeps the move line and names the saved date when another project holds part of the move', () => {
    renderPopover({
      action: makeRescheduleAction({
        oldStartIso: '2026-05-17',
        newStartIso: '2026-06-05',
        heldSaveIso: '2026-05-20',
      }),
    });
    expect(screen.getByText('May 17 → Jun 5')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      /May 17 → Jun 5 Saves: start no earlier than May 20 A task in another project holds this one at Jun 5 ?\./,
    );
  });

  it('renders the Resize title and duration range for resize actions', () => {
    renderPopover({ action: makeResizeAction() });
    expect(screen.getByText('Resize task?')).toBeInTheDocument();
    expect(screen.getByText('14d → 21d')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resize' })).toBeInTheDocument();
  });

  it('shows the active-sprint notice when activeSprintName is non-null', () => {
    renderPopover({ activeSprintName: 'Q2 2026' });
    const notice = screen.getByTestId('commit-popover-active-sprint-notice');
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveTextContent('Committed in Sprint');
    expect(notice).toHaveTextContent('Q2 2026');
  });

  it('hides the active-sprint notice when activeSprintName is null', () => {
    renderPopover({ activeSprintName: null });
    expect(screen.queryByTestId('commit-popover-active-sprint-notice')).toBeNull();
  });

  it('initial focus lands on the Confirm button', () => {
    renderPopover({ action: makeRescheduleAction() });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reschedule' }));
  });

  it('Enter (with focus inside the popover) fires onConfirm', () => {
    const { onConfirm } = renderPopover();
    const confirm = screen.getByRole('button', { name: 'Reschedule' });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('Esc fires onCancel regardless of focus location', () => {
    const { onCancel } = renderPopover();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('clicking the Cancel button fires onCancel', () => {
    const { onCancel } = renderPopover();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('clicking the Confirm button fires onConfirm', () => {
    const { onConfirm } = renderPopover();
    fireEvent.click(screen.getByRole('button', { name: 'Reschedule' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('mousedown outside the popover fires onDismissByOutsideClick', () => {
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const { onDismissByOutsideClick } = renderPopover();
    fireEvent.mouseDown(outside);
    expect(onDismissByOutsideClick).toHaveBeenCalledTimes(1);
    document.body.removeChild(outside);
  });

  it('disables both buttons and shows "Saving…" while isPending is true', () => {
    renderPopover({ isPending: true });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const saving = screen.getByRole('button', { name: 'Saving…' });
    expect(cancel).toBeDisabled();
    expect(saving).toBeDisabled();
  });

  it('does not call onConfirm on Enter while isPending', () => {
    const { onConfirm } = renderPopover({ isPending: true });
    const saving = screen.getByRole('button', { name: 'Saving…' });
    saving.focus();
    fireEvent.keyDown(saving, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders an inline error and switches Confirm to "Retry" on a RETRYABLE failure', () => {
    renderPopover({
      error: { message: "Couldn't save the change.", detail: null, retryable: true },
    });
    expect(screen.getByTestId('commit-popover-error')).toHaveTextContent(
      "Couldn't save the change.",
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('keeps the verb — not "Retry" — on a refusal a replay cannot fix (#3332)', () => {
    // A 403 or a validation refusal is a decision the server has already made, so
    // an identical replay earns it again. The verb is also the only thing telling
    // the user WHAT they are about to commit, so overwriting it costs twice.
    renderPopover({
      error: {
        message: 'Task starts before the project start date.',
        detail: null,
        retryable: false,
      },
    });
    expect(screen.getByTestId('commit-popover-error')).toHaveTextContent(
      'Task starts before the project start date.',
    );
    expect(screen.getByRole('button', { name: 'Reschedule' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it("renders the refusal's second line beneath its message", () => {
    renderPopover({
      error: { message: 'Too many rows.', detail: 'Pick a smaller branch.', retryable: false },
    });
    const alert = screen.getByTestId('commit-popover-error');
    expect(alert).toHaveTextContent('Too many rows.');
    expect(alert).toHaveTextContent('Pick a smaller branch.');
  });

  it('uses role="dialog" with the title and change rows wired via aria attributes', () => {
    renderPopover();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-labelledby', 'schedule-commit-title');
    expect(dialog).toHaveAttribute('aria-describedby', 'schedule-commit-change');
  });

  it('Confirm button uses the navy-on-sage Button recipe, not white-on-sage (#1025, WCAG 1.4.3)', () => {
    // The dark schedule canvas (rule 40) flips brand-primary to sage-400; the
    // old `bg-brand-primary text-white` rendered white-on-sage-400 ≈ 1.8:1.
    // The shared Button (variant="primary") puts navy ink on the sage fill in
    // both modes (navy-on-sage ≈ 6.8:1).
    renderPopover();
    const confirm = screen.getByRole('button', { name: 'Reschedule' });
    expect(confirm.className).toContain('text-navy-900');
    expect(confirm.className).toContain('dark:bg-sage-400');
    expect(confirm.className).not.toContain('text-white');
  });

  it('Tab from Confirm focuses Cancel (focus trap)', () => {
    renderPopover();
    const confirm = screen.getByRole('button', { name: 'Reschedule' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    confirm.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(cancel);
  });

  it('mounts the refusal live region before it has anything to say (rule 335)', () => {
    renderPopover();
    const region = screen.getByTestId('commit-popover-error');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();
  });
});

describe('ScheduleCommitPopover — read-only demo refusal (ADR-1197 D3)', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  });

  it('renders the terminal notice with its exact copy for a reschedule, keeping the change line', () => {
    renderPopover({ demoRefusal: true });
    expect(screen.getByText('Calculated, not saved')).toBeInTheDocument();
    // The mono change line still says WHAT moved.
    expect(screen.getByText('May 17 → Jun 5')).toBeInTheDocument();
    // useDragCpm runs a real CPM forward pass over the dragged task's
    // downstream subgraph (#4237).
    expect(
      screen.getByText(
        'This is a read-only demo. Your change ran through the scheduling engine in your browser — nothing was written to the server.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('The bar stays where you put it until you reload the page.'),
    ).toBeInTheDocument();
  });

  it('claims the scheduling engine ran for a resize too (#4237) — useDragCpm now previews a resize through the same CPM worker', () => {
    renderPopover({ demoRefusal: true, action: makeResizeAction() });
    expect(screen.getByText('Calculated, not saved')).toBeInTheDocument();
    expect(screen.getByText('14d → 21d')).toBeInTheDocument();
    // Same exact copy as the reschedule case — the resize preview now runs
    // the same worker, so there is no longer a true/false distinction to draw.
    expect(
      screen.getByText(
        'This is a read-only demo. Your change ran through the scheduling engine in your browser — nothing was written to the server.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/previewed locally/)).toBeNull();
  });

  it('offers exactly one button, named "Got it"', () => {
    renderPopover({ demoRefusal: true });
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName('Got it');
    expect(screen.queryByRole('button', { name: /retry|reschedule|resize|cancel/i })).toBeNull();
  });

  it('never paints the critical token — a red refusal is what D3 forbids', () => {
    const { container } = renderPopover({ demoRefusal: true });
    expect(container.ownerDocument.body.innerHTML).not.toMatch(/semantic-critical/);
  });

  it('dismisses through the host cancel handler without reverting', () => {
    const { onCancel, onConfirm } = renderPopover({ demoRefusal: true });
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('routes Enter to dismissal rather than a second confirm', () => {
    const { onCancel, onConfirm } = renderPopover({ demoRefusal: true });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Got it' }), { key: 'Enter' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('seats focus on the acknowledgment and describes the dialog with the notice', () => {
    renderPopover({ demoRefusal: true });
    expect(screen.getByRole('button', { name: 'Got it' })).toHaveFocus();
    expect(screen.getByRole('dialog')).toHaveAttribute(
      'aria-describedby',
      'schedule-commit-demo-notice',
    );
  });
});

describe('ScheduleCommitPopover — vertical flip space comparison (#4229)', () => {
  // jsdom's getBoundingClientRect returns all-zeros, so the layout effect's
  // flip/clamp math is driven by mocking the dialog's own measured rect.
  function mockPopoverRect(rect: Partial<DOMRect>) {
    const full: DOMRect = {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...rect,
    } as DOMRect;
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(full);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stays above the anchor when the default (above) side fits', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    mockPopoverRect({ width: 288, height: 80 });

    renderPopover({ anchor: { x: 500, y: 300 } });

    // top = anchor.y(300) - height(80) - POINTER_TRIANGLE_HEIGHT(6) = 214.
    expect(screen.getByRole('dialog')).toHaveStyle({ top: '214px' });
  });

  it('flips below when the above side does not fit and below has more room', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    // Anchor near the TOP of the viewport: almost no room above, hundreds of px below.
    mockPopoverRect({ width: 288, height: 200 });

    renderPopover({ anchor: { x: 500, y: 20 } });

    // top = anchor.y(20) + ANCHOR_BAR_HEIGHT(18) + POINTER_TRIANGLE_HEIGHT(6) = 44.
    expect(screen.getByRole('dialog')).toHaveStyle({ top: '44px' });
  });

  it('stays above (rather than flipping into even less room below) when neither side fully fits', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    // Anchor near the BOTTOM of the viewport with a tall popover: above doesn't
    // fully fit, but below (168px) has even less room than above (686px) — the
    // naive "flip whenever it doesn't fit" version would pick the worse side.
    mockPopoverRect({ width: 288, height: 700 });

    renderPopover({ anchor: { x: 500, y: 700 } });

    // top_above = 700 - 700 - 6 = -6, clamped up to VIEWPORT_PAD(8) rather than
    // flipped below into the smaller 168px gap.
    expect(screen.getByRole('dialog')).toHaveStyle({ top: '8px' });
  });
});
