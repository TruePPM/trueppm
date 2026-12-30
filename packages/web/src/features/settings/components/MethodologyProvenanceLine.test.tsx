import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { expectNoAxeViolations } from '@/test/a11y';
import type { MethodologyProvenance } from '../hooks/useMethodologyProvenance';
import { MethodologyProvenanceLine } from './MethodologyProvenanceLine';

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { timezone: 'UTC', date_format: 'dmy' } }),
}));

type Scope = 'project' | 'program' | 'workspace';

function renderLine(provenance: MethodologyProvenance, scope: Scope = 'project') {
  return render(
    <MethodologyProvenanceLine id="line" scope={scope} value="WATERFALL" provenance={provenance} />,
  );
}

const text = () => document.getElementById('line')?.textContent;
const AT = '2026-08-12T12:00:00Z';

const EVERY_VISIBLE: MethodologyProvenance[] = [
  { status: 'loading' },
  { status: 'failed', retry: vi.fn() },
  { status: 'never', createdAt: AT },
  { status: 'changed', setAt: AT, setBy: 'K. Hair' },
  { status: 'changed', setAt: AT, setBy: null },
];

describe('MethodologyProvenanceLine', () => {
  it('names the person and an absolute date, with the value in bold', () => {
    renderLine({ status: 'changed', setAt: AT, setBy: 'K. Hair' });
    expect(text()).toMatch(/^Set to Waterfall by K\. Hair on .*Aug.*2026$/);
    expect(screen.getByText('Waterfall').tagName).toBe('STRONG');
  });

  it('withholds the name without implying nobody made the change', () => {
    renderLine({ status: 'changed', setAt: AT, setBy: null });
    expect(text()).toMatch(/^Set to Waterfall on .*2026\. Who set it is visible to admins\.$/);
  });

  it('says no choice is recorded for a value that never moved, with the creation date', () => {
    renderLine({ status: 'never', createdAt: '2026-01-14T12:00:00Z' }, 'program');
    expect(text()).toMatch(
      /^Waterfall\. No choice recorded since the program was created on .*Jan.*2026/,
    );
  });

  it('drops only the date when the creation date is not known', () => {
    renderLine({ status: 'never', createdAt: null }, 'workspace');
    expect(text()).toBe(
      'Waterfall. No choice recorded since the workspace was created · applies to new programs and projects',
    );
  });

  it('renders nothing at all when the server does not know', () => {
    const { container } = renderLine({ status: 'unknown' }, 'program');
    expect(container).toBeEmptyDOMElement();
  });

  it('marks loading as busy, with the skeleton hidden and a spoken stand-in', () => {
    renderLine({ status: 'loading' });
    const line = document.getElementById('line');
    expect(line).toHaveAttribute('aria-busy', 'true');
    expect(line?.querySelector('[aria-hidden="true"]')).toBeEmptyDOMElement();
    expect(screen.getByText('Loading who set this')).toHaveClass('sr-only');
    expect(text()).toContain('Waterfall');
  });

  it('keeps the value on a failure and offers one named Retry', () => {
    const retry = vi.fn();
    renderLine({ status: 'failed', retry });
    expect(text()).toBe('Waterfall. Who set it could not be loaded.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading who set the methodology' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it.each(EVERY_VISIBLE)('carries the reach of each scope in state $status', (state) => {
    const program = renderLine(state, 'program');
    expect(text()).toMatch(/applies to new projects only/i);
    program.unmount();
    const workspace = renderLine(state, 'workspace');
    expect(text()).toMatch(/applies to new programs and projects/i);
    workspace.unmount();
    renderLine(state, 'project');
    expect(text()).not.toMatch(/applies to/i);
  });

  it.each(EVERY_VISIBLE)('is a plain statement in state $status', async (state) => {
    const { container } = renderLine(state, 'program');
    expect(
      container.querySelector('a, details, [aria-live], [role="status"], [tabindex]'),
    ).toBeNull();
    expect(text()).not.toMatch(/\b(audit|log|trail|event|history|enterprise|locked)\b/i);
    expect(text()).not.toMatch(/nobody|just the default/i);
    // The date is secondary text, never the fainter tertiary token.
    expect(container.innerHTML).not.toContain('text-neutral-text-tertiary');
    await expectNoAxeViolations(container);
  });
});
