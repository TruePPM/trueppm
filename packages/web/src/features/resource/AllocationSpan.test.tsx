/**
 * Unit tests for AllocationSpan — covers the 'partial' variant's diagonal
 * stripe overlay, which moved off a hardcoded rgba(0,0,0,…) fill onto the
 * mode-aware --allocation-partial-stripe token (issue #1914).
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AllocationSpan } from './AllocationSpan';
import { partialAllocationStripeStyle } from './resourceUtils';
import type { AllocationTask } from './resourceUtils';

function makeTask(overrides: Partial<AllocationTask> = {}): AllocationTask {
  return {
    assignment_id: 'assign-1',
    id: 'task-1',
    name: 'Draft SOW',
    early_start: '2026-04-01',
    early_finish: '2026-04-10',
    scheduled_start: '2026-04-01',
    units: '0.50',
    status: 'IN_PROGRESS',
    ...overrides,
  };
}

function renderSpan(
  variant: 'normal' | 'partial' | 'over' | 'complete',
  overrides: Partial<AllocationTask> = {},
) {
  return render(
    <AllocationSpan
      task={makeTask(overrides)}
      variant={variant}
      leftFraction={0.1}
      widthFraction={0.3}
      containerWidth={600}
      onEdit={vi.fn()}
    />,
  );
}

describe('AllocationSpan — partial-allocation stripe (#1914)', () => {
  it('applies the mode-aware --allocation-partial-stripe token for the partial variant', () => {
    renderSpan('partial');
    const btn = screen.getByRole('button');
    expect(btn.style.backgroundImage).toContain('var(--allocation-partial-stripe)');
    expect(btn.style.backgroundImage).not.toMatch(/rgba\(0,\s*0,\s*0/);
  });

  it('matches the shared partialAllocationStripeStyle("span") helper output', () => {
    renderSpan('partial');
    const btn = screen.getByRole('button');
    expect(btn.style.backgroundImage).toBe(partialAllocationStripeStyle('span').backgroundImage);
  });

  it('does not apply the stripe overlay for the normal variant', () => {
    renderSpan('normal');
    const btn = screen.getByRole('button');
    expect(btn.style.backgroundImage).toBe('');
  });
});

describe('AllocationSpan — SPAN start in tooltip/aria-label (#2677, ADR-0752)', () => {
  it('shows scheduled_start, not the narrowed early_start, for an in-progress task', () => {
    // early_start has narrowed to the remaining-work window; scheduled_start
    // still carries the real span start.
    renderSpan('normal', { early_start: '2026-04-08', scheduled_start: '2026-04-01' });
    const btn = screen.getByRole('button');
    expect(btn.title).toContain('Apr 1, 2026 – Apr 10, 2026');
    expect(btn.getAttribute('aria-label')).toContain('Apr 1, 2026 to Apr 10, 2026');
  });

  it('falls back to early_start when scheduled_start is null', () => {
    renderSpan('normal', { early_start: '2026-04-01', scheduled_start: null });
    const btn = screen.getByRole('button');
    expect(btn.title).toContain('Apr 1, 2026 – Apr 10, 2026');
  });
});

describe('AllocationSpan — dark-safe label on filled variants (#4669)', () => {
  it.each(['normal', 'partial', 'over'] as const)('%s pairs text-white with navy in dark', (v) => {
    renderSpan(v);
    const classes = screen.getByRole('button').className.split(' ');
    expect(classes).toContain('text-white');
    expect(classes).toContain('dark:text-navy-900');
  });
});

describe('AllocationSpan — over-allocation mark (#1235)', () => {
  it('draws the shared glyph on the over variant only', () => {
    const { unmount } = renderSpan('over');
    expect(screen.getByTestId('overalloc-glyph')).toHaveTextContent('▲');
    unmount();
    renderSpan('normal');
    expect(screen.queryByTestId('overalloc-glyph')).toBeNull();
  });
});

describe('AllocationSpan — short bars are never color alone (#1235)', () => {
  function renderShort(variant: 'normal' | 'over', widthFraction: number) {
    return render(
      <AllocationSpan
        task={makeTask()}
        variant={variant}
        leftFraction={0.1}
        widthFraction={widthFraction}
        containerWidth={600}
        onEdit={vi.fn()}
      />,
    );
  }

  // 30px and 3px: both under the 48px label threshold.
  it.each([0.05, 0.005])('keeps the glyph on an over bar at width fraction %f', (fraction) => {
    renderShort('over', fraction);
    const btn = screen.getByRole('button');
    expect(within(btn).getByTestId('overalloc-glyph')).toBeInTheDocument();
    expect(btn).not.toHaveTextContent('Draft SOW');
    // Padding would clip the lone glyph; the 12px floor keeps room for it.
    expect(btn.className.split(' ')).toEqual(expect.arrayContaining(['min-w-3', 'justify-center']));
    expect(btn.className.split(' ')).not.toContain('px-1.5');
  });

  it('draws no glyph on a short normal bar', () => {
    renderShort('normal', 0.05);
    expect(screen.queryByTestId('overalloc-glyph')).toBeNull();
  });
});
