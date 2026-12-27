import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { setFeatureFlag } from '@/lib/featureFlags';
import { ProgramArchivePage } from './ProgramArchivePage';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// Transfer sponsorship and Split program are both wired (issue 967); the only
// remaining disabled lifecycle placeholder is Export project (async bundle).
const mutation = { mutate: vi.fn(), isPending: false, error: null };
const transferMutate = vi.fn();
const transferMutation = { mutate: transferMutate, isPending: false, error: null };
const splitMutate = vi.fn();
const splitMutation = { mutate: splitMutate, isPending: false, error: null };

vi.mock('@/hooks/useProgram', () => ({
  useProgram: () => ({
    data: { id: 'p-1', name: 'Phase 2 Modernization', code: 'PH2', is_closed: false },
  }),
}));
vi.mock('@/hooks/useProgramMutations', () => ({
  useCloseProgram: () => mutation,
  useReopenProgram: () => mutation,
  useDeleteProgram: () => mutation,
  useTransferSponsorship: () => transferMutation,
  useSplitProgram: () => splitMutation,
}));
vi.mock('@/hooks/useProgramProjects', () => ({
  useProgramSplitDrafts: () => ({
    data: { projects: [], hidden_count: 0 },
    isLoading: false,
    refetch: vi.fn(),
  }),
  useProgramProjects: () => ({
    data: [
      { id: 'proj-a', name: 'Apollo' },
      { id: 'proj-b', name: 'Beacon' },
    ],
    isLoading: false,
  }),
}));
vi.mock('@/hooks/useProjectMembers', () => ({
  useProjectMembers: () => ({ members: [], isLoading: false, error: null }),
}));
vi.mock('@/features/programs/hooks/useProgramMembers', () => ({
  useProgramMembers: () => ({
    data: [
      { user_detail: { id: 'u-2', username: 'bob.martin', email: 'bob@example.com' } },
      { user_detail: { id: 'u-3', username: 'carol.king', email: 'carol@example.com' } },
    ],
    isLoading: false,
  }),
}));

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/programs/p-1/settings/lifecycle']}>
      <Routes>
        <Route path="/programs/:programId/settings/lifecycle" element={<ProgramArchivePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProgramArchivePage lifecycle (#967)', () => {
  it('Split program opens the dialog and POSTs the grouped splits', async () => {
    const user = userEvent.setup();
    splitMutate.mockClear();
    renderPage();

    await user.click(screen.getByRole('button', { name: 'Split program…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Split into sub-programs' });

    // The review is gated until at least one sub-program is named.
    const review = within(dialog).getByRole('button', { name: 'Review split' });
    expect(review).toBeDisabled();

    await user.type(within(dialog).getByLabelText('Sub-program 1 name'), 'Alpha');
    // Assign the first project to the new sub (its select option value is the
    // sub's stable localId, 'sub-0' for the first row).
    await user.selectOptions(within(dialog).getByLabelText('Assign project Apollo to'), 'sub-0');

    await waitFor(() => expect(review).toBeEnabled());
    await user.click(review);
    expect(splitMutate).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Split program' }));

    expect(splitMutate).toHaveBeenCalledWith(
      { programId: 'p-1', splits: [{ name: 'Alpha', project_ids: ['proj-a'] }] },
      expect.objectContaining({ onSuccess: expect.any(Function) as unknown }),
    );
  });

  it('keeps the wired Close action enabled', () => {
    renderPage();
    expect(screen.getByRole('button', { name: 'Close program…' })).toBeEnabled();
  });

  it('renders the Transfer sponsorship (warning) card with adaptive dark-mode tokens (#1619)', () => {
    renderPage();
    // The warning card must use the adaptive semantic-warning fill, not the
    // static bg-brand-accent-light (#FFF3CD) that washes out in dark mode.
    const heading = screen.getByRole('heading', { name: 'Transfer sponsorship' });
    const card = heading.closest('div.rounded-card');
    expect(card).not.toBeNull();
    expect(card!.className).toContain('bg-semantic-warning-bg');
    expect(card!.className).toContain('border-semantic-warning/70');
    expect(card!.className).not.toContain('bg-brand-accent-light');
  });

  it('Transfer sponsorship opens the picker dialog and POSTs the chosen sponsor', async () => {
    const user = userEvent.setup();
    transferMutate.mockClear();
    renderPage();

    await user.click(screen.getByRole('button', { name: 'Transfer sponsorship…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Transfer sponsorship' });
    expect(dialog).toBeInTheDocument();

    const confirm = screen.getByRole('button', { name: /Confirm transfer/i });
    expect(confirm).toBeDisabled();

    // The dialog renders two pickers (new Program Admin + optional new program
    // lead); pick the first only — the lead stays unset and must not be sent.
    // Each trigger's accessible name now names its own picker (#3540), so the
    // two "Assign" buttons in this one dialog are no longer indistinguishable —
    // assert the full, disambiguating name rather than reaching for
    // getAllByRole to paper over the collision.
    await user.click(screen.getByRole('button', { name: 'Assign new Program Admin' }));
    await user.click(await screen.findByRole('option', { name: 'bob.martin' }));

    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);

    expect(transferMutate).toHaveBeenCalledWith(
      { programId: 'p-1', new_owner_user_id: 'u-2', new_lead_user_id: undefined },
      expect.objectContaining({ onSuccess: expect.any(Function) as unknown }),
    );
  });

  it('Transfer sponsorship names each tier once, in program vocabulary (#3513)', async () => {
    const user = userEvent.setup();
    renderPage();

    // The lifecycle card carries the same vocabulary as the dialog it opens.
    const card = screen.getByRole('heading', { name: 'Transfer sponsorship' }).closest('div');
    expect(card).not.toBeNull();
    expect(card!).toHaveTextContent('You step down to Program Manager');
    expect(card!).not.toHaveTextContent(/demoted/i);

    await user.click(screen.getByRole('button', { name: 'Transfer sponsorship…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Transfer sponsorship' });

    // Ordinal 400 and 300 read as the server's program-scoped labels
    // (`_PROGRAM_ROLE_LABELS`), not as the project-scoped `Role` enum keys, and
    // the display FK is "program lead" — never "program manager", which named
    // both concepts at once in this dialog before #3513.
    expect(dialog).toHaveTextContent('Program Admin');
    expect(dialog).toHaveTextContent('step down to Program Manager');
    expect(dialog).toHaveTextContent('program lead');
    expect(dialog).not.toHaveTextContent(/demoted/i);
    expect(dialog).not.toHaveTextContent(/new program manager/i);
    // The raw code register ("Owner") must not appear beside a program label.
    expect(dialog).not.toHaveTextContent(/\bOwner\b/);

    // Both picker rows are labeled by the concept they set.
    expect(screen.getByText('New Program Admin')).toBeInTheDocument();
    expect(screen.getByText(/New program lead/)).toBeInTheDocument();
  });

  it('Transfer sponsorship dialog cancels without mutating', async () => {
    const user = userEvent.setup();
    transferMutate.mockClear();
    renderPage();

    await user.click(screen.getByRole('button', { name: 'Transfer sponsorship…' }));
    await screen.findByRole('dialog', { name: 'Transfer sponsorship' });
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Transfer sponsorship' }),
      ).not.toBeInTheDocument(),
    );
    expect(transferMutate).not.toHaveBeenCalled();
  });
});

