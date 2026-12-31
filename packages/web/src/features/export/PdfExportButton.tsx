import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { toast } from '@/components/Toast';
import { exportBoardPdf } from '@/features/board/export/exportBoardPdf';

interface Props {
  /** Outcome-named button label, e.g. "Export summary PDF". */
  label: string;
  fileName: string;
  /** Why there is nothing to export; disables the button and becomes its title. */
  disabledReason?: string | null;
  /** The print layout. Mounted off screen only while an export is running. */
  children: ReactNode;
}

/**
 * A button that rasterizes an off-screen print layout to PDF (ADR-0159). Portaled
 * to the body so a scrolling or clipping ancestor cannot crop the snapshot, and
 * unmounted afterwards so the page's text is never duplicated.
 */
export function PdfExportButton({ label, fileName, disabledReason = null, children }: Props) {
  const nodeRef = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    const node = nodeRef.current?.firstElementChild as HTMLElement | null | undefined;
    if (!exporting || !node) return;
    void exportBoardPdf(node, { fileName, keepBlocks: true })
      .catch(() => toast.error("Couldn't generate the PDF — try again."))
      .finally(() => setExporting(false));
  }, [exporting, fileName]);

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => setExporting(true)}
        disabled={exporting || disabledReason != null}
        title={disabledReason ?? undefined}
      >
        {exporting ? 'Exporting…' : label}
      </Button>
      {exporting &&
        createPortal(
          <div
            ref={nodeRef}
            aria-hidden="true"
            className="pointer-events-none fixed left-[-10000px] top-0"
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}
