import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SprintPrompt } from './SprintPrompt';
import type { ApiProjectDetail } from '@/hooks/useProject';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

function wrap(ui: React.ReactElement, qc?: QueryClient) {
  const client = qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

// A caller's useAnchoredPopover result (#3664) — a fixture style is enough here
// since positioning math itself is the hook's own test's job; this file only
// needs to prove the panel still renders and behaves once portaled.
const POPOVER_STYLE = { position: 'fixed' as const, top: 0, left: 0, width: 260, maxHeight: 240 };
const panelRef = () => React.createRef<HTMLDivElement>();

function agileProjectClient(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const project: ApiProjectDetail = {
    id: 'p1',
    server_version: 1,
    is_pinned: false,
    can_author: true,
    can_undo_batch_operations: true,
    name: 'Test Project',
    description: '',
    start_date: '2026-01-01',
    status_date: null,
    calendar: null,
    program: null,
    board_cadence: 'sprint',
    estimation_mode: 'open',
    prioritization_model: 'none',
    stale_task_threshold_days: 14,
    end_date_shift_threshold_days: 3,
    default_member_role: 100,
    default_member_role_label: 'Team Member',
    agile_features: true,
    methodology: 'AGILE',
    effective_methodology: 'AGILE',
    inherited_methodology: 'AGILE',
    estimation_scale: null,
    effective_estimation_scale: 'fibonacci',
    near_critical_threshold_days: null,
    effective_near_critical_threshold_days: 10,
    inherited_near_critical_threshold_days: 10,
    inherited_estimation_scale: 'fibonacci',
    sprint_picker_ready_only_default: null,
    effective_sprint_picker_ready_only_default: true,
    inherited_sprint_picker_ready_only_default: true,
    code: '',
    health: 'AUTO',
    visibility: 'WORKSPACE',
    timezone: '',
    default_view: 'SCHEDULE',
    lead: null,
    lead_detail: null,
    iteration_label: null,
    effective_iteration_label: 'Sprint',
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
    attachments_enabled: null,
    allowed_attachment_types: null,
    effective_attachments_enabled: true,
    effective_allowed_attachment_types: ['application/pdf'],
    inherited_attachments_enabled: true,
    inherited_allowed_attachment_types: ['application/pdf'],
    mcp_enabled: null,
    effective_mcp_enabled: true,
    inherited_mcp_enabled: true,
    show_reporting: null,
    show_time_tracking: null,
    show_baselines: null,
    show_monte_carlo: null,
    effective_surface_visibility: {
      reporting: true,
      time_tracking: true,
      baselines: false,
      monte_carlo: false,
    },
    inherited_surface_visibility: {
      reporting: true,
      time_tracking: true,
      baselines: false,
      monte_carlo: false,
    },
    is_archived: false,
    archived_at: null,
    archived_by: null,
    recalculated_at: '2026-01-02T00:00:00Z',
    is_sample: false,
    program_detail: null,
  };
  qc.setQueryData(['project', 'p1'], project);
  return qc;
}

function nonAgileProjectClient(): QueryClient {
  const qc = agileProjectClient();
  const agile = qc.getQueryData(['project', 'p1']) as ApiProjectDetail;
  const project: ApiProjectDetail = {
    ...agile,
    board_cadence: 'continuous',
    agile_features: false,
    methodology: 'WATERFALL',
    effective_methodology: 'WATERFALL',
    inherited_methodology: 'WATERFALL',
  };
  qc.setQueryData(['project', 'p1'], project);
  return qc;
}

describe('SprintPrompt', () => {
  it('renders nothing when open=false', () => {
    const { container } = wrap(
      <SprintPrompt
        open={false}
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when projectId is null', () => {
    const { container } = wrap(
      <SprintPrompt
        open
        projectId={null}
        onSelect={vi.fn()}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when project data has not loaded yet (no agile_features)', () => {
    const { container } = wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders the sprint step for an agile project', () => {
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    expect(screen.getByRole('dialog', { name: 'Assign to sprint' })).toBeInTheDocument();
    expect(screen.getByText('Add to sprint?')).toBeInTheDocument();
  });

  it('calls onDismiss when the Later button is clicked', () => {
    const onDismiss = vi.fn();
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={onDismiss}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    fireEvent.click(screen.getByText(/Later/));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('always shows Backlog option for agile projects', () => {
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    expect(screen.getByText('Backlog')).toBeInTheDocument();
  });

  it('advances to points step after sprint selection', () => {
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    fireEvent.click(screen.getByText('Backlog'));
    expect(screen.getByText('Story points?')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: /story points/i })).toBeInTheDocument();
  });

  it('calls onSelect(null, null) when Backlog is picked and Done clicked with no pts', () => {
    const onSelect = vi.fn();
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={onSelect}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    fireEvent.click(screen.getByText('Backlog'));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onSelect).toHaveBeenCalledWith(null, null);
  });

  it('calls onSelect(null, 5) when Backlog is picked and 5 pts entered', () => {
    const onSelect = vi.fn();
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={onSelect}
        onDismiss={vi.fn()}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    fireEvent.click(screen.getByText('Backlog'));
    fireEvent.change(screen.getByRole('spinbutton', { name: /story points/i }), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onSelect).toHaveBeenCalledWith(null, 5);
  });

  it('goes back to sprint step when Esc pressed on points step', () => {
    const onDismiss = vi.fn();
    wrap(
      <SprintPrompt
        open
        projectId="p1"
        onSelect={vi.fn()}
        onDismiss={onDismiss}
        style={POPOVER_STYLE}
        panelRef={panelRef()}
      />,
      agileProjectClient(),
    );
    fireEvent.click(screen.getByText('Backlog'));
    expect(screen.getByText('Story points?')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape', bubbles: true });
    expect(screen.getByText('Add to sprint?')).toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  // ADR-0418 (#1968): the estimate step is decoupled from the agile gate. A
  // non-agile project skips the sprint step and opens directly on story points.
  describe('non-agile project (ADR-0418)', () => {
    it('opens directly on the story-points step, skipping the sprint step', () => {
      wrap(
        <SprintPrompt
          open
          projectId="p1"
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          style={POPOVER_STYLE}
          panelRef={panelRef()}
        />,
        nonAgileProjectClient(),
      );
      expect(screen.getByRole('dialog', { name: 'Story points' })).toBeInTheDocument();
      expect(screen.getByText('Story points?')).toBeInTheDocument();
      expect(screen.queryByText('Add to sprint?')).not.toBeInTheDocument();
    });

    it('calls onSelect(null, 8) when a point estimate is entered and confirmed', () => {
      const onSelect = vi.fn();
      wrap(
        <SprintPrompt
          open
          projectId="p1"
          onSelect={onSelect}
          onDismiss={vi.fn()}
          style={POPOVER_STYLE}
          panelRef={panelRef()}
        />,
        nonAgileProjectClient(),
      );
      fireEvent.change(screen.getByRole('spinbutton', { name: /story points/i }), {
        target: { value: '8' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      // Sprint is always null on a non-agile project — no sprint assignment.
      expect(onSelect).toHaveBeenCalledWith(null, 8);
    });

    it('dismisses (does not step back) when Esc is pressed, since there is no sprint step', () => {
      const onDismiss = vi.fn();
      wrap(
        <SprintPrompt
          open
          projectId="p1"
          onSelect={vi.fn()}
          onDismiss={onDismiss}
          style={POPOVER_STYLE}
          panelRef={panelRef()}
        />,
        nonAgileProjectClient(),
      );
      fireEvent.keyDown(document, { key: 'Escape', bubbles: true });
      expect(onDismiss).toHaveBeenCalled();
    });

    it('labels the Esc hint "skip" rather than "go back"', () => {
      wrap(
        <SprintPrompt
          open
          projectId="p1"
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          style={POPOVER_STYLE}
          panelRef={panelRef()}
        />,
        nonAgileProjectClient(),
      );
      expect(screen.getByText(/Esc to skip/)).toBeInTheDocument();
    });
  });

  describe('portal (#3664)', () => {
    it('renders OUTSIDE the caller subtree, so no clipping ancestor can clip it', () => {
      // The row it opens from renders inside TaskListPanel's `overflow-x-hidden`
      // virtualized scroll wrapper — a 260px panel had no way to escape that
      // clip. jsdom cannot measure the clip itself (the E2E spec asserts the
      // box), but it can assert the property that makes the clip impossible:
      // only leaving the subtree escapes a clipping ancestor.
      const { container } = wrap(
        <SprintPrompt
          open
          projectId="p1"
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          style={POPOVER_STYLE}
          panelRef={panelRef()}
        />,
        agileProjectClient(),
      );
      const panel = screen.getByRole('dialog');
      expect(container.contains(panel)).toBe(false);
    });

    it('renders nothing while unmeasured (style is null), matching the hook contract', () => {
      const { container } = wrap(
        <SprintPrompt
          open
          projectId="p1"
          onSelect={vi.fn()}
          onDismiss={vi.fn()}
          style={null}
          panelRef={panelRef()}
        />,
        agileProjectClient(),
      );
      expect(container.firstChild).toBeNull();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });
});
