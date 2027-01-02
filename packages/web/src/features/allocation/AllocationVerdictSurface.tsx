import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { OverallocBadge } from '@/components/Overalloc';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { AllocationVerdictPanel, type AllocationVerdictPanelProps } from './AllocationVerdictPanel';

export interface AllocationVerdictSurfaceProps extends AllocationVerdictPanelProps {
  /**
   * What the sheet is about, when one save can break more than one thing. The caller's own
   * heading is behind the sheet on a phone.
   */
  sheetTitle?: string;
}

/**
 * The verdict panel where the change was made, or in a bottom sheet on a phone.
 *
 * Closing the sheet decides nothing: the change stays held, and a line in its place says
 * so and reopens it.
 */
export function AllocationVerdictSurface({ sheetTitle, ...props }: AllocationVerdictSurfaceProps) {
  const isPhone = useBreakpoint() === 'sm';
  const [open, setOpen] = useState(true);
  const breaks = !props.verdict.fits && props.verdict.first_breaking_week !== null;
  const sheetOpen = isPhone && breaks && open;

  // The sheet can sit on a drawer or dialog that closes on Escape through its own document
  // listener. Capturing at the window gives the key to the topmost layer only.
  useEffect(() => {
    if (!sheetOpen) return undefined;
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [sheetOpen]);

  if (!breaks) return null;
  if (!isPhone) return <AllocationVerdictPanel {...props} />;

  return (
    <>
      <div className="flex flex-wrap items-center gap-3 text-sm text-semantic-critical">
        <span>
          <OverallocBadge variant="glyph" /> Over the ceiling. Not saved.
        </span>
        <Button variant="secondary" className={PAGE_BUTTON} onClick={() => setOpen(true)}>
          Review
        </Button>
      </div>
      {createPortal(
        // Its own layer, so the scrim covers a drawer or full-screen form underneath.
        <div className="relative z-[60]">
          <BottomSheet
            isOpen={open}
            onClose={() => setOpen(false)}
            ariaLabel={`Over the ceiling: ${props.personName}${sheetTitle ? `, ${sheetTitle}` : ''}`}
          >
            <div className="flex flex-col gap-3 p-4">
              {sheetTitle && (
                <p className="m-0 text-sm font-semibold text-p1-text-1">{sheetTitle}</p>
              )}
              <AllocationVerdictPanel {...props} />
              <Button variant="secondary" className={PAGE_BUTTON} onClick={() => setOpen(false)}>
                Back to the change
              </Button>
            </div>
          </BottomSheet>
        </div>,
        document.body,
      )}
    </>
  );
}
