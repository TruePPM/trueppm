/**
 * Tests for <RiskForm> — the create/edit form behind the risk drawer. Covers
 * the create-vs-edit branch (payload shape, which mutation fires), title
 * validation, the live severity computation, the collapsible Advanced section
 * (auto-open when framework fields are pre-filled), the pending/disabled state,
 * and the DRF error-formatting branches (detail vs field-array vs plain
 * message).
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { RiskForm } from './RiskForm';
import type { Risk } from '@/api/types';
import type { CreateRiskPayload } from '@/hooks/useRisks';

type CreateRiskVars = { projectId: string; data: CreateRiskPayload };
type UpdateRiskVars = { projectId: string; id: string; data: Partial<CreateRiskPayload> };
type MutateOpts = { onSuccess: () => void };

const { createMutate, createReset, updateMutate, updateReset, useCreateRiskMock, useUpdateRiskMock } =
  vi.hoisted(() => ({
    createMutate: vi.fn<(vars: CreateRiskVars, opts: MutateOpts) => void>(),
    createReset: vi.fn(),
    updateMutate: vi.fn<(vars: UpdateRiskVars, opts: MutateOpts) => void>(),
    updateReset: vi.fn(),
    useCreateRiskMock: vi.fn(),
    useUpdateRiskMock: vi.fn(),
  }));

vi.mock('@/hooks/useRisks', () => ({
  useCreateRisk: useCreateRiskMock,
  useUpdateRisk: useUpdateRiskMock,
}));

// The linked-tasks picker resolves the project task list; give it a small
// fixture so the form's create payload and the picker's add/remove can be
// exercised deterministically without a network call.
const { useScheduleTasksMock } = vi.hoisted(() => ({ useScheduleTasksMock: vi.fn() }));
vi.mock('@/hooks/useScheduleTasks', () => ({ useScheduleTasks: useScheduleTasksMock }));

function makeTask(id: string, name: string, over: Record<string, unknown> = {}) {
  return { id, name, status: 'NOT_STARTED', isSummary: false, isMilestone: false, wbs: '', shortId: '', ...over };
}

interface MutationState {
  isPending?: boolean;
  error?: Error | null;
}

function setMutations(create: MutationState = {}, update: MutationState = {}) {
  useCreateRiskMock.mockReturnValue({
    mutate: createMutate,
    reset: createReset,
    isPending: create.isPending ?? false,
    error: create.error ?? null,
  });
  useUpdateRiskMock.mockReturnValue({
    mutate: updateMutate,
    reset: updateReset,
    isPending: update.isPending ?? false,
    error: update.error ?? null,
  });
}

function wrapper(children: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function makeRisk(over: Partial<Risk> = {}): Risk {
  return {
    id: 'risk-1',
    short_id: '7',
    short_id_display: 'R-007',
    qualified_id: 'R-007',
    server_version: 1,
    project: 'p1',
    title: 'Existing risk',
    description: 'desc',
    status: 'MITIGATING',
    probability: 4,
    impact: 5,
    severity: 20,
    owner: null,
    created_by: null,
    created_at: '2026-01-01',
    updated_at: '2026-01-02',
    tasks: [],
    notes: '',
    ...over,
  } as Risk;
}

function renderForm(risk?: Risk) {
  const onSuccess = vi.fn();
  const onCancel = vi.fn();
  render(wrapper(<RiskForm projectId="p1" risk={risk} onSuccess={onSuccess} onCancel={onCancel} />));
  return { onSuccess, onCancel };
}

beforeEach(() => {
  vi.clearAllMocks();
  setMutations();
  useScheduleTasksMock.mockReturnValue({
    tasks: [
      makeTask('t1', 'Patch the firewall'),
      makeTask('t2', 'Rotate credentials'),
      makeTask('s1', 'Phase summary', { isSummary: true }),
    ],
    links: [],
    isLoading: false,
    error: null,
  });
});

describe('<RiskForm> create mode', () => {
  it('defaults to severity 9 (probability 3 × impact 3) and shows the Medium chip', () => {
    renderForm();
    // Severity read-out shows the computed product.
    expect(screen.getByText('9')).toBeInTheDocument();
    expect(screen.getByText('Medium')).toBeInTheDocument();
  });

  it('recomputes severity live when probability and impact change', () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/probability/i), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText(/impact/i), { target: { value: '5' } });
    // 5 × 5 = 25 → Critical band.
    expect(screen.getByText('25')).toBeInTheDocument();
    expect(screen.getByText('Critical')).toBeInTheDocument();
  });

  it('blocks submit and shows a title error when the title is empty', () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Title is required.');
    expect(createMutate).not.toHaveBeenCalled();
    // The input is flagged invalid for AT.
    expect(screen.getByLabelText(/title/i)).toHaveAttribute('aria-invalid', 'true');
  });

  it('does not submit a whitespace-only title', () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(createMutate).not.toHaveBeenCalled();
  });

  it('calls createRisk (not updateRisk) with a trimmed title and null framework fields', () => {
    const { onSuccess } = renderForm();
    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: '  Server outage  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(updateMutate).not.toHaveBeenCalled();
    expect(createMutate).toHaveBeenCalledTimes(1);
    const [vars, opts] = createMutate.mock.calls[0];
    expect(vars.projectId).toBe('p1');
    expect(vars.data).toEqual(
      expect.objectContaining({
        title: 'Server outage',
        probability: 3,
        impact: 3,
        status: 'OPEN',
        owner: null,
        tasks: [],
        category: null,
        response: null,
        mitigation_due_date: null,
      }),
    );
    // onSuccess is forwarded to the mutation so the drawer closes on success.
    expect(opts.onSuccess).toBe(onSuccess);
  });

  it('resets both mutations before validating (clears a stale error banner)', () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(createReset).toHaveBeenCalled();
    expect(updateReset).toHaveBeenCalled();
  });

  it('clears a previous title error once a valid title is submitted', () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Title is required.');
    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Real title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByText('Title is required.')).not.toBeInTheDocument();
  });

  it('carries edited status, description and every advanced field into the create payload', () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Vendor delay' } });
    fireEvent.change(screen.getByLabelText(/status/i), { target: { value: 'MITIGATING' } });
    fireEvent.change(screen.getByLabelText(/description/i), { target: { value: 'Long-lead part' } });

    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'EXTERNAL' } });
    fireEvent.change(screen.getByLabelText('Response'), { target: { value: 'TRANSFER' } });
    fireEvent.change(screen.getByLabelText(/mitigation due date/i), {
      target: { value: '2026-09-01' },
    });
    fireEvent.change(screen.getByLabelText('Contingency'), { target: { value: 'Second source' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [vars] = createMutate.mock.calls[0];
    expect(vars.data).toEqual(
      expect.objectContaining({
        status: 'MITIGATING',
        description: 'Long-lead part',
        category: 'EXTERNAL',
        response: 'TRANSFER',
        mitigation_due_date: '2026-09-01',
        contingency: 'Second source',
      }),
    );
  });

  it('sends null category/response when Advanced fields are cleared back to "none"', () => {
    // Edit a risk that had a category set, then clear it to the empty option.
    renderForm(makeRisk({ category: 'TECHNICAL', response: 'MITIGATE' }));
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Response'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [vars] = updateMutate.mock.calls[0];
    expect(vars.data).toEqual(
      expect.objectContaining({ category: null, response: null }),
    );
  });

  it('calls onCancel when Cancel is clicked', () => {
    const { onCancel } = renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('<RiskForm> Advanced section', () => {
  it('starts collapsed in create mode and toggles open on click', () => {
    renderForm();
    const toggle = screen.getByRole('button', { name: 'Advanced' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('Category')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Category')).toBeInTheDocument();
  });

  it('auto-opens when an existing risk already has framework data', () => {
    renderForm(makeRisk({ category: 'TECHNICAL' }));
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Category')).toHaveValue('TECHNICAL');
  });

  it('includes edited framework fields in the update payload', () => {
    renderForm(makeRisk({ category: 'TECHNICAL' }));
    fireEvent.change(screen.getByLabelText('Response'), { target: { value: 'MITIGATE' } });
    fireEvent.change(screen.getByLabelText('Trigger'), { target: { value: 'SLA breach' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const [vars] = updateMutate.mock.calls[0];
    expect(vars.data).toEqual(
      expect.objectContaining({
        category: 'TECHNICAL',
        response: 'MITIGATE',
        trigger: 'SLA breach',
      }),
    );
  });
});

describe('<RiskForm> edit mode', () => {
  it('pre-fills fields and calls updateRisk with the risk id', () => {
    renderForm(makeRisk({ id: 'risk-42', title: 'DB failover', status: 'MITIGATING' }));
    expect(screen.getByLabelText(/title/i)).toHaveValue('DB failover');
    expect(screen.getByLabelText(/status/i)).toHaveValue('MITIGATING');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(createMutate).not.toHaveBeenCalled();
    const [vars] = updateMutate.mock.calls[0];
    expect(vars).toEqual(
      expect.objectContaining({ projectId: 'p1', id: 'risk-42' }),
    );
  });

  // The form has no owner control, so a PATCH must not mention the owner (#5495).
  it('does not send owner when editing an owned risk', () => {
    renderForm(makeRisk({ owner: 7 }));
    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [vars] = updateMutate.mock.calls[0];
    expect(vars.data.title).toBe('Renamed');
    expect(vars.data).not.toHaveProperty('owner');
  });
});

describe('<RiskForm> pending + error states', () => {
  it('disables both buttons and shows "Saving…" while a mutation is pending', () => {
    setMutations({ isPending: true });
    renderForm();
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('renders the DRF detail message when the error carries a detail string', () => {
    const err = Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { data: { detail: 'You do not have permission.' } },
    });
    setMutations({ error: err });
    renderForm();
    expect(screen.getByRole('alert')).toHaveTextContent('You do not have permission.');
  });

  it('formats field-level DRF validation errors (array + string values)', () => {
    const err = Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { data: { title: ['This field may not be blank.'], impact: 'Too high' } },
    });
    setMutations({ error: err });
    renderForm();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('title: This field may not be blank.');
    expect(alert).toHaveTextContent('impact: Too high');
  });

  it('renders the generic fallback, not indexed characters, for an HTML error body', () => {
    const err = Object.assign(new Error('Request failed with status code 502'), {
      isAxiosError: true,
      response: { status: 502, data: '<html><body>502 Bad Gateway</body></html>' },
    });
    setMutations({ error: err });
    renderForm();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Failed to save risk. Please try again.');
    expect(alert.textContent).not.toMatch(/0: </);
  });

  it('renders the read-only demo refusal as a calm status note, not a red alert', () => {
    const err = Object.assign(new Error('Request failed with status code 403'), {
      isAxiosError: true,
      response: { status: 403, data: { code: 'demo_read_only', detail: 'Read-only.' } },
    });
    setMutations({ error: err });
    renderForm();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Read-only demo');
  });

  it('falls back to the error message for a non-axios error', () => {
    setMutations({ error: new Error('Network down') });
    renderForm();
    expect(screen.getByRole('alert')).toHaveTextContent('Network down');
  });

  it('falls back to the raw message when the DRF body has no string or array values', () => {
    // A body whose values are neither arrays nor strings yields no field
    // messages, so the banner must not render an empty string.
    const err = Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true,
      response: { data: { retry_after: 30 } },
    });
    setMutations({ error: err });
    renderForm();
    expect(screen.getByRole('alert')).toHaveTextContent('Request failed with status code 400');
  });

  it('shows the generic copy when the error carries no message at all', () => {
    setMutations({ error: new Error('') });
    renderForm();
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to save risk. Please try again.');
  });

  it('shows the generic copy when the thrown value is not an Error', () => {
    // TanStack Query surfaces whatever was thrown; a non-Error must not reach
    // the axios formatter (it would read `.message` off an arbitrary value).
    useCreateRiskMock.mockReturnValue({
      mutate: createMutate,
      reset: createReset,
      isPending: false,
      error: { status: 500 },
    });
    useUpdateRiskMock.mockReturnValue({
      mutate: updateMutate,
      reset: updateReset,
      isPending: false,
      error: null,
    });
    renderForm();
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to save risk. Please try again.');
  });

  it('surfaces the update mutation error in edit mode when create has none', () => {
    setMutations({}, { error: new Error('Version conflict') });
    renderForm(makeRisk());
    expect(screen.getByRole('alert')).toHaveTextContent('Version conflict');
  });

  it('disables both buttons while the UPDATE mutation is pending', () => {
    setMutations({}, { isPending: true });
    renderForm(makeRisk());
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });
});

describe('<RiskForm> linked-tasks picker (#2156)', () => {
  it('attaches a searched task and sends the full id set on create (replace semantics)', () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Breach risk' } });

    const search = screen.getByLabelText('Search tasks to link');
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: 'firewall' } });
    // The matching option appears; the summary task never does. mouseDown on the
    // label (inside the option's button) so the pick fires before input blur.
    expect(screen.getByRole('option', { name: /Patch the firewall/ })).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByText('Patch the firewall'));

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [vars] = createMutate.mock.calls[0];
    expect(vars.data.tasks).toEqual(['t1']);
  });

  it('excludes summary tasks from the pick list', () => {
    renderForm();
    const search = screen.getByLabelText('Search tasks to link');
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: 'Phase' } });
    expect(screen.queryByRole('option', { name: /Phase summary/ })).not.toBeInTheDocument();
    expect(screen.getByText('No matching tasks. Try a different search.')).toBeInTheDocument();
  });

  it('seeds selected chips from an edited risk and removes on click', () => {
    renderForm(makeRisk({ tasks: ['t1', 't2'] }));
    // Both linked tasks render as removable chips.
    expect(screen.getByRole('button', { name: 'Remove Patch the firewall' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Rotate credentials' }));

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [vars] = updateMutate.mock.calls[0];
    // The full remaining set is sent — the removed id is gone, not merely omitted.
    expect(vars.data.tasks).toEqual(['t1']);
  });

  it('shows an unresolved linked id as an "Unavailable task" chip', () => {
    renderForm(makeRisk({ tasks: ['ghost'] }));
    expect(screen.getByText('Unavailable task')).toBeInTheDocument();
  });
});
