import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyButton } from './McpConnectPanel';

describe('CopyButton', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows a visible failure when the clipboard rejects the write', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    render(<CopyButton value="secret" label="Copy" accessibleName="Copy token" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy token' }));
    expect(await screen.findByText('Copy failed')).toBeInTheDocument();
  });

  it('shows a visible failure when there is no clipboard (insecure context)', async () => {
    vi.stubGlobal('navigator', {});
    render(<CopyButton value="secret" label="Copy" accessibleName="Copy token" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy token' }));
    expect(await screen.findByText('Copy failed')).toBeInTheDocument();
  });
});
