import { describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AllocationVerdict } from '@/api/types';
import { AllocationVerdictPanel } from './AllocationVerdictPanel';

const VISIBLE: AllocationVerdict = {
  fits: false,
  ceiling_pct: 100,
  peak_pct: 130,
  peak_reason: null,
  first_breaking_week: {
    week_start: '2026-03-16',
    load_pct: 130,
    current_load_pct: 70,
    reason: null,
    ceiling_pct: 100,
    contributions: [
      { kind: 'this_change', project_id: 'p1', project_name: 'Omega', pct: 60 },
      { kind: 'other_project', project_id: 'p2', project_name: 'Apollo', pct: 50 },
      { kind: 'time_off', project_id: null, project_name: null, pct: 20 },
    ],
  },
  weeks: [],
  resolutions: {
    shorten: { available: false, start: null, end: null, peak_pct: null, peak_reason: null },
    move: {
      available: true,
      start: '2026-04-06',
      end: '2026-05-03',
      peak_pct: 90,
      peak_reason: null,
    },
    accept: {
      available: true,
      start: '2026-03-02',
      end: '2026-03-29',
      peak_pct: 130,
      peak_reason: null,
    },
  },
  as_of: '2026-03-02T09:00:00Z',
  definitions: {},
};

const HIDDEN: AllocationVerdict = {
  ...VISIBLE,
  peak_pct: null,
  peak_reason: 'withheld',
  first_breaking_week: {
    week_start: '2026-03-16',
    load_pct: null,
    current_load_pct: null,
    reason: 'withheld',
    ceiling_pct: 100,
    contributions: [
      { kind: 'this_change', project_id: 'p1', project_name: 'Omega', pct: 60 },
      { kind: 'other_work', project_id: null, project_name: null, pct: null },
    ],
  },
  resolutions: {
    ...VISIBLE.resolutions!,
    accept: { ...VISIBLE.resolutions!.accept, peak_pct: null, peak_reason: 'withheld' },
  },
};

function renderPanel(props: Partial<ComponentProps<typeof AllocationVerdictPanel>> = {}) {
  return render(
    <AllocationVerdictPanel
      verdict={VISIBLE}
      personName="Aisha"
      change="booking"
      onAccept={vi.fn()}
      onShorten={vi.fn()}
      onMove={vi.fn()}
      {...props}
    />,
  );
}

describe('AllocationVerdictPanel', () => {
  it('renders nothing when the change fits', () => {
    const { container } = renderPanel({
      verdict: { ...VISIBLE, fits: true, first_breaking_week: null, resolutions: null },
    });
    expect(container).toBeEmptyDOMElement();
  });

  it('announces the week, the resulting load, the ceiling and the load without it', () => {
    renderPanel();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Over the ceiling in the week of Mar 16, 2026');
    expect(alert).toHaveTextContent('takes Aisha to 130% against a ceiling of 100%');
    expect(alert).toHaveTextContent('Without it, that week is at 70%');
  });

  it('lists every line that adds up to the week', () => {
    renderPanel();
    const list = screen.getByRole('list', { name: 'What adds up to that week' });
    expect(list).toHaveTextContent('This project, with this booking 60%');
    expect(list).toHaveTextContent('Apollo 50%');
    expect(list).toHaveTextContent('Time off 20%');
  });

  it('writes withheld load as withheld, never as 0', () => {
    const { container } = renderPanel({ verdict: HIDDEN });
    expect(screen.getByRole('alert')).toHaveTextContent('The total is withheld');
    expect(
      screen.getByRole('list', { name: 'What adds up to that week' }),
    ).toHaveTextContent('Other work Withheld');
    expect(container).toHaveTextContent('Peak withheld');
    expect(container.textContent).not.toMatch(/(^|[^\d])0%/);
    expect(container.textContent).not.toContain('null');
  });

  it('offers only a way out the server found, with its peak', () => {
    const onMove = vi.fn();
    renderPanel({ onMove });
    expect(screen.queryByRole('button', { name: 'Use shorter dates' })).toBeNull();
    expect(screen.getByText(/no earlier end fits/)).toBeInTheDocument();
    expect(screen.getByText(/Peak 90%/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use later dates' }));
    expect(onMove).toHaveBeenCalledWith('2026-04-06', '2026-05-03');
  });

  it('leaves dates out for a caller that cannot change them', () => {
    renderPanel({ change: 'assignment', onShorten: undefined, onMove: undefined });
    expect(screen.queryByRole('list', { name: 'Dates that fit' })).toBeNull();
    expect(screen.getByText('This assignment')).toBeInTheDocument();
  });

  it('refuses a blank reason and passes a real one trimmed', () => {
    const onAccept = vi.fn();
    renderPanel({ onAccept });
    const reason = screen.getByRole('textbox');
    const accept = screen.getByRole('button', { name: 'Save over the ceiling' });
    fireEvent.change(reason, { target: { value: '   ' } });
    fireEvent.click(accept);
    expect(onAccept).not.toHaveBeenCalled();
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(reason, { target: { value: ' Covering leave ' } });
    fireEvent.click(accept);
    expect(onAccept).toHaveBeenCalledWith('Covering leave');
  });

  it('is inert while a save is in flight', () => {
    const onAccept = vi.fn();
    renderPanel({ onAccept, busy: true });
    fireEvent.click(screen.getByRole('button', { name: 'Save over the ceiling' }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Use later dates' })).toBeDisabled();
  });
});
