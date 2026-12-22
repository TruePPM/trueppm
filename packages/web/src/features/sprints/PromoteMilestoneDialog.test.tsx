import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderWithProviders } from '@/test/utils';
import { PromoteMilestoneDialog } from './PromoteMilestoneDialog';
import type { ApiSprint } from '@/types';
import type { MilestoneCandidate, ReforecastPreview } from '@/hooks/usePromoteMilestone';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// Hoisted mock state so the vi.mock factory can close over it.
const h = vi.hoisted(() => ({
  promoteMutate: vi.fn(),
  unbindMutate: vi.fn(),
  promote: { mutate: vi.fn(), isPending: false, isError: false, error: null as unknown },
  unbind: { mutate: vi.fn(), isPending: false, isError: false, error: null as unknown },
  candidates: [] as MilestoneCandidate[],
  candidatesLoading: false,
  preview: null as ReforecastPreview | null,
}));

vi.mock('@/hooks/usePromoteMilestone', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/usePromoteMilestone')>();
  return {
    ...actual, // keep real isSprintAlreadyBound / SPRINT_ALREADY_BOUND
    usePromoteSprintToMilestone: () => ({ ...h.promote, mutate: h.promoteMutate }),
    useUnbindSprintMilestone: () => ({ ...h.unbind, mutate: h.unbindMutate }),
    useMilestoneCandidates: () => ({ candidates: h.candidates, isLoading: h.candidatesLoading }),
    useReforecastPreview: () => ({ preview: h.preview, isLoading: false }),
  };
});

function makeSprint(overrides: Partial<ApiSprint> = {}): ApiSprint {
  return {
    id: 'sp-1',
    server_version: 1,
    short_id: 'A1B2',
    short_id_display: 'SP-12',
    qualified_id: 'PLAT-SP-12',
    name: 'Sprint 12',
    goal: 'Close out telemetry FAT prep',
    notes: '',
    start_date: '2026-06-16',
    finish_date: '2026-06-27',
    state: 'ACTIVE',
    target_milestone: null,
    target_milestone_detail: null,
    capacity_points: 34,
    wip_limit: null,
    committed_points: 34,
    committed_task_count: 8,
    completed_points: 10,
    completed_task_count: 3,
    completion_ratio_points: 0.29,
    completion_ratio_tasks: 0.38,
    activated_at: '2026-06-16T09:00:00Z',
    closed_at: null,
    created_at: '2026-06-10T09:00:00Z',
    updated_at: '2026-06-20T09:00:00Z',
    ...overrides,
  };
}

const CANDIDATES: MilestoneCandidate[] = [
  { id: 'm-fat', name: 'FAT review', wbs: '1.3.1', finish: '2026-07-18', isBound: false },
  { id: 'm-p3', name: 'Phase-3 handoff', wbs: '1.4.0', finish: '2026-08-02', isBound: true },
];

const PREVIEW: ReforecastPreview = {
  basis: 'velocity_band',
  cpmFinish: '2026-07-18',
  p50: '2026-07-14',
  p80: '2026-07-16',
  p95: '2026-07-19',
  teamPaceLow: 21,
  teamPaceHigh: 27,
  unmodeledDependency: false,
};

