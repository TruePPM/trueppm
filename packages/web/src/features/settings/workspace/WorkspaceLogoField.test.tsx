import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { describe, it, expect, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast';
import { WorkspaceLogoField } from './WorkspaceLogoField';

function renderField(logoUrl: string | null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceLogoField logoUrl={logoUrl} name="Acme Co" />
    </QueryClientProvider>,
  );
}

describe('WorkspaceLogoField', () => {
  it('renders the letter-mark fallback when no logo is set', () => {
    renderField(null);
    expect(screen.getByText('AC')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  });

  // #2198: the destructive "Remove" affordance must use the DEFINED semantic
  // tokens, not the undefined `danger-*` tokens that emit no CSS (Tailwind
  // silently drops an unknown token), which stripped the danger styling entirely.
  it('the Remove button carries the defined semantic-critical danger tokens, not undefined danger-* tokens', () => {
    renderField('https://cdn.example.com/logo.png');
    const remove = screen.getByRole('button', { name: 'Remove' });
    expect(remove.className).toContain('hover:text-semantic-critical');
    expect(remove.className).toContain('hover:bg-semantic-critical-bg');
    expect(remove.className).toContain('focus-visible:ring-semantic-critical');
    // The undefined tokens must be gone — they compile to no CSS.
    expect(remove.className).not.toContain('danger');
  });

  it('the confirm "Yes, remove" button carries the defined semantic-critical danger tokens', () => {
    renderField('https://cdn.example.com/logo.png');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const confirm = screen.getByRole('button', { name: 'Yes, remove' });
    expect(confirm.className).toContain('text-semantic-critical');
    expect(confirm.className).toContain('hover:bg-semantic-critical-bg');
    expect(confirm.className).toContain('focus-visible:ring-semantic-critical');
    expect(confirm.className).not.toContain('danger');
  });

  it.each([
    [{ file: ['This image is incomplete or damaged.'] }, 'This image is incomplete or damaged.'],
    ['<html>Bad Request</html>', 'Could not upload the logo. Please try again.'],
  ])('shows why the server refused an upload', async (data, expected) => {
    const refusal = new AxiosError('Request failed with status code 400');
    refusal.response = { status: 400, data } as AxiosResponse;
    const post = vi.spyOn(apiClient, 'post').mockRejectedValue(refusal);
    const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
    // jsdom decodes no images, so the size pre-check is skipped rather than waited on.
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: undefined }));
    const { container } = renderField(null);
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(error).toHaveBeenCalledWith(expected));
    post.mockRestore();
    error.mockRestore();
    vi.unstubAllGlobals();
  });
});