describe('ProgramArchivePage close confirmation under shell_v2 (#5102, rule 462)', () => {
  afterEach(() => act(() => setFeatureFlag('shell_v2', false)));

  it('asks for the program code before closing, then closes', async () => {
    setFeatureFlag('shell_v2', true);
    const user = userEvent.setup();
    mutation.mutate.mockClear();
    renderPage();

    await user.click(screen.getByRole('button', { name: 'Close program…' }));
    // The click arms the confirmation; it does not close.
    expect(mutation.mutate).not.toHaveBeenCalled();
    const zone = screen.getByTestId('close-confirm');
    expect(zone).toHaveTextContent('member projects stay active');

    const confirm = within(zone).getByRole('button', { name: 'Close program' });
    expect(confirm).toBeDisabled();
    await user.type(within(zone).getByRole('textbox'), 'PH');
    expect(confirm).toBeDisabled();
    await user.type(within(zone).getByRole('textbox'), '2');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(mutation.mutate).toHaveBeenCalledWith('p-1');
  });

  it('Cancel disarms without closing', async () => {
    setFeatureFlag('shell_v2', true);
    const user = userEvent.setup();
    mutation.mutate.mockClear();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Close program…' }));
    await user.click(
      within(screen.getByTestId('close-confirm')).getByRole('button', { name: 'Cancel' }),
    );
    expect(screen.queryByTestId('close-confirm')).toBeNull();
    expect(mutation.mutate).not.toHaveBeenCalled();
  });

  it('moves focus into the code input on arming and back to Close on cancel and confirm', async () => {
    setFeatureFlag('shell_v2', true);
    const user = userEvent.setup();
    mutation.mutate.mockClear();
    renderPage();
    const closeBtn = screen.getByRole('button', { name: 'Close program…' });
    await user.click(closeBtn);
    const zone = screen.getByTestId('close-confirm');
    expect(within(zone).getByRole('textbox')).toHaveFocus();
    await user.click(within(zone).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Close program…' })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Close program…' }));
    await user.type(within(screen.getByTestId('close-confirm')).getByRole('textbox'), 'PH2');
    await user.click(
      within(screen.getByTestId('close-confirm')).getByRole('button', { name: 'Close program' }),
    );
    expect(mutation.mutate).toHaveBeenCalledWith('p-1');
    expect(screen.getByRole('button', { name: 'Close program…' })).toHaveFocus();
  });

  it('stacks the delete button full width at 44px under v2, and not under v1', () => {
    setFeatureFlag('shell_v2', true);
    const { unmount } = renderPage();
    expect(screen.getByRole('button', { name: /^Delete program$/i })).toHaveClass(
      'max-md:w-full',
      'max-md:min-h-11',
    );
    unmount();
    act(() => setFeatureFlag('shell_v2', false));
    renderPage();
    expect(screen.getByRole('button', { name: /^Delete program$/i })).not.toHaveClass(
      'max-md:w-full',
    );
  });

  it('flag off: Close stays one click (v1 unchanged)', async () => {
    const user = userEvent.setup();
    mutation.mutate.mockClear();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Close program…' }));
    expect(mutation.mutate).toHaveBeenCalledWith('p-1');
  });
});
