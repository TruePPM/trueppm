import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FIXTURE_SHELL_STATS } from '@/fixtures/shellStats';
import type { ShellStats } from '@/types';
import { HealthEvidence } from './HealthEvidence';

const role = vi.hoisted(() => ({ current: 300 as number | null }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: role.current, isLoading: false }),
}));
const mutation = vi.hoisted(() => ({
  current: { mutate: vi.fn(), isPending: false, isError: false, data: undefined as unknown },
}));
vi.mock('@/hooks/useReconfirmHealth', () => ({ useReconfirmHealth: () => mutation.current }));

const DERIVATION = {
  basis: 'p80_vs_commitment' as const,
  p80: '2026-06-15',
  commitment_date: '2026-06-12',
  commitment_source: 'project_target' as const,
  delta: 3,
  mc_run_id: 'run-1',
  as_of: '2026-06-10T00:00:00Z',
};
const onSetCommitment = vi.fn();

function show(over: Partial<ShellStats>) {
  return render(
    <HealthEvidence
      projectId="p1"
      onSetCommitment={onSetCommitment}
      stats={{
        ...FIXTURE_SHELL_STATS,
        healthBand: 'at_risk',
        healthBandSource: 'derived',
        bandBasis: 'p80_vs_commitment',
        engineBand: 'at_risk',
        healthReason: null,
        healthReportedAt: null,
        derivation: DERIVATION,
        ...over,
      }}
    />,
  );
}
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000 - 1000).toISOString();

describe('HealthEvidence', () => {
  beforeEach(() => {
    role.current = 300;
    mutation.current = { mutate: vi.fn(), isPending: false, isError: false, data: undefined };
    onSetCommitment.mockReset();
  });

  it('shows the two dates and the server delta behind a derived band', () => {
    show({});
    expect(screen.getByTestId('health-evidence')).toHaveTextContent(
      /P80 Jun 15.*project commitment Jun 12.*: 3 days late/,
    );
  });

  it('offers to change the project commitment, to an Admin, and no other source', () => {
    const { unmount } = show({});
    fireEvent.click(screen.getByRole('button', { name: 'Change commitment' }));
    expect(onSetCommitment).toHaveBeenCalledOnce();
    unmount();

    for (const commitment_source of ['baseline', 'program_target'] as const) {
      const other = show({ derivation: { ...DERIVATION, commitment_source } });
      expect(screen.queryByRole('button')).toBeNull();
      other.unmount();
    }

    role.current = 200;
    show({});
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the note behind a report, and only behind a report', () => {
    const note = { healthReportNote: 'Vendor slipped a week' };
    const { unmount } = show({
      ...note,
      healthBandSource: 'reported',
      healthReportedAt: daysAgo(1),
    });
    expect(screen.getByText('Note: Vendor slipped a week')).toBeInTheDocument();
    unmount();
    show(note);
    expect(screen.queryByText(/Vendor slipped/)).toBeNull();
  });

  it('says why there is no band and offers the commitment to an Admin only', () => {
    const missing = {
      healthBand: 'not_computable',
      engineBand: 'not_computable',
      healthReason: 'no_commitment',
    } as const;
    const { unmount } = show(missing);
    expect(screen.getByText('No commitment date to measure against.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set commitment' }));
    expect(onSetCommitment).toHaveBeenCalledOnce();
    unmount();

    role.current = 200;
    show(missing);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('does not ask for a commitment when the forecast is what is missing', () => {
    show({
      healthBand: 'not_computable',
      engineBand: 'not_computable',
      healthReason: 'no_forecast',
    });
    expect(screen.getByText('No forecast to measure yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set commitment' })).toBeNull();
    // It has one already, and it stays editable without a forecast.
    expect(screen.getByRole('button', { name: 'Change commitment' })).toBeInTheDocument();
  });

  it('puts the engine beside a report, with its age, and asks at 14 days', () => {
    const report = {
      healthBand: 'on_track',
      engineBand: 'critical',
      healthBandSource: 'reported',
    } as const;
    const byBaseline = { derivation: { ...DERIVATION, commitment_source: 'baseline' as const } };
    const { unmount } = show({ ...report, ...byBaseline, healthReportedAt: daysAgo(13) });
    expect(screen.getByText('PM reports On track · engine says Critical')).toBeInTheDocument();
    expect(screen.getByText('Reported 13 days ago')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    unmount();

    show({ ...report, healthReportedAt: daysAgo(14) });
    fireEvent.click(screen.getByRole('button', { name: /Reconfirm/ }));
    expect(mutation.current.mutate).toHaveBeenCalledWith(['p1']);
  });

  it('treats a 200 that refused the project as a failure', () => {
    mutation.current.data = [{ project_id: 'p1', status: 'forbidden', health_reported_at: null }];
    show({ healthBandSource: 'reported', healthReportedAt: null });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't confirm the report");
  });

  it('renders nothing for a server that does not send the basis', () => {
    show({ bandBasis: undefined });
    expect(screen.queryByTestId('health-evidence')).toBeNull();
  });
});
