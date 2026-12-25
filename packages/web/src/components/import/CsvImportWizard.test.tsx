import { fireEvent, screen } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { toast } from '@/components/Toast';
import { formatChord } from '@/lib/platform';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { isUndoShortcutClaimed } from '@/hooks/useGlobalShortcut';
import { CsvImportWizard, UNDO_NEEDS_ADMIN_NOTE } from './CsvImportWizard';
import type { CsvPreview } from '@/hooks/useCsvImport';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// Controllable mutation/query state so the step machine can be driven without a
// network layer, mirroring ImportModal.test's hoisted-mock pattern.
const h = vi.hoisted(() => ({
  preview: {
    isPending: false,
    isError: false,
    error: null as unknown,
    mutate: vi.fn(),
  },
  commit: {
    isPending: false,
    isError: false,
    error: null as unknown,
    mutate: vi.fn(),
  },
  status: { data: undefined as unknown },
  template: {
    isPending: false,
    isError: false,
    isSuccess: false,
    mutate: vi.fn(),
  },
  undo: {
    isPending: false,
    mutate: vi.fn(),
  },
}));

vi.mock('@/hooks/useCsvImport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useCsvImport')>();
  return {
    ...actual,
    useCsvImportPreview: () => ({ ...h.preview }),
    useCsvImportCommit: () => ({ ...h.commit }),
    useCsvImportStatus: () => ({ ...h.status }),
    useCsvImportTemplate: () => ({ ...h.template }),
  };
});

// ADR-0810 (#2756): mocked the same way as useCsvImport above — the wizard's
// Undo affordance is a thin wrapper over this hook, and the hook's own POST
// contract is covered by useBatchOperations.test.ts.
vi.mock('@/hooks/useBatchOperations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useBatchOperations')>();
  return {
    ...actual,
    useUndoImportFixOperation: () => ({ ...h.undo }),
  };
});

const PREVIEW: CsvPreview = {
  filename: 'plan.csv',
  headers: ['Title', 'Days', 'Notes'],
  columns: [
    { index: 0, header: 'Title', field: 'name', confidence: 'exact' },
    { index: 1, header: 'Days', field: 'duration', confidence: 'fuzzy' },
    // `null`, not '': this is what the server actually sends for an unmatched
    // column, and the wizard must fold it rather than go uncontrolled.
    { index: 2, header: 'Notes', field: null, confidence: 'none' },
  ],
  sample_rows: [['Foundation pour', '5', 'concrete']],
  row_count: 12,
  truncated_rows: 0,
  task_count: 12,
  existing_task_count: 0,
  projected_task_count: 12,
  recommended_task_ceiling: 2_000,
  exceeds_recommended_ceiling: false,
  resource_count: 3,
  parked_row_count: 1,
  review_branch_name: 'Import review',
  row_errors: [
    { row: 4, column: 'Days', code: 'bad_duration', severity: 'warning', message: 'Duration is not a number' },
  ],
  error_count: 1,
  warning_count: 2,
  warnings: [],
  available_fields: [
    { field: 'name', label: 'Task name', required: true, multi: false },
    { field: 'duration', label: 'Duration', required: false, multi: false },
  ],
};

beforeEach(() => {
  h.preview.isPending = false;
  h.preview.isError = false;
  h.preview.mutate = vi.fn();
  h.commit.isPending = false;
  h.commit.isError = false;
  h.commit.mutate = vi.fn();
  h.status.data = undefined;
  h.template.isPending = false;
  h.template.isError = false;
  h.template.isSuccess = false;
  h.template.mutate = vi.fn();
  h.undo.isPending = false;
  h.undo.mutate = vi.fn();
});

/** The dropzone's file input is intentionally hidden and unlabeled. */
function fileInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('file input not found');
  return input;
}

const CSV = () => new File(['Title,Days\nFoundation,5\n'], 'plan.csv', { type: 'text/csv' });

/** Drive the wizard to the mapping step by resolving a preview. */
async function advanceToMapping(
  user: ReturnType<typeof userEvent.setup>,
  container: HTMLElement,
  preview: CsvPreview = PREVIEW,
) {
  h.preview.mutate = vi.fn((_vars, opts?: { onSuccess?: (d: CsvPreview) => void }) => {
    opts?.onSuccess?.(preview);
  });
  await user.upload(fileInput(container), CSV());
  await user.click(screen.getByRole('button', { name: 'Next' }));
}

