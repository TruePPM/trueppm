import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceProfileStep } from './WorkspaceProfileStep';

describe('WorkspaceProfileStep', () => {
  it('marks the selected planning style with a check glyph, not color alone', () => {
    render(
      <WorkspaceProfileStep draft={{ name: 'Acme', methodology: 'HYBRID' }} onChange={vi.fn()} />,
    );
    const checks = screen.getAllByTestId('methodology-selected-check');
    expect(checks).toHaveLength(1);
    expect(checks[0]?.closest('label')).toHaveTextContent(/Hybrid/);
    expect(checks[0]).toHaveAttribute('aria-hidden', 'true');
  });
});
