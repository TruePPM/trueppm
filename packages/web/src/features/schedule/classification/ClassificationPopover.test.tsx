import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import type { DeliveryMode, GovernanceClass, Task } from '@/types';
import { ClassificationPopover } from './ClassificationPopover';
import { auditDialogsAfterEach } from '@/test/a11y';
import { classificationState } from '@/test/taskClassificationState';
import type { ClassificationQuery, TaskClassificationState } from '@/hooks/useTaskClassification';

/** What the server answers, per query. Each test may replace it. */
let answer: (query: ClassificationQuery) => {
  data?: TaskClassificationState;
  isPlaceholderData?: boolean;
  isError?: boolean;
};
vi.mock('@/hooks/useTaskClassification', () => ({
  useTaskClassificationState: (
    _projectId: string,
    _taskId: string,
    { query }: { query: ClassificationQuery },
  ) => ({ isPlaceholderData: false, isError: false, refetch: vi.fn(), ...answer(query) }),
}));

const COUNTED = classificationState({
  delivery_mode: 'scrum',
  governance_class: 'flow',
  mode_counts: { waterfall: 2, scrum: 4, kanban: 0 },
  milestones_not_counted: 1,
  options: {
    delivery_mode: { waterfall: 4, scrum: 2, kanban: 6 },
    governance_class: { flow: 0, gated: 6, hybrid: 6 },
  },
});

function serverAnswer(query: ClassificationQuery) {
  if (!query.delivery_mode && !query.governance_class) return { data: COUNTED };
  return {
    data: {
      ...COUNTED,
      preview: {
        rows_changed: query.cascade ? 2 : 1,
        milestones_skipped: 1,
        overrides_kept: 1,
        rolls_up_as: { before: 'mixed', after: 'burndown' },
        velocity_sampled_tasks: { before: 4, after: 6 },
      } as const,
    },
  };
}

auditDialogsAfterEach();

function task(
  id: string,
  parentId: string | null,
  opts: {
    isMilestone?: boolean;
    deliveryMode?: DeliveryMode;
    governanceClass?: GovernanceClass;
    parentGovernanceInherited?: boolean;
  } = {},
): Task {
  return {
    id,
    wbs: id,
    name: `Task ${id}`,
    parentId,
    isSummary: false,
    isMilestone: opts.isMilestone ?? false,
    deliveryMode: opts.deliveryMode,
    governanceClass: opts.governanceClass,
    parentGovernanceInherited: opts.parentGovernanceInherited,
    duration: 1,
    progress: 0,
    assignees: [],
    status: 'NOT_STARTED',
  } as unknown as Task;
}

const TREE = [
  task('p', null),
  task('c1', 'p'),
  task('c2', 'p'),
  task('m', 'p', { isMilestone: true, deliveryMode: 'milestone' }),
];

function setup(overrides: Partial<ComponentProps<typeof ClassificationPopover>> = {}) {
  const onApply = vi.fn();
  const onClose = vi.fn();
  render(
    <ClassificationPopover
      projectId="p1"
      anchor={{ x: 10, y: 10 }}
      target={TREE[0]}
      tasks={TREE}
      isPending={false}
      // Default to the caller who CAN undo, so the #3357 note is absent from every
      // pre-existing assertion unless a test opts into it.
      canUndoBatchOperations
      error={null}
      onApply={onApply}
      onClose={onClose}
      {...overrides}
    />,
  );
  return { onApply, onClose };
}

