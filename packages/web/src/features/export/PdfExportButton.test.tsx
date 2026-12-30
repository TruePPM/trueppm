import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfExportButton } from './PdfExportButton';

const { exportPdf, toastError } = vi.hoisted(() => ({ exportPdf: vi.fn(), toastError: vi.fn() }));
vi.mock('@/features/board/export/exportBoardPdf', () => ({ exportBoardPdf: exportPdf }));
vi.mock('@/components/Toast', () => ({ toast: { error: toastError } }));

const button = () => (
  <PdfExportButton label="Export summary PDF" fileName="a.pdf">
    <div>print me</div>
  </PdfExportButton>
);

describe('PdfExportButton', () => {
  beforeEach(() => vi.clearAllMocks());

  it('mounts the print layout only for the export', async () => {
    exportPdf.mockResolvedValue(undefined);
    render(button());
    expect(screen.queryByText('print me')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Export summary PDF' }));

    await waitFor(() => expect(exportPdf).toHaveBeenCalled());
    expect((exportPdf.mock.calls[0][0] as HTMLElement).textContent).toBe('print me');
    await waitFor(() => expect(screen.queryByText('print me')).toBeNull());
  });

  it('toasts when rasterizing fails and re-enables', async () => {
    exportPdf.mockRejectedValue(new Error('x'));
    render(button());

    fireEvent.click(screen.getByRole('button', { name: 'Export summary PDF' }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Export summary PDF' })).toBeEnabled(),
    );
  });
});