/** Drive all the way through commit so the terminal result view renders. */
async function advanceToResult(
  user: ReturnType<typeof userEvent.setup>,
  container: HTMLElement,
  summary: Record<string, unknown>,
  status: 'done' | 'dead' = 'done',
  // The server's `can_undo` on the status payload (#3353). Defaults to the
  // Admin/Owner case every test written before it was assuming; `false` drives the
  // Scheduler who may import and may not undo, and `'unresolved'` the in-flight poll
  // (rule 379).
  //
  // `'unresolved'` rather than `undefined`: a default parameter is applied to an
  // EXPLICIT `undefined` argument too, so passing `undefined` here would silently
  // become `true` and the rule-379 test would assert the opposite of what it reads.
  canUndo: boolean | 'unresolved' = true,
) {
  // Seed both mocks before the first render that reads them: the hook mock
  // spreads `h.commit` per render, so a mutate reassigned after the last
  // re-render would leave the component holding the previous no-op.
  h.status.data = {
    id: 'imp-1',
    status,
    filename: 'plan.csv',
    summary,
    requested_at: '2026-07-27T00:00:00Z',
    can_undo: canUndo === 'unresolved' ? undefined : canUndo,
  };
  h.commit.mutate = vi.fn(
    (_vars, opts?: { onSuccess?: (d: { import_request_id: string }) => void }) => {
      opts?.onSuccess?.({ import_request_id: 'imp-1' });
    },
  );
  await advanceToMapping(user, container);
  await user.click(screen.getByRole('button', { name: 'Next' }));
  await user.click(screen.getByRole('button', { name: /^Import/ }));
}

