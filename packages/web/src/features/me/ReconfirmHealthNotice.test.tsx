import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectHealthRow } from '@/hooks/useProjectsHealthSummary';
import { ReconfirmHealthNotice } from './ReconfirmHealthNotice';

const rows = vi.hoisted(() => ({ current: [] as ProjectHealthRow[] }));
vi.mock('@/hooks/useProjectsHealthSummary', () => ({
  useProjectsHealthSummary: () => ({ data: rows.current }),
}));
const mutation = vi.hoisted(() => ({
  current: { mutate: vi.fn(), isPending: false, isError: false, data: undefined as unknown },
}));
vi.mock('@/hooks/useReconfirmHealth', () => ({ useReconfirmHealth: () => mutation.current }));
const announce = vi.hoisted(() => vi.fn());
vi.mock('@/components/emptyStateAnnouncements', () => ({ announcePolite: announce }));

const old = new Date(Date.now() - 20 * 86_400_000 - 1000).toISOString();
const row = (id: string, over: Partial<ProjectHealthRow> = {}): ProjectHealthRow => ({
  id,
  name: `Project ${id}`,
  healthBand: 'at_risk',
  healthBandSource: 'reported',
  healthReportedAt: old,
  canReportHealth: true,
  atRiskCount: 0,
  criticalCount: 0,
  ...over,
});

describe('ReconfirmHealthNotice', () => {
  beforeEach(() => {
    mutation.current = { mutate: vi.fn(), isPending: false, isError: false, data: undefined };
    announce.mockReset();
  });

  it('lists what is being confirmed and sends exactly those ids once', () => {
    rows.current = [
      row('a'),
      row('b', { healthReportedAt: null }),
      row('fresh', { healthReportedAt: new Date().toISOString() }),
      row('derived', { healthBandSource: 'derived', healthReportedAt: null }),
      row('not-mine', { canReportHealth: false }),
    ];
    render(<ReconfirmHealthNotice />);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Project a: At risk. Reported 20 days ago.',
      'Project b: At risk. Report date not recorded.',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconfirm all 2' }));
    expect(mutation.current.mutate).toHaveBeenCalledWith(['a', 'b'], expect.anything());

    const { onSuccess } = mutation.current.mutate.mock.calls[0][1] as {
      onSuccess: (r: { status: string }[]) => void;
    };
    onSuccess([{ status: 'reconfirmed' }, { status: 'archived' }]);
    expect(announce).toHaveBeenCalledWith('1 health report confirmed.');
  });

  it('says so when some were refused', () => {
    rows.current = [row('a')];
    mutation.current.data = [{ project_id: 'a', status: 'archived', health_reported_at: null }];
    render(<ReconfirmHealthNotice />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconfirm report' })).toBeInTheDocument();
  });

  it('renders nothing when no report is old', () => {
    rows.current = [row('a', { healthReportedAt: new Date().toISOString() })];
    const { container } = render(<ReconfirmHealthNotice />);
    expect(container).toBeEmptyDOMElement();
  });
});