describe('ClassificationPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answer = serverAnswer;
  });

  it('names the subtree it will act on', () => {
    setup();
    const dialog = screen.getByTestId('classification-popover');
    expect(within(dialog).getByText(/Task p/)).toBeInTheDocument();
    expect(within(dialog).getByText(/3 descendants/)).toBeInTheDocument();
  });

  it('refuses to apply until an axis is named', async () => {
    const { onApply } = setup();
    // The API 400s a request naming neither axis; the button is the client's
    // half of that contract rather than a redundant guard.
    expect(screen.getByTestId('classification-apply')).toBeDisabled();
    await userEvent.click(screen.getByTestId('classification-apply'));
    expect(onApply).not.toHaveBeenCalled();
  });

  it('writes both axes from a preset', async () => {
    const { onApply } = setup();
    await userEvent.click(screen.getByTestId('classification-preset-scrum'));
    await userEvent.click(screen.getByTestId('classification-apply'));
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({
        subtree: 'p',
        governance_class: 'flow',
        delivery_mode: 'scrum',
      }),
    );
  });

  it('lets a blended team set one axis without the other', async () => {
    // "flow + kanban without learning Scrum vocabulary" is the reason the two
    // axis rows stay visible under the presets.
    const { onApply } = setup();
    await userEvent.click(screen.getByRole('radio', { name: /Kanban/ }));
    await userEvent.click(screen.getByTestId('classification-apply'));
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ governance_class: null, delivery_mode: 'kanban' }),
    );
  });

  it('offers no Set to Hybrid write, even though the server still counts it (ADR-1794)', () => {
    setup();
    expect(screen.queryByRole('radio', { name: /Hybrid/ })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /to Gated/ })).toBeInTheDocument();
  });

  it.each([
    [1, '(1 stays Hybrid)'],
    [2, '(2 stay Hybrid)'],
  ])('agrees the verb when %i row keeps Hybrid', (hybrid, words) => {
    answer = () => ({
      data: { ...COUNTED, governance_counts: { flow: 6 - hybrid, gated: 0, hybrid } },
    });
    setup();
    expect(screen.getByRole('radio', { name: new RegExp('current label') })).toHaveAccessibleName(
      `Keep each row's current label ${words}`,
    );
    expect(screen.getByTestId('classification-now')).toHaveTextContent(
      `Governance of this row and those under it: ${6 - hybrid} Flow · ${hybrid} Hybrid`,
    );
  });

  it('does not repeat the label of a Hybrid row that has nothing under it', () => {
    // The server counts the row itself, so `hybrid` is 1 even with nothing under it.
    answer = () => ({
      data: classificationState({
        governance_class: 'hybrid',
        governance_counts: { flow: 0, gated: 0, hybrid: 1 },
        mode_counts: { waterfall: 0, scrum: 0, kanban: 0 },
        milestones_not_counted: 0,
      }),
    });
    setup({ target: TREE[1] });
    const now = screen.getByTestId('classification-now');
    expect(now).toHaveTextContent('Governance: Hybrid');
    expect(now).not.toHaveTextContent('those under it');
  });

  it('disables the milestone delivery mode — a cascade cannot create gates', () => {
    setup();
    expect(screen.getByRole('radio', { name: 'Milestone' })).toBeDisabled();
  });

  it('opens on what is true now, before any input', () => {
    setup();
    const now = screen.getByTestId('classification-now');
    expect(now).toHaveTextContent('This row: Scrum · Governance: Flow');
    expect(now).toHaveTextContent('Its 6 tasks: 4 Scrum · 2 Waterfall (1 milestone not counted)');
    expect(now).toHaveTextContent('From the server · as of');
    expect(screen.getByRole('radio', { name: "Keep each task's current mode" })).toBeChecked();
  });

  it('says how many tasks each choice changes', () => {
    setup();
    expect(screen.getByRole('radio', { name: 'Set all to Waterfall changes 4' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Set all to Kanban changes 6' })).toBeEnabled();
  });

  it('keeps each axis to its own words', () => {
    setup();
    const mode = screen.getByRole('group', { name: 'Delivery mode' });
    const governance = screen.getByRole('group', { name: 'Governance label' });
    expect(mode.textContent).not.toMatch(/gated|flow|hybrid/i);
    expect(governance.textContent).not.toMatch(/waterfall|scrum|kanban/i);
  });

  it("states the server's dry run and re-reads it when the scope narrows", async () => {
    setup();
    await userEvent.click(screen.getByRole('radio', { name: /Set all to Scrum/ }));
    const preview = screen.getByTestId('classification-preview');
    expect(preview).toHaveTextContent('If applied: 2 tasks change');
    expect(preview).toHaveTextContent('1 milestone unchanged — a gate is not a delivery mode');
    expect(preview).toHaveTextContent('Task p would roll up as: Burndown of points.');
    expect(preview).toHaveTextContent('would sample 2 more tasks from team velocity');
    expect(preview).not.toHaveTextContent('governance override');

    await userEvent.click(screen.getByTestId('classification-cascade'));
    expect(preview).toHaveTextContent('If applied: 1 task changes');
    expect(screen.getByTestId('classification-apply')).toHaveTextContent('Apply to task');
  });

  it('claims no effect on progress or the forecast for governance alone', async () => {
    setup();
    await userEvent.click(screen.getByRole('radio', { name: /Set all to Gated/ }));
    const preview = screen.getByTestId('classification-preview');
    expect(preview).toHaveTextContent('1 governance override kept');
    expect(preview).toHaveTextContent('progress and the forecast stay the same');
    expect(preview).not.toHaveTextContent('roll up as');
  });

  it('will not apply a choice that changes nothing, by button or by Enter', async () => {
    answer = (query) => {
      const { data } = serverAnswer(query);
      return { data: { ...data, preview: data.preview && { ...data.preview, rows_changed: 0 } } };
    };
    const { onApply } = setup();
    await userEvent.click(screen.getByRole('radio', { name: /Set all to Scrum/ }));
    expect(screen.getByTestId('classification-apply')).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    expect(onApply).not.toHaveBeenCalled();
  });

  it('does not apply on the answer to an earlier question', async () => {
    answer = (query) => ({ ...serverAnswer(query), isPlaceholderData: true });
    setup();
    await userEvent.click(screen.getByRole('radio', { name: /Set all to Scrum/ }));
    expect(screen.getByTestId('classification-preview')).toHaveTextContent('Working out');
    expect(screen.getByTestId('classification-apply')).toBeDisabled();
  });

  it('leaves the decision to the server when the preview cannot be read', async () => {
    answer = () => ({ isError: true });
    const { onApply } = setup();
    expect(screen.getByTestId('classification-now')).toHaveTextContent('Couldn’t load the counts');
    await userEvent.click(screen.getByRole('radio', { name: /Set all to Scrum/ }));
    await userEvent.click(screen.getByTestId('classification-apply'));
    expect(onApply).toHaveBeenCalledOnce();
  });

  it('shows a value this client does not know as Unknown', () => {
    answer = () => ({
      data: classificationState({ delivery_mode: 'swarm' as unknown as DeliveryMode }),
    });
    setup();
    expect(screen.getByTestId('classification-now')).toHaveTextContent('This row: Unknown');
    expect(screen.getByTitle('swarm')).toBeInTheDocument();
  });

  it('sends preserve_governance_overrides=true by default', async () => {
    const { onApply } = setup();
    await userEvent.click(screen.getByTestId('classification-preset-gated'));
    await userEvent.click(screen.getByTestId('classification-apply'));
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ preserve_governance_overrides: true, skip_milestones: true }),
    );
  });

  it('submits on Enter from inside, so the keyboard path needs no Tab to Apply', async () => {
    const { onApply } = setup();
    await userEvent.click(screen.getByRole('radio', { name: /Scrum/ }));
    await userEvent.keyboard('{Enter}');
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it('ignores an Enter that originated outside the popover', async () => {
    // The window-level listener is global; without the containment guard an
    // Enter in an unrelated surface (an inline rename still committing, say)
    // would fire the cascade.
    const { onApply } = setup();
    await userEvent.click(screen.getByTestId('classification-preset-scrum'));
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onApply).not.toHaveBeenCalled();
    outside.remove();
  });

  it('closes on Escape', async () => {
    const { onClose } = setup();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the failure inline and offers a retry rather than closing', () => {
    setup({
      error: { message: "Couldn't apply the classification.", detail: null, retryable: true },
    });
    expect(screen.getByTestId('classification-error')).toHaveTextContent("Couldn't apply");
    expect(screen.getByTestId('classification-apply')).toHaveTextContent('Retry');
  });

  it('keeps the refusal out of the preview status region', () => {
    // `role="status"` is implicitly atomic, so an error nested inside it makes AT
    // re-read the whole preview before the sentence that matters (#3302).
    setup({ error: { message: 'Nope.', detail: null, retryable: false } });
    const slot = screen.getByTestId('classification-error');
    expect(slot).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('classification-preview')).not.toContainElement(slot);
  });

  it('drops a refusal as soon as the spec it described changes', async () => {
    // The cap refusal's own copy tells the planner to turn off the cascade, so
    // leaving the message up would instruct them to do what they just did.
    setup({
      error: {
        message: 'Subtree resolves 2500 tasks, above the 2000-task cap.',
        detail: 'Classify a smaller branch, or turn off \u201cCascade to descendants\u201d.',
        retryable: false,
      },
    });
    expect(screen.getByTestId('classification-error')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('classification-cascade'));
    expect(screen.queryByTestId('classification-error')).not.toBeInTheDocument();
  });

  it('keeps the Apply label on a refusal a retry cannot clear (#3302)', () => {
    // The 403 is the case that made this matter: the popover used to relabel to
    // "Retry", which is the one action guaranteed to be refused identically.
    setup({
      error: {
        message: 'Your role cannot author 3 of the 12 tasks in this subtree.',
        detail: null,
        retryable: false,
      },
    });
    expect(screen.getByTestId('classification-error')).toHaveTextContent(
      'Your role cannot author 3 of the 12 tasks in this subtree.',
    );
    expect(screen.getByTestId('classification-apply')).toHaveTextContent('Apply to subtree');
    expect(screen.getByTestId('classification-apply')).not.toHaveTextContent('Retry');
  });

  it('renders the structured second line under the message', () => {
    setup({
      error: {
        message: 'Subtree resolves 2500 tasks, above the 2000-task cap.',
        detail: '2500 tasks matched — the cap is 2000.',
        retryable: false,
      },
    });
    const slot = screen.getByTestId('classification-error');
    expect(slot).toHaveTextContent('Subtree resolves 2500 tasks');
    expect(slot).toHaveTextContent('the cap is 2000');
  });

  it('blocks a second submit while the first is in flight', async () => {
    const { onApply } = setup({ isPending: true });
    await userEvent.click(screen.getByTestId('classification-preset-scrum'));
    expect(screen.getByTestId('classification-apply')).toBeDisabled();
    expect(onApply).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // The reversal floor, disclosed before the act (#3357, web rule 373(d))
  //
  // #3304 stopped OFFERING an Undo to a caller who cannot use one, which left
  // them told nothing at all. These pin the other half: the disclosure is on the
  // standing surface that commits the act, keyed on the server's own verdict.
  // -------------------------------------------------------------------------

  it('says the cascade is not reversible by this caller, before they apply it', () => {
    setup({ canUndoBatchOperations: false });
    const note = screen.getByTestId('classification-undo-floor');
    expect(note).toHaveTextContent('You won’t be able to reverse this');
    // The recovery route is required by rule 373(d), not decoration — a reader
    // told only that they cannot undo has no idea anyone can. Phrased as "rights"
    // rather than naming ROLE_ADMIN's label: Owner clears the same floor and shows
    // as "Project Admin", an Enterprise 301-399 custom role clears it under an
    // arbitrary label, and #3355 may move the floor out from under any of them.
    expect(note).toHaveTextContent('someone with Project Manager rights can');
    // …and so is the second sentence: the cascade deletes nothing and this surface
    // stays reachable, so the first alone overstates the harm into a dead end it is
    // not. Scope-independent wording, because "each row's previous mix" is false-
    // sounding the moment the user unchecks Cascade and the header says "X only".
    expect(note).toHaveTextContent('won’t restore what each row had before');
  });

  it('says nothing to a caller who can undo', () => {
    setup({ canUndoBatchOperations: true });
    expect(screen.queryByTestId('classification-undo-floor')).not.toBeInTheDocument();
  });

  it('says nothing while the project detail is still unresolved', () => {
    // `undefined` is "not answered yet", not "no". Defaulting it to the note
    // would tell a Project Manager they lack a right they hold, on every open
    // before the project query lands — see `shouldDiscloseUndoFloor`.
    setup({ canUndoBatchOperations: undefined });
    expect(screen.queryByTestId('classification-undo-floor')).not.toBeInTheDocument();
  });

  it('keeps the note out of the live preview region', () => {
    // Same trap the error slot documents: `role="status"` is implicitly atomic,
    // so a standing sentence nested inside it would be re-announced on every
    // keystroke that changes the preview.
    setup({ canUndoBatchOperations: false });
    const note = screen.getByTestId('classification-undo-floor');
    expect(screen.getByTestId('classification-preview')).not.toContainElement(note);
    expect(note).not.toHaveAttribute('role');
    expect(note).not.toHaveAttribute('aria-live');
  });

  it('binds the note to the DIALOG, not only to Apply', () => {
    // The binding that actually delivers it (rule 380). Enter submits from anywhere
    // in this popover and `useFocusTrap` seats focus on the first preset chip, so
    // the fastest keyboard path never focuses Apply — a build bound only at the
    // button passes an Apply-only assertion while announcing nothing on that path.
    setup({ canUndoBatchOperations: false });
    const note = screen.getByTestId('classification-undo-floor');
    expect(note.id).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Classification' })).toHaveAttribute(
      'aria-describedby',
      note.id,
    );
    // …and the redundant half.
    expect(screen.getByTestId('classification-apply')).toHaveAttribute('aria-describedby', note.id);
  });

  it('leaves both undescribed when the note is absent', () => {
    // A dangling `aria-describedby` pointing at a removed node is announced as
    // nothing at all on some readers and as a stale string on others.
    setup({ canUndoBatchOperations: true });
    expect(screen.getByRole('dialog', { name: 'Classification' })).not.toHaveAttribute(
      'aria-describedby',
    );
    expect(screen.getByTestId('classification-apply')).not.toHaveAttribute('aria-describedby');
  });

  it('does not change the Apply affordance itself', async () => {
    // Rule 373(c)/302: the act is still on offer — only its reversal is not. A
    // caller who cannot undo may still cascade, so nothing here is disabled or
    // relabelled, and the note must not have leaked into the button. The preset
    // click is what makes the assertion non-vacuous: Apply is disabled until an
    // axis is named regardless of role, so asserting on the initial render would
    // pass on a build that disabled it for this caller too.
    const { onApply } = setup({ canUndoBatchOperations: false });
    await userEvent.click(screen.getByTestId('classification-preset-scrum'));
    const apply = screen.getByTestId('classification-apply');
    expect(apply).toHaveTextContent('Apply to subtree');
    expect(apply).not.toBeDisabled();
    expect(apply).not.toHaveTextContent('Project Manager');
    await userEvent.click(apply);
    expect(onApply).toHaveBeenCalledTimes(1);
  });
});
