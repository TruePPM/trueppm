import { useState, type ComponentProps } from 'react';
import { BlankProjectCanvas } from './buildMode';
import { ApplyTemplateSheet, type ApplyTemplateSheetProps } from './ApplyTemplateSheet';

export interface BlankProjectStartProps extends Omit<
  ComponentProps<typeof BlankProjectCanvas>,
  'onApplyTemplate'
> {
  /** What the sheet needs. Absent for a reader the server would refuse. */
  templateApply?: Omit<ApplyTemplateSheetProps, 'onClose'>;
}

/**
 * The blank canvas plus the sheet its "Apply a template" option opens (#3423).
 *
 * The open flag lives here rather than on `ScheduleView` so it dies with the canvas.
 * Applying a template is offered on an empty project only (ADR-1720), and a flag held
 * above it would reopen the sheet unasked the next time the project was emptied.
 */
export function BlankProjectStart({ templateApply, ...canvas }: BlankProjectStartProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <BlankProjectCanvas
        {...canvas}
        onApplyTemplate={templateApply ? () => setOpen(true) : undefined}
      />
      {open && templateApply && (
        <ApplyTemplateSheet {...templateApply} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