beforeEach(() => {
  h.promoteMutate.mockReset();
  h.unbindMutate.mockReset();
  h.promote.isPending = false;
  h.promote.isError = false;
  h.promote.error = null;
  h.unbind.isPending = false;
  h.unbind.isError = false;
  h.candidates = [...CANDIDATES];
  h.candidatesLoading = false;
  h.preview = PREVIEW;
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

afterEach(() => {
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

describe('PromoteMilestoneDialog', () => {
  it('opens in create mode with the name + target date prefilled and editable', () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    const dialog = screen.getByRole('dialog', { name: /Promote sprint to milestone/i });
    expect(dialog).toBeInTheDocument();
    // create mode prefills editable inputs with the goal-derived name + sprint finish
    expect(within(dialog).getByDisplayValue('Close out telemetry FAT prep')).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue('2026-06-27')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create & bind/i })).toBeInTheDocument();
  });

  it('create-mode passes the edited name and target date to the mutation', async () => {
    h.promoteMutate.mockImplementation(
      (_p: unknown, opts?: { onSuccess?: (s: ApiSprint) => void }) =>
        opts?.onSuccess?.(makeSprint({ target_milestone: 'm-new' })),
    );
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    const nameInput = screen.getByDisplayValue('Close out telemetry FAT prep');
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Customer Beta Gate');
    // date inputs don't take userEvent.type reliably — set the value directly.
    fireEvent.change(screen.getByDisplayValue('2026-06-27'), {
      target: { value: '2026-07-30' },
    });
    await userEvent.click(screen.getByRole('button', { name: /Create & bind/i }));
    expect(h.promoteMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        sprintId: 'sp-1',
        milestoneId: null,
        name: 'Customer Beta Gate',
        targetDate: '2026-07-30',
      }),
      expect.anything(),
    );
  });

  it('create-mode submit promotes with no milestone id (create+bind)', async () => {
    const onClose = vi.fn();
    h.promoteMutate.mockImplementation(
      (_p: unknown, opts?: { onSuccess?: (s: ApiSprint) => void }) =>
        opts?.onSuccess?.(makeSprint({ target_milestone: 'm-new' })),
    );
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={onClose} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Create & bind/i }));
    expect(h.promoteMutate).toHaveBeenCalledWith(
      expect.objectContaining({ sprintId: 'sp-1', milestoneId: null }),
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('bind mode lists candidates and submits the selected milestone id', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    // The primary stays disabled until a milestone is chosen.
    expect(screen.getByRole('button', { name: /Bind & reforecast/i })).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: /FAT review/i }));
    const submit = screen.getByRole('button', { name: /Bind & reforecast/i });
    expect(submit).not.toBeDisabled();
    await userEvent.click(submit);
    expect(h.promoteMutate).toHaveBeenCalledWith(
      expect.objectContaining({ sprintId: 'sp-1', milestoneId: 'm-fat' }),
      expect.anything(),
    );
  });

  it('renders the live reforecast preview (variant B showpiece)', () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByText(/CPM finish · projected/i)).toBeInTheDocument();
    expect(screen.getByText(/CPM-only \(today\)/i)).toBeInTheDocument();
    // P80 pull-in is shown with a signed day delta
    expect(screen.getByText(/With this sprint/i)).toBeInTheDocument();
    expect(screen.getByText('-2d')).toBeInTheDocument();
    // velocity is framed as "team pace", never a raw management gauge
    expect(screen.getByText(/Team pace/i)).toBeInTheDocument();
    // #1094: a velocity_band preview is labeled honestly — no P50/P95 percentile
    // vocabulary, and a visible "not simulated" qualifier.
    expect(screen.getByText(/Estimate — velocity-based, not simulated/i)).toBeInTheDocument();
    expect(screen.queryByText('P50', { exact: false })).toBeNull();
    // "Likely" labels both the on-bar marker and the footer tick.
    expect(screen.getAllByText(/Likely/).length).toBeGreaterThan(0);
  });

  it('quick mode collapses to the compact (variant A) layout, hiding the preview', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByText(/CPM finish · projected/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Quick mode/i }));
    expect(screen.queryByText(/CPM finish · projected/i)).not.toBeInTheDocument();
  });

  it('compact prop forces variant A from the start', () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} compact />,
    );
    expect(screen.queryByText(/CPM finish · projected/i)).not.toBeInTheDocument();
  });

  it('an already-bound sprint opens the 409 conflict view', () => {
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: { id: 'm-fat', name: 'FAT review', wbs_path: '1.3.1', finish: '2026-07-18' },
    });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    expect(
      screen.getByRole('dialog', { name: /already bound to a milestone/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Keep current binding/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Unbind$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rebind to another/i })).toBeInTheDocument();
  });

  it('unbind from the conflict view calls the unbind mutation', async () => {
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: { id: 'm-fat', name: 'FAT review', wbs_path: '1.3.1', finish: '2026-07-18' },
    });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Unbind$/i }));
    expect(h.unbindMutate).toHaveBeenCalledWith(
      expect.objectContaining({ sprintId: 'sp-1' }),
      expect.anything(),
    );
  });

  it('rebind from the conflict view reveals the promote form', async () => {
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: { id: 'm-fat', name: 'FAT review', wbs_path: '1.3.1', finish: '2026-07-18' },
    });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Rebind to another/i }));
    expect(screen.getByRole('group', { name: /Milestone source/i })).toBeInTheDocument();
    // A rebind warns it will move the reforecast off the current milestone.
    expect(screen.getByText(/Rebinding moves the reforecast/i)).toBeInTheDocument();
  });

  it('a 409 sprint_already_bound race flips the form into the conflict view', async () => {
    h.promoteMutate.mockImplementation(
      (_p: unknown, opts?: { onError?: (e: unknown) => void }) =>
        opts?.onError?.({ response: { status: 409, data: { code: 'sprint_already_bound' } } }),
    );
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Create & bind/i }));
    expect(
      await screen.findByRole('dialog', { name: /already bound to a milestone/i }),
    ).toBeInTheDocument();
  });

  it('disables the bind action when offline', () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: /Create & bind/i })).toBeDisabled();
  });

  it('opens with focus seated on the first form control', () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: /Create new/i })).toHaveFocus();
  });

  it('re-seats focus on the form when the conflict view swaps to rebind (#1776)', async () => {
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: { id: 'm-fat', name: 'FAT review', wbs_path: '1.3.1', finish: '2026-07-18' },
    });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    // The clicked "Rebind to another…" button unmounts with the conflict view;
    // without a re-seat, focus would drop to <body> and Tab would escape.
    await userEvent.click(screen.getByRole('button', { name: /Rebind to another/i }));
    expect(screen.getByRole('button', { name: /Create new/i })).toHaveFocus();
  });

  it('keeps focus inside the dialog when a 409 race swaps the form to the conflict view (#1776)', async () => {
    h.promoteMutate.mockImplementation(
      (_p: unknown, opts?: { onError?: (e: unknown) => void }) =>
        opts?.onError?.({ response: { status: 409, data: { code: 'sprint_already_bound' } } }),
    );
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Create & bind/i }));
    const dialog = await screen.findByRole('dialog', { name: /already bound to a milestone/i });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('closes on Cancel and on Escape', async () => {
    const onClose = vi.fn();
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={onClose} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('derives the milestone name from the sprint name when there is no goal', () => {
    renderWithProviders(
      <PromoteMilestoneDialog
        projectId="proj-1"
        sprint={makeSprint({ goal: '' })}
        onClose={vi.fn()}
      />,
    );
    // With an empty goal the create name falls back to "<sprint name> milestone".
    expect(screen.getByDisplayValue('Sprint 12 milestone')).toBeInTheDocument();
  });

  it('bind-mode search filters the candidate list by name', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    expect(screen.getByRole('radio', { name: /FAT review/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toBeInTheDocument();
    await userEvent.type(
      screen.getByPlaceholderText(/Search milestones/i),
      'phase',
    );
    // Only the WBS/name-matching candidate survives the filter.
    expect(screen.queryByRole('radio', { name: /FAT review/i })).toBeNull();
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toBeInTheDocument();
  });

  it('bind-mode search also matches on WBS code', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    await userEvent.type(screen.getByPlaceholderText(/Search milestones/i), '1.3.1');
    expect(screen.getByRole('radio', { name: /FAT review/i })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Phase-3 handoff/i })).toBeNull();
  });

  it('bind-mode shows an empty state when the project has no other milestones', async () => {
    h.candidates = [];
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    expect(screen.getByText(/No other milestones in this project/i)).toBeInTheDocument();
  });

  it('bind-mode shows a loading state while candidates resolve', async () => {
    h.candidatesLoading = true;
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    expect(screen.getByText(/Loading milestones…/i)).toBeInTheDocument();
  });

  it('arrow keys move the radio selection through the candidate list', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    const fat = screen.getByRole('radio', { name: /FAT review/i });
    await userEvent.click(fat);
    expect(fat).toHaveAttribute('aria-checked', 'true');
    // ArrowDown advances to the next candidate.
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // ArrowDown wraps around to the first candidate.
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: /FAT review/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // ArrowUp walks backward (wrapping to the last candidate).
    await userEvent.keyboard('{ArrowUp}');
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // End jumps to the last, Home back to the first.
    await userEvent.keyboard('{End}');
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await userEvent.keyboard('{Home}');
    expect(screen.getByRole('radio', { name: /FAT review/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('bind-mode preview prompts to pick a milestone before a target is chosen', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    // No milestone selected yet → the preview column asks the user to choose one.
    expect(screen.getByText(/Select a milestone to preview/i)).toBeInTheDocument();
    expect(screen.queryByText(/CPM-only \(today\)/i)).toBeNull();
  });

  it('shows the pending "reforecasts on close" note when no preview is available yet', () => {
    h.preview = null;
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(
      screen.getByText(/velocity reforecasts the milestone finish as a range/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/CPM-only \(today\)/i)).toBeNull();
  });

  it('a slipping reforecast (P80 past the committed date) reads as at-risk with a positive delta', () => {
    h.preview = {
      basis: 'velocity_band',
      cpmFinish: '2026-07-18',
      p50: '2026-07-17',
      p80: '2026-07-21',
      p95: '2026-07-24',
      teamPaceLow: 21,
      teamPaceHigh: 27,
      unmodeledDependency: false,
    };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    // P80 lands 3 days after the CPM finish → a signed "+3d" delta.
    expect(screen.getByText('+3d')).toBeInTheDocument();
  });

  it('a reforecast that lands exactly on the committed date shows a 0d delta', () => {
    h.preview = {
      basis: 'velocity_band',
      cpmFinish: '2026-07-18',
      p50: '2026-07-16',
      p80: '2026-07-18',
      p95: '2026-07-20',
      teamPaceLow: 21,
      teamPaceHigh: 27,
      unmodeledDependency: false,
    };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByText('0d')).toBeInTheDocument();
  });

  it('a monte_carlo preview uses P50/P80/P95 labels and drops the "not simulated" caption', () => {
    h.preview = { ...PREVIEW, basis: 'monte_carlo' };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    // Real simulation → the percentile vocabulary is allowed.
    expect(screen.getAllByText(/P80/).length).toBeGreaterThan(0);
    expect(screen.getByText(/P50/)).toBeInTheDocument();
    expect(screen.getByText(/P95/)).toBeInTheDocument();
    // …and the velocity-estimate disclaimer is suppressed.
    expect(screen.queryByText(/Estimate — velocity-based, not simulated/i)).toBeNull();
  });

  it('falls back to a "not enough closed sprints" note when there is no team-pace band', () => {
    h.preview = { ...PREVIEW, teamPaceLow: null, teamPaceHigh: null };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByText(/Not enough closed sprints yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/Team pace of/i)).toBeNull();
  });

  it('warns when the reforecast excludes an unmodeled upstream dependency', () => {
    h.preview = { ...PREVIEW, unmodeledDependency: true };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByText(/Excludes an upstream item not in this sprint/i)).toBeInTheDocument();
  });

  it('shows a retryable error when the promote mutation fails (non-409)', () => {
    h.promote.isError = true;
    h.promote.error = { response: { status: 500 } };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn’t update the milestone binding/i);
  });

  it('does NOT show the generic error when the failure is a 409 already-bound race', () => {
    h.promote.isError = true;
    h.promote.error = { response: { status: 409, data: { code: 'sprint_already_bound' } } };
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    // The 409 is handled by the conflict view, not the raw retry banner.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a retryable error when the unbind mutation fails', () => {
    h.unbind.isError = true;
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: {
        id: 'm-fat',
        name: 'FAT review',
        wbs_path: '1.3.1',
        finish: '2026-07-18',
      },
    });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn’t update the milestone binding/i);
  });

  it('rebinding unbinds the old milestone first, then promotes to the new target', async () => {
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: {
        id: 'm-fat',
        name: 'FAT review',
        wbs_path: '1.3.1',
        finish: '2026-07-18',
      },
    });
    // Unbind resolves, which should chain into the promote mutation.
    h.unbindMutate.mockImplementation(
      (_p: unknown, opts?: { onSuccess?: (s: ApiSprint) => void }) =>
        opts?.onSuccess?.(makeSprint({ target_milestone: null })),
    );
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Rebind to another/i }));
    await userEvent.click(screen.getByRole('button', { name: /Create & bind/i }));
    // Binding never silently re-points: unbind precedes promote.
    expect(h.unbindMutate).toHaveBeenCalledWith(
      expect.objectContaining({ sprintId: 'sp-1' }),
      expect.anything(),
    );
    expect(h.promoteMutate).toHaveBeenCalledWith(
      expect.objectContaining({ sprintId: 'sp-1', milestoneId: null }),
      expect.anything(),
    );
  });

  it('shows a busy state and disables actions while a mutation is pending', () => {
    h.promote.isPending = true;
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    const submit = screen.getByRole('button', { name: /Binding…/i });
    expect(submit).toBeDisabled();
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeDisabled();
  });

  it('conflict view falls back to "a milestone" when no milestone detail is present', () => {
    const sprint = makeSprint({ target_milestone: 'm-fat', target_milestone_detail: null });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    expect(
      screen.getByRole('dialog', { name: /already bound to a milestone/i }),
    ).toBeInTheDocument();
    // No detail → the "Current milestone" card is omitted.
    expect(screen.queryByText(/Current milestone/i)).toBeNull();
  });

  it('a non-409 promote failure keeps the user on the promote form', async () => {
    // Only the already-bound 409 routes to the conflict view; every other
    // failure must leave the form (and the user's input) in place to retry.
    h.promoteMutate.mockImplementation(
      (_p: unknown, opts?: { onError?: (e: unknown) => void }) =>
        opts?.onError?.({ response: { status: 500, data: {} } }),
    );
    const onClose = vi.fn();
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={onClose} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Create & bind/i }));
    expect(screen.getByRole('dialog', { name: /Promote sprint to milestone/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rebind to another/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Create & bind/i })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a successful unbind reports the updated sprint and closes the dialog', async () => {
    const unbound = makeSprint({ target_milestone: null, target_milestone_detail: null });
    h.unbindMutate.mockImplementation(
      (_p: unknown, opts?: { onSuccess?: (s: ApiSprint) => void }) => opts?.onSuccess?.(unbound),
    );
    const onBound = vi.fn<(s: ApiSprint) => void>();
    const onClose = vi.fn();
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: {
        id: 'm-fat',
        name: 'FAT review',
        wbs_path: '1.3.1',
        finish: '2026-07-18',
      },
    });
    renderWithProviders(
      <PromoteMilestoneDialog
        projectId="proj-1"
        sprint={sprint}
        onClose={onClose}
        onBound={onBound}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Unbind$/i }));
    expect(onBound).toHaveBeenCalledWith(expect.objectContaining({ target_milestone: null }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('the conflict view labels the unbind action as working while it is in flight', () => {
    h.unbind.isPending = true;
    const sprint = makeSprint({
      target_milestone: 'm-fat',
      target_milestone_detail: {
        id: 'm-fat',
        name: 'FAT review',
        wbs_path: '1.3.1',
        finish: '2026-07-18',
      },
    });
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={sprint} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: /Working…/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Unbind$/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Keep current binding/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Rebind to another/i })).toBeDisabled();
  });

  it('switching back to Create new restores the create-mode fields', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    expect(screen.queryByDisplayValue('Close out telemetry FAT prep')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Create new/i }));
    expect(screen.getByDisplayValue('Close out telemetry FAT prep')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create & bind/i })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Search milestones/i)).toBeNull();
  });

  it('an unrelated key on a candidate radio leaves the selection untouched', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    const fat = screen.getByRole('radio', { name: /FAT review/i });
    await userEvent.click(fat);
    fireEvent.keyDown(fat, { key: 'a' });
    expect(screen.getByRole('radio', { name: /FAT review/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('ArrowDown with nothing selected yet advances from the first candidate', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Bind existing/i }));
    // No radio has been clicked — the roving tab stop sits on the first one.
    expect(screen.getByRole('button', { name: /Bind & reforecast/i })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('radio', { name: /FAT review/i }), { key: 'ArrowDown' });
    expect(screen.getByRole('radio', { name: /Phase-3 handoff/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('button', { name: /Bind & reforecast/i })).not.toBeDisabled();
  });

  it('toggling quick mode off then on restores the reforecast preview', async () => {
    renderWithProviders(
      <PromoteMilestoneDialog projectId="proj-1" sprint={makeSprint()} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Quick mode/i }));
    expect(screen.queryByText(/CPM finish · projected/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Show forecast/i }));
    expect(screen.getByText(/CPM finish · projected/i)).toBeInTheDocument();
  });
});
