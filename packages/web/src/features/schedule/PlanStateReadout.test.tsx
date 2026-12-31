/**
 * The Schedule's read-only plan-state readout (#3260).
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HEALTH_REASON_HELP } from '@/features/project/HealthEvidence';
import { expectNoAxeViolations } from '@/test/a11y';
import { authorModeWord } from './authorModeWord';
import { PlanStateReadout, type PlanStateReadoutProps } from './PlanStateReadout';

let stats: { healthBand?: string; healthBandSource?: string; healthReason?: string } | undefined;
vi.mock('@/hooks/useShellStats', () => ({ useShellStats: () => ({ data: stats }) }));

function renderReadout(props: Partial<PlanStateReadoutProps>) {
  return render(
    <MemoryRouter>
      <PlanStateReadout projectId="p1" lifecycle="draft" canAuthor {...props} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  stats = { healthBand: 'at_risk', healthBandSource: 'computed' };
});

describe('PlanStateReadout', () => {
  it('states Draft before commit and links to Overview', () => {
    renderReadout({ baselineName: undefined });
    const link = screen.getByRole('link', { name: 'State · Draft. Open project overview.' });
    expect(link).toHaveTextContent('State · Draft');
    expect(link).toHaveAttribute('href', '/projects/p1/overview');
    expect(link).not.toHaveTextContent('Health');
  });

  it('states health against the baseline after commit', () => {
    renderReadout({ lifecycle: 'active', baselineName: 'Baseline v1' });
    expect(screen.getByRole('link')).toHaveTextContent('Health · At risk vs Baseline v1');
  });

  it('does not say a reported band was measured against the baseline', () => {
    stats = { healthBand: 'critical', healthBandSource: 'reported' };
    renderReadout({ lifecycle: 'active', baselineName: 'Baseline v1' });
    expect(screen.getByRole('link')).toHaveTextContent('Health · Critical (reported)');
    expect(screen.getByRole('link')).not.toHaveTextContent('vs');
  });

  it('shortens the painted text but not the name when compact', () => {
    renderReadout({ lifecycle: 'active', baselineName: 'Baseline v1', compact: true });
    const link = screen.getByRole('link', {
      name: 'Health · At risk vs Baseline v1. Open project overview.',
    });
    expect(link.textContent).toBe('At risk');
  });

  it.each([
    ['a reader without edit rights', { canAuthor: false }],
    ['an unknown lifecycle', { lifecycle: undefined }],
  ])('is absent for %s', (_, props) => {
    const { container } = renderReadout(props);
    expect(container).toBeEmptyDOMElement();
  });

  it('says on hover what is missing when there is no band (#5655)', async () => {
    stats = { healthBand: 'not_computable', healthReason: 'no_commitment' };
    renderReadout({ lifecycle: 'active' });
    await userEvent.setup().hover(screen.getByRole('link'));
    expect(screen.getByRole('tooltip')).toHaveTextContent(HEALTH_REASON_HELP.no_commitment);
  });

  it('keeps the missing-input words off a reported band (#5655)', async () => {
    stats = { healthBand: 'critical', healthBandSource: 'reported', healthReason: 'no_commitment' };
    renderReadout({ lifecycle: 'active' });
    await userEvent.setup().hover(screen.getByRole('link'));
    expect(screen.getByRole('tooltip')).not.toHaveTextContent(HEALTH_REASON_HELP.no_commitment);
  });

  it('claims no health before the server has answered', () => {
    stats = undefined;
    const { container } = renderReadout({ lifecycle: 'active' });
    expect(container).toBeEmptyDOMElement();
  });

  it('names the mode Amend only once the plan is committed', () => {
    expect(authorModeWord('active')).toBe('Amend');
    expect(authorModeWord('draft')).toBe('Author');
    expect(authorModeWord(undefined)).toBe('Author');
  });

  it('has no axe violations', async () => {
    renderReadout({});
    await expectNoAxeViolations();
  });
});
