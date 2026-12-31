import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AllocationVerdict } from '@/api/types';
import { AssignmentCheckNotice } from './AssignmentCheckNotice';
import { ASSIGNMENTS_ONLY_NOTE } from './verdictText';

type Check = NonNullable<Parameters<typeof AssignmentCheckNotice>[0]['check']>;

const verdict = {
  fits: true,
  ceiling_pct: 100,
  peak_pct: 40,
  weeks: [],
  first_breaking_week: null,
  resolutions: null,
} as unknown as AllocationVerdict;

function checkWith(result: unknown): Check {
  return { result, error: null, isChecking: false, retry: vi.fn() } as unknown as Check;
}

describe('AssignmentCheckNotice', () => {
  it('says a "fits" verdict leaves out assignee-only work (#3882)', () => {
    render(
      <AssignmentCheckNotice check={checkWith({ verdict })} personName="Ada" onAccept={vi.fn()} />,
    );
    expect(screen.getByText(/Fits. Peak 40%/)).toBeInTheDocument();
    expect(screen.getByText(ASSIGNMENTS_ONLY_NOTE)).toBeInTheDocument();
  });

  it('says nothing about what was counted when nothing was judged', () => {
    render(
      <AssignmentCheckNotice
        check={checkWith({ verdict: null, not_judged_reason: 'not_counted' })}
        personName="Ada"
        onAccept={vi.fn()}
      />,
    );
    expect(screen.queryByText(ASSIGNMENTS_ONLY_NOTE)).not.toBeInTheDocument();
  });
});