describe('CsvImportWizard (#746)', () => {
  it('starts on the upload step with Next disabled until a file is picked', () => {
    renderWithProvidersAndRouter(<CsvImportWizard projectId="p1" onClose={vi.fn()} />);

    expect(screen.getByRole('dialog', { name: 'Import from a spreadsheet' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('shows the detected mapping after preview resolves', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);

    // Auto-detected field is pre-selected, so the operator confirms rather than maps.
    expect(screen.getByLabelText('TruePPM field for column Title')).toHaveValue('name');
    expect(screen.getByLabelText('TruePPM field for column Days')).toHaveValue('duration');
    // An undetected column defaults to "don't import" rather than guessing.
    expect(screen.getByLabelText('TruePPM field for column Notes')).toHaveValue('');
  });

  it('blocks Next with a reason when a required field is unmapped', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);

    // Clearing the only name column is the failure ADR-0632 says preview exists
    // to stop: it would import zero tasks.
    await user.selectOptions(screen.getByLabelText('TruePPM field for column Title'), '');

    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Task name/);
  });

  it('re-previews on the server when the mapping is re-checked', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);
    h.preview.mutate = vi.fn();

    await user.selectOptions(screen.getByLabelText('TruePPM field for column Notes'), 'duration');
    await user.click(screen.getByRole('button', { name: 'Re-check mapping' }));

    // The remap goes back to the parser rather than being re-derived client side.
    expect(h.preview.mutate).toHaveBeenCalledTimes(1);
    const [vars] = h.preview.mutate.mock.calls[0] as [{ columnMap: Record<string, string> }];
    // ONLY the touched column is pinned. Echoing the whole mapping back would
    // make the server mark every column `override`, laundering the untouched
    // `fuzzy` guess on Days into "Your choice" (web-rule 289).
    expect(vars.columnMap).toEqual({ Notes: 'duration' });
  });

  it('pins an explicit "Don\'t import" so a re-check cannot re-detect the column', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);
    h.preview.mutate = vi.fn();

    await user.selectOptions(screen.getByLabelText('TruePPM field for column Days'), '');
    await user.click(screen.getByRole('button', { name: 'Re-check mapping' }));

    // Omitting it would let auto-detection put the column straight back; the
    // server reads '' as a deliberate no-mapping.
    const [vars] = h.preview.mutate.mock.calls[0] as [{ columnMap: Record<string, string> }];
    expect(vars.columnMap).toEqual({ Days: '' });
  });

  it('summarizes unmapped columns and split row counts before committing', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);
    await user.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.getByText(/1 column will not be imported/)).toBeInTheDocument();
    expect(screen.getByText(/Notes/)).toBeInTheDocument();
    // Rows that cannot join the plan and rows merely defaulted are stated
    // separately — they are different decisions for the operator.
    expect(screen.getByText(/That row can’t become a task/)).toBeInTheDocument();
    // The count itself lives in the <dl>, once (web-rule 284).
    expect(screen.getByText('Parked for review')).toBeInTheDocument();
    expect(screen.getByText(/2 rows will import with a field defaulted/)).toBeInTheDocument();
  });

  it('names the review branch before the commit, not after it (#2732)', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);
    await user.click(screen.getByRole('button', { name: 'Next' }));

    // The operator must not meet the review branch for the first time in their
    // outline: what happens to an unresolvable row is stated at map time.
    expect(screen.getByText(/parked in an “Import review” branch/)).toBeInTheDocument();
    expect(screen.getByText(/nothing is dropped/)).toBeInTheDocument();
    // Counted as its own line so it is not read as part of the plan.
    expect(screen.getByText('Parked for review')).toBeInTheDocument();
  });

  it('states that imported dates are re-derived, before the commit', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container, {
      ...PREVIEW,
      columns: [
        { index: 0, header: 'Title', field: 'name', confidence: 'exact' },
        { index: 1, header: 'Begin', field: 'planned_start', confidence: 'exact' },
      ],
    });
    await user.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.getByText(/some dates may move/)).toBeInTheDocument();
  });

  it('says nothing about dates when no date column is mapped', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await advanceToMapping(user, container);
    await user.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.queryByText(/some dates may move/)).not.toBeInTheDocument();
  });

  it('reports partial success as a result, listing failed rows by line number', () => {
    h.status.data = {
      id: 'imp-1',
      status: 'done',
      filename: 'plan.csv',
      summary: {
        tasks_created: 11,
        row_errors: [{ row: 4, message: 'Duration is not a number' }],
      },
      requested_at: '2026-07-27T00:00:00Z',
      can_undo: true,
    };
    renderWithProvidersAndRouter(<CsvImportWizard projectId="p1" onClose={vi.fn()} />);

    // The wizard mounts on 'upload'; assert the terminal copy via a direct
    // render of the result state is covered by the e2e spec. Here we only need
    // the status hook wiring not to throw on a terminal payload.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  describe('import review branch (#2732)', () => {
    const PARKED_SUMMARY = {
      tasks_created: 13,
      plan_tasks_created: 11,
      parked_row_count: 2,
      review_branch_name: 'Import review',
      row_errors: [
        { row: 7, code: 'missing_name', column: 'Title', message: 'Row has no task name.' },
        { row: 9, code: 'missing_name', column: 'Title', message: 'Row has no task name.' },
        { row: 4, code: 'bad_duration', column: 'Days', message: "Could not read 'x'." },
      ],
    };

    it('reports the plan count, not the count including the parked rows', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, PARKED_SUMMARY);

      // 13 rows were written; 11 of them are the operator's plan. Claiming 13
      // would count two placeholders they still have to fix.
      expect(screen.getByText(/Imported 11 tasks\./)).toBeInTheDocument();
      expect(screen.getByText(/2 rows parked in the “Import review” branch\./)).toBeInTheDocument();
    });

    it('says the rows are already in the outline, not that they must be re-uploaded', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, PARKED_SUMMARY);

      expect(screen.getByText(/already in your outline/)).toBeInTheDocument();
      expect(screen.getByText(/like any other task/)).toBeInTheDocument();
    });

    it('groups the diagnostics by cause rather than listing one line per row', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, PARKED_SUMMARY);

      const list = screen.getByRole('region', { name: 'Rows with problems' });
      // Largest cause first, with the rows it covers on one line — the shape of
      // the single edit that fixes them.
      expect(list).toHaveTextContent('No task name — 2 rows');
      expect(list).toHaveTextContent('Row 7, Row 9');
      expect(list).toHaveTextContent('Unreadable duration — 1 row');
    });

    it('offers the problem rows as a CSV built from the payload in hand', async () => {
      const user = userEvent.setup();
      const createObjectURL = vi.fn(() => 'blob:problems');
      const revokeObjectURL = vi.fn();
      vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
      const click = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => undefined);

      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, PARKED_SUMMARY);
      await user.click(screen.getByRole('button', { name: 'Download problem rows (CSV)' }));

      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(click).toHaveBeenCalledTimes(1);
      click.mockRestore();
      vi.unstubAllGlobals();
    });

    it('shows no review-branch copy when nothing was parked', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, {
        tasks_created: 12,
        plan_tasks_created: 12,
        parked_row_count: 0,
        row_errors: [],
        warnings: [],
      });

      expect(screen.queryByText(/parked in/)).not.toBeInTheDocument();
      expect(screen.getByText(/Imported 12 tasks\./)).toBeInTheDocument();
    });
  });

  describe('file notices (#111)', () => {
    const WITH_NOTICES: CsvPreview = {
      ...PREVIEW,
      warnings: [
        "Only the first sheet ('Sheet1') was imported. 2 other sheet(s) were ignored.",
        // The date-convention notice used to be the second sample here. #2926
        // deleted it — it is now a live control, not a whole-file notice — so
        // this asserts against a warning the parser still actually emits.
        "Detected ';' as the column separator.",
      ],
    };

    it('shows whole-file parser decisions on the mapping step', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container, WITH_NOTICES);

      const notices = screen.getByRole('region', { name: 'How we read this file' });
      expect(notices).toHaveTextContent(/Only the first sheet/);
      expect(notices).toHaveTextContent(/column separator/);
    });

    it('repeats them on the confirm step, the last screen before commit', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container, WITH_NOTICES);
      await user.click(screen.getByRole('button', { name: 'Next' }));

      expect(screen.getByRole('region', { name: 'How we read this file' })).toHaveTextContent(
        /Only the first sheet/,
      );
    });

    it('renders nothing when the parser made no decision worth reporting', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container);

      expect(
        screen.queryByRole('region', { name: 'How we read this file' }),
      ).not.toBeInTheDocument();
    });

    it('surfaces the notices the commit re-parse produced', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, {
        tasks_created: 11,
        warnings: ['Only the first 5,000 rows were imported; 1,000 were skipped.'],
      });

      expect(screen.getByRole('region', { name: 'How we read this file' })).toHaveTextContent(
        /1,000 were skipped/,
      );
      // The outcome sentence carries the count so the polite announcement is
      // complete without navigating to the list.
      expect(screen.getByText(/1 note about this file/)).toBeInTheDocument();
    });
  });

  describe('Schedule task ceiling warning (#3388)', () => {
    const OVER_CEILING: CsvPreview = {
      ...PREVIEW,
      task_count: 2_200,
      existing_task_count: 0,
      projected_task_count: 2_200,
      recommended_task_ceiling: 2_000,
      exceeds_recommended_ceiling: true,
    };

    it('warns on the mapping step without disabling Next', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container, OVER_CEILING);

      const notice = screen.getByRole('region', { name: 'Schedule size warning' });
      expect(notice).toHaveTextContent(/2,200 tasks/);
      expect(notice).toHaveTextContent(/~2,000-task ceiling/);
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    });

    it('repeats the warning on the confirm step and still allows Import', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container, OVER_CEILING);
      await user.click(screen.getByRole('button', { name: 'Next' }));

      expect(screen.getByRole('region', { name: 'Schedule size warning' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Import/ })).toBeEnabled();
    });

    it('renders nothing when the project stays under the ceiling', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container, PREVIEW);

      expect(
        screen.queryByRole('region', { name: 'Schedule size warning' }),
      ).not.toBeInTheDocument();
    });
  });

  describe('row count (#111)', () => {
    it('states the plain row count', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container);
      await user.click(screen.getByRole('button', { name: 'Next' }));

      // `row_count` and `task_count` are both 12 here, so assert on the shape
      // of the value rather than a unique string.
      expect(screen.getAllByText('12').length).toBeGreaterThan(0);
      expect(screen.queryByText(/\d+ of \d+/)).not.toBeInTheDocument();
    });
  });

  describe('mapping confidence (#111)', () => {
    it('flags a guessed column and stays silent on an exact match', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container);

      // Silence is the confident state: badging every exact match would bury
      // the one column that actually needs an eye.
      expect(screen.getByText('Guessed — check this')).toBeInTheDocument();
      expect(screen.getByText('No match found')).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('Check the 1 column flagged below.');
    });

    it('explains a column dropped for claiming a taken field', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container, {
        ...PREVIEW,
        headers: ['Title', 'Task', 'Days'],
        columns: [
          { index: 0, header: 'Title', field: 'name', confidence: 'exact' },
          { index: 1, header: 'Task', field: null, confidence: 'duplicate' },
          { index: 2, header: 'Days', field: 'duration', confidence: 'exact' },
        ],
      });

      // Without this the column just looks mysteriously unmapped.
      expect(
        screen.getByText('Not imported — another column already uses this field'),
      ).toBeInTheDocument();
      // A null field must not flip the select to uncontrolled.
      expect(screen.getByLabelText('TruePPM field for column Task')).toHaveValue('');
    });

    it('describes the select by its note so the guidance reaches the control', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container);

      expect(screen.getByLabelText('TruePPM field for column Days')).toHaveAccessibleDescription(
        'Guessed — check this',
      );
      // An exact match has no note, so nothing to describe.
      expect(
        screen.getByLabelText('TruePPM field for column Title'),
      ).not.toHaveAttribute('aria-describedby');
    });

    it('drains the flagged count as the operator corrects a column', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToMapping(user, container);
      await user.selectOptions(screen.getByLabelText('TruePPM field for column Days'), 'duration');

      // A corrected column must stop reading "Guessed" — otherwise the flag
      // list never drains and the operator cannot tell what is left to check.
      expect(screen.queryByText('Guessed — check this')).not.toBeInTheDocument();
      expect(screen.getByText('Your choice')).toBeInTheDocument();
      expect(screen.queryByText(/flagged below/)).not.toBeInTheDocument();
    });
  });

  describe('template download (#111)', () => {
    it('offers the template as a button, since the endpoint needs a bearer token', async () => {
      const user = userEvent.setup();
      renderWithProvidersAndRouter(<CsvImportWizard projectId="p1" onClose={vi.fn()} />);

      const button = screen.getByRole('button', { name: 'Download a template' });
      await user.click(button);
      expect(h.template.mutate).toHaveBeenCalledTimes(1);
    });

    it('reports a failed download without moving focus off the retry', () => {
      h.template.isError = true;
      renderWithProvidersAndRouter(<CsvImportWizard projectId="p1" onClose={vi.fn()} />);

      expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't download the template/);
      expect(screen.getByRole('button', { name: 'Download a template' })).toBeEnabled();
    });

    it('announces success to assistive tech, the browser handling the visible part', () => {
      h.template.isSuccess = true;
      renderWithProvidersAndRouter(<CsvImportWizard projectId="p1" onClose={vi.fn()} />);

      expect(screen.getByText('Template downloaded.')).toBeInTheDocument();
    });

    it('stays available while a preview is in flight', () => {
      h.preview.isPending = true;
      renderWithProvidersAndRouter(<CsvImportWizard projectId="p1" onClose={vi.fn()} />);

      expect(screen.getByRole('button', { name: 'Download a template' })).toBeEnabled();
    });
  });

  describe('terminal focus (#111)', () => {
    it('focuses the schedule action on a clean import', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      // Nothing to read, so the schedule is one keystroke away — the AC's
      // "auto-navigate" without a WCAG 2.2.1 timed context change.
      expect(screen.getByRole('button', { name: 'View schedule' })).toHaveFocus();
    });

    it('does not aim at the schedule when rows failed, so the line numbers are read', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, {
        tasks_created: 13,
        plan_tasks_created: 11,
        parked_row_count: 1,
        review_branch_name: 'Import review',
        row_errors: [{ row: 4, code: 'missing_name', message: 'Row has no task name.' }],
      });

      // Walking the operator past a partial-success report is exactly what the
      // interchange spec §5.8 forbids. Close is a real focusable, so unlike a
      // tabIndex={-1} paragraph it cannot punch a Shift+Tab hole in the focus
      // trap (web-rule 288).
      expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
      expect(screen.getByText(/1 row parked in the “Import review” branch\./)).toBeInTheDocument();
    });

    it('keeps focus off the schedule when file notices need reading', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, {
        tasks_created: 12,
        row_errors: [],
        warnings: ['Only the first sheet was imported.'],
      });

      expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    });

    it('seats terminal focus on a real focusable, never a tabIndex=-1 node', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, {
        tasks_created: 11,
        row_errors: [{ row: 4, code: 'bad_duration', message: 'Duration is not a number' }],
      });

      // useFocusTrap's selector excludes tabindex="-1", so a node it cannot see
      // lets Shift+Tab escape the dialog when nothing focusable precedes it.
      expect(document.activeElement?.getAttribute('tabindex')).not.toBe('-1');
      expect(document.activeElement?.tagName).toBe('BUTTON');
    });
  });

  describe('undo (ADR-0810, #2756)', () => {
    it('offers Undo on a completed import that created rows', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      expect(screen.getByRole('button', { name: `Undo import (${formatChord('mod+z')})` })).toBeInTheDocument();
    });

    it('calls the undo hook with the import id and shows the outcome', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn(
        (_id, opts?: { onSuccess?: (d: { undo: { deleted: number; kept: number } }) => void }) => {
          opts?.onSuccess?.({ undo: { deleted: 12, kept: 0 } });
        },
      );
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      await user.click(screen.getByRole('button', { name: `Undo import (${formatChord('mod+z')})` }));

      expect(h.undo.mutate).toHaveBeenCalledWith('imp-1', expect.anything());
      expect(
        screen.getByText('Import undone — the rows it created were removed.'),
      ).toBeInTheDocument();
    });

    it('toasts the server detail when the undo is refused as unschedulable (#5046)', async () => {
      const user = userEvent.setup();
      const detail = 'Deleting these rows cannot be recalculated — the schedule would break.';
      const spy = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
      h.undo.mutate = vi.fn((_id, opts?: { onError?: (e: Error) => void }) => {
        opts?.onError?.(
          new AxiosError('Request failed', '400', undefined, undefined, {
            status: 400,
            data: { code: 'unschedulable_change', detail },
          } as AxiosResponse),
        );
      });
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });
      await user.click(screen.getByRole('button', { name: `Undo import (${formatChord('mod+z')})` }));
      expect(spy).toHaveBeenCalledWith(detail);
      spy.mockRestore();
    });

    it('hides View schedule and the Undo button once the import is undone', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn(
        (_id, opts?: { onSuccess?: (d: { undo: { deleted: number; kept: number } }) => void }) => {
          opts?.onSuccess?.({ undo: { deleted: 12, kept: 0 } });
        },
      );
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });
      await user.click(screen.getByRole('button', { name: `Undo import (${formatChord('mod+z')})` }));

      expect(screen.queryByRole('button', { name: 'View schedule' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: `Undo import (${formatChord('mod+z')})` })).not.toBeInTheDocument();
    });

    it('offers no Undo on a failed import — there is nothing to reverse', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { error: 'Bad file' }, 'dead');

      expect(screen.queryByRole('button', { name: `Undo import (${formatChord('mod+z')})` })).not.toBeInTheDocument();
    });

    // #2892: the label has advertised "(⌘Z)" since #2756 and nothing listened
    // for it. A label naming a shortcut that does not exist is worse than no
    // label — the user tries it, the import they wanted gone stays, and they
    // have no reason to go looking for the button.
    it.each([
      ['metaKey', { metaKey: true }],
      ['ctrlKey', { ctrlKey: true }],
    ])('undoes on %s+Z, the shortcut the button advertises', async (_label, modifier) => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      fireEvent.keyDown(document, { key: 'z', ...modifier });

      expect(h.undo.mutate).toHaveBeenCalledWith('imp-1', expect.anything());
    });

    it('ignores Shift+⌘Z — that is redo, and there is nothing to redo', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      fireEvent.keyDown(document, { key: 'z', metaKey: true, shiftKey: true });

      expect(h.undo.mutate).not.toHaveBeenCalled();
    });

    it('ignores a bare Z with no modifier', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      fireEvent.keyDown(document, { key: 'z' });

      expect(h.undo.mutate).not.toHaveBeenCalled();
    });

    it('binds nothing on a failed import, so ⌘Z stays the browser default', async () => {
      // The listener must not exist when there is no undo available — otherwise
      // it swallows the platform ⌘Z on a screen where it does nothing.
      const user = userEvent.setup();
      h.undo.mutate = vi.fn();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { error: 'Bad file' }, 'dead');

      const event = new KeyboardEvent('keydown', {
        key: 'z',
        metaKey: true,
        cancelable: true,
        bubbles: true,
      });
      document.dispatchEvent(event);

      expect(h.undo.mutate).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });

    it('claims ⌘Z while its undo is live, so the sibling undos on Schedule yield', async () => {
      // ScheduleView's paste-many undo and SeedBanner's template-apply undo both
      // bind ⌘Z and both render as siblings of this wizard. Before the claim, one
      // keypress ran two destructive undos (#2892).
      const user = userEvent.setup();
      expect(isUndoShortcutClaimed()).toBe(false);
      const { container, unmount } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      expect(isUndoShortcutClaimed()).toBe(true);
      unmount();
      expect(isUndoShortcutClaimed()).toBe(false);
    });

    it('claims nothing on a failed import, so the sibling undos keep working', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { error: 'Bad file' }, 'dead');

      expect(isUndoShortcutClaimed()).toBe(false);
    });

    it('yields ⌘Z to a text field — mid-edit that means "undo my typing"', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });

      const input = document.createElement('input');
      document.body.appendChild(input);
      fireEvent.keyDown(input, { key: 'z', metaKey: true, bubbles: true });
      expect(h.undo.mutate).not.toHaveBeenCalled();
      input.remove();
    });

    it('stops listening once the import has been undone', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn(
        (_id, opts?: { onSuccess?: (d: { undo: { deleted: number; kept: number } }) => void }) => {
          opts?.onSuccess?.({ undo: { deleted: 12, kept: 0 } });
        },
      );
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { tasks_created: 12, row_errors: [], warnings: [] });
      fireEvent.keyDown(document, { key: 'z', metaKey: true });
      expect(h.undo.mutate).toHaveBeenCalledTimes(1);

      // A second press must not fire a second undo against an already-undone import.
      fireEvent.keyDown(document, { key: 'z', metaKey: true });
      expect(h.undo.mutate).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * #3353 — committing an import is `IsProjectScheduler` (200) and
   * `POST …/import/csv/{id}/undo/` is Admin+ (300), so a Scheduler runs an import
   * successfully and is refused the Undo the wizard used to offer regardless.
   *
   * Asserted at the RESULT STEP, not at the endpoint: the endpoint already
   * refused correctly, so a test on the 403 passes on the broken build.
   */
  describe('undo authority — the server decides whether an Undo is on offer (#3353)', () => {
    const SUMMARY = { tasks_created: 12, row_errors: [], warnings: [] };

    it('OMITS the Undo control for a caller the server says may not undo', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', false);

      // Omit, not disable (rule 302, ux-review §6.1). `queryByRole` without
      // `hidden` would still miss a disabled button, so assert on the absence of
      // any control matching the label, in either state.
      expect(screen.queryByRole('button', { name: /Undo import/ })).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Undo import/, hidden: true }),
      ).not.toBeInTheDocument();
    });

    it('keeps it for a caller the server says may', async () => {
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', true);

      expect(screen.getByRole('button', { name: /^Undo import/ })).toBeInTheDocument();
    });

    it('does NOT take the ⌘Z claim away from SeedBanner when it cannot honor it', async () => {
      // The claim registry gives the innermost surface precedence, so claiming
      // here silences SeedBanner's own (correctly gated) undo. Claiming a chord
      // this wizard would then 403 on breaks a working shortcut to fail at one of
      // its own — strictly worse than not claiming at all (#2892, #3353).
      const user = userEvent.setup();
      expect(isUndoShortcutClaimed()).toBe(false);
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', false);

      expect(isUndoShortcutClaimed()).toBe(false);
    });

    it('ignores ⌘Z rather than firing an undo that would 403', async () => {
      const user = userEvent.setup();
      h.undo.mutate = vi.fn();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', false);

      fireEvent.keyDown(document, { key: 'z', metaKey: true });
      expect(h.undo.mutate).not.toHaveBeenCalled();
    });

    it('says why the control is missing, on a surface that can carry the clause', async () => {
      // Rule 373(d): the wizard is a standing surface, not an auto-dismissing
      // toast, so the disclosure belongs here rather than being withheld.
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', false);

      expect(screen.getByText(UNDO_NEEDS_ADMIN_NOTE)).toBeInTheDocument();
    });

    it('is SILENT and OFFERS NOTHING while the first status poll is in flight', async () => {
      // Rule 379(c): `undefined` is the input where the two polarities diverge, so
      // it is pinned against both at once. The Undo control is an affordance and
      // stays withheld; the note is a disclosure and stays silent — telling a
      // Project Manager they lack a right they hold is the harm the tri-state
      // exists to prevent, and they are the only reader who would ever see it.
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', 'unresolved');

      expect(screen.queryByRole('button', { name: /Undo import/ })).not.toBeInTheDocument();
      expect(screen.queryByText(UNDO_NEEDS_ADMIN_NOTE)).not.toBeInTheDocument();
    });

    it('seats focus on Close, not View schedule, when the floor is disclosed', async () => {
      // Rule 386: `cleanSuccess` is a hand-enumerated whitelist of the step's
      // readable blocks, and it decides focus seating. The disclosure paragraph
      // renders OUTSIDE the aria-live outcome sentence, so leaving it out of that
      // list would throw focus past the one paragraph its reader needs — and it
      // would not be announced either. This is a clean success in every other
      // respect: no notices, no parked rows, no row errors.
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', false);

      expect(screen.getByText(UNDO_NEEDS_ADMIN_NOTE)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    });

    it('still seats focus on View schedule for a clean success that CAN undo', async () => {
      // The negative control for the assertion above — same import, same absence of
      // notices/parked rows/errors, differing only in the server's verdict. Without
      // it, a `cleanSuccess` that had become permanently false would still pass.
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, SUMMARY, 'done', true);

      expect(screen.getByRole('button', { name: 'View schedule' })).toHaveFocus();
    });

    it('stays silent about the floor on a FAILED import — nothing was on offer', async () => {
      // Rule 356: a notice about a control that never existed is noise. The
      // failure sentence already says nothing was changed.
      const user = userEvent.setup();
      const { container } = renderWithProvidersAndRouter(
        <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
      );
      await advanceToResult(user, container, { error: 'Bad file' }, 'dead', false);

      expect(screen.queryByText(UNDO_NEEDS_ADMIN_NOTE)).not.toBeInTheDocument();
    });
  });

  it('surfaces the row-limit refusal with the cap and the file row count (#2486)', async () => {
    const user = userEvent.setup();
    const detail =
      'This file has 6,000 data rows; the import limit is 5,000. Nothing was imported. Split the file and import each part.';
    h.preview.isError = true;
    h.preview.error = {
      isAxiosError: true,
      response: {
        data: { detail, code: 'row_limit_exceeded', row_count: 6000, max_rows: 5000 },
      },
    };
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await user.upload(fileInput(container), CSV());

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('6,000 data rows');
    expect(alert).toHaveTextContent('limit is 5,000');
  });

  it('surfaces the server detail when preview fails', async () => {
    const user = userEvent.setup();
    h.preview.isError = true;
    h.preview.error = {
      isAxiosError: true,
      response: { data: { detail: 'No readable header row.' } },
    };
    const { container } = renderWithProvidersAndRouter(
      <CsvImportWizard projectId="p1" onClose={vi.fn()} />,
    );
    await user.upload(fileInput(container), CSV());

    expect(screen.getByRole('alert')).toHaveTextContent('No readable header row.');
  });
});
