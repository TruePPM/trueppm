import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Program } from '@/api/types';
import { MoveToProgramModal } from './MoveToProgramModal';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const usePrograms = vi.fn();
const mutateAsync = vi.fn();

vi.mock('@/hooks/usePrograms', () => ({
  usePrograms: () => usePrograms() as { data: unknown; isLoading: boolean },
}));
vi.mock('@/hooks/useProgramMutations', () => ({
  useAssignProjectToProgram: () => ({ mutateAsync, isPending: false }),
}));

function makeProgram(overrides: Partial<Program> = {}): Program {
  return {
    id: 'p-1',
    server_version: 1,
    is_pinned: false,
    name: 'Artemis',
    description: '',
    code: '',
    calendar: null,
    methodology: 'HYBRID',
    effective_methodology: 'HYBRID',
    inherited_methodology: 'HYBRID',
    iteration_label: null,
    inherited_iteration_label: 'Sprint',
    public_sharing: null,
    allow_guests: null,
    effective_public_sharing: false,
    effective_allow_guests: true,
    inherited_public_sharing: false,
    inherited_allow_guests: true,
    mc_history_enabled: null,
    mc_history_retention_cap: null,
    mc_history_attribution_audience: null,
    effective_mc_history_enabled: true,
    effective_mc_history_retention_cap: 100,
    effective_mc_history_attribution_audience: 'admin_owner',
    inherited_mc_history_enabled: true,
    inherited_mc_history_retention_cap: 100,
    inherited_mc_history_attribution_audience: 'admin_owner',
    task_duration_change_percent_policy: null,
    effective_task_duration_change_percent_policy: 'keep',
    inherited_task_duration_change_percent_policy: 'keep',
    near_critical_threshold_days: null,
    effective_near_critical_threshold_days: 10,
    inherited_near_critical_threshold_days: 10,
    estimation_scale: null,
    effective_estimation_scale: 'fibonacci',
    inherited_estimation_scale: 'fibonacci',
    sprint_picker_ready_only_default: null,
    effective_sprint_picker_ready_only_default: true,
    inherited_sprint_picker_ready_only_default: true,
    attachments_enabled: null,
    allowed_attachment_types: null,
    effective_attachments_enabled: true,
    effective_allowed_attachment_types: ['application/pdf'],
    inherited_attachments_enabled: true,
    inherited_allowed_attachment_types: ['application/pdf'],
    mcp_enabled: null,
    effective_mcp_enabled: true,
    inherited_mcp_enabled: true,
    risk_slip_propagation: 'warn',
    risk_escalation_days: 3,
    rollup_enabled_kpis: [],
    rollup_aggregation_policy: 'worst',
    health: 'AUTO',
    target_date: null,
    visibility: 'WORKSPACE',
    color: null,
    lead: null,
    lead_detail: null,
    created_by: 1,
    created_at: '2026-05-18T00:00:00Z',
    updated_at: '2026-05-18T00:00:00Z',
    my_role: 400,
    my_role_label: 'Program Admin',
    project_count: 0,
    member_count: 1,
    is_sample: false,
    sample_anchor_date: null,
    sample_days_stale: null,
    is_closed: false,
    closed_at: null,
    closed_by: null,
    ...overrides,
  };
}

describe('MoveToProgramModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mutateAsync.mockResolvedValue({});
  });

  it('offers only open programs the caller administers', () => {
    usePrograms.mockReturnValue({
      data: [
        makeProgram({ id: 'admin-open', name: 'Admin Open', my_role: 400 }),
        makeProgram({ id: 'member-open', name: 'Member Only', my_role: 100 }),
        makeProgram({ id: 'admin-closed', name: 'Admin Closed', my_role: 300, is_closed: true }),
      ],
      isLoading: false,
    });
    render(<MoveToProgramModal projectId="proj-1" projectName="Neptune" onClose={() => {}} />);

    expect(screen.getByText('Admin Open')).toBeInTheDocument();
    expect(screen.queryByText('Member Only')).not.toBeInTheDocument();
    expect(screen.queryByText('Admin Closed')).not.toBeInTheDocument();
    expect(screen.getByText(/Choose a program \(1\)/)).toBeInTheDocument();
  });

  it('shows an empty state when no eligible program exists', () => {
    usePrograms.mockReturnValue({
      data: [makeProgram({ id: 'm', my_role: 100 })],
      isLoading: false,
    });
    render(<MoveToProgramModal projectId="proj-1" projectName="Neptune" onClose={() => {}} />);
    expect(screen.getByText(/don.t administer any open program/i)).toBeInTheDocument();
  });

  it('moves the project to the selected program and closes', async () => {
    const onClose = vi.fn();
    usePrograms.mockReturnValue({
      data: [makeProgram({ id: 'admin-open', name: 'Admin Open', my_role: 400 })],
      isLoading: false,
    });
    render(<MoveToProgramModal projectId="proj-1" projectName="Neptune" onClose={onClose} />);

    await userEvent.click(screen.getByRole('radio', { name: /Admin Open/ }));
    await userEvent.click(screen.getByRole('button', { name: /Move project/ }));

    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({ projectId: 'proj-1', programId: 'admin-open' }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('surfaces the server error inline and stays open', async () => {
    const onClose = vi.fn();
    mutateAsync.mockRejectedValueOnce(new Error('You must be a Project Manager.'));
    usePrograms.mockReturnValue({
      data: [makeProgram({ id: 'admin-open', name: 'Admin Open', my_role: 400 })],
      isLoading: false,
    });
    render(<MoveToProgramModal projectId="proj-1" projectName="Neptune" onClose={onClose} />);

    await userEvent.click(screen.getByRole('radio', { name: /Admin Open/ }));
    await userEvent.click(screen.getByRole('button', { name: /Move project/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Project Manager/);
    expect(onClose).not.toHaveBeenCalled();
  });
});
