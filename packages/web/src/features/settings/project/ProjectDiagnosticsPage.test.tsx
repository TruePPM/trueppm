import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { apiClient } from '@/api/client';
import { ProjectDiagnosticsPage } from './ProjectDiagnosticsPage';

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'abcd1234-0000' }));

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ProjectDiagnosticsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ProjectDiagnosticsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
  });

  it('states what the file contains before the download', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'Export schedule for a bug report' })).toBeVisible();
    expect(screen.getByText(/review the file before you post it publicly/i)).toBeVisible();
  });

  it('downloads and announces the saved file name', async () => {
    vi.spyOn(apiClient, 'get').mockResolvedValue({
      data: new Blob(['{}']),
      headers: { 'content-disposition': 'attachment; filename="trueppm-schedule-abcd1234.json"' },
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Download schedule file' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Downloaded trueppm-schedule-abcd1234.json',
    );
  });

  it('shows a busy message with the wait and lets the user retry', async () => {
    const err = new AxiosError('x', undefined, undefined, undefined, {
      status: 503,
      statusText: '',
      data: new Blob(['{}']),
      headers: { 'retry-after': '7' },
      config: { headers: new AxiosHeaders() },
    });
    vi.spyOn(apiClient, 'get').mockRejectedValue(err);
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Download schedule file' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('engine is busy. Try again in 7 seconds'),
    );
    expect(screen.getByRole('button', { name: 'Download schedule file' })).toBeEnabled();
  });
});
