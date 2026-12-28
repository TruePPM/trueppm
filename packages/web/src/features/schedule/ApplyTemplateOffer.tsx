import { useState } from 'react';
import { Button, type ButtonVariant } from '@/components/Button';
import { ApplyTemplateSheet, type ApplyTemplateSheetProps } from './ApplyTemplateSheet';

export interface ApplyTemplateOfferProps {
  /** What the sheet needs. Absent for a reader the server would refuse. */
  templateApply?: Omit<ApplyTemplateSheetProps, 'onClose'>;
  variant?: ButtonVariant;
}

/**
 * The "Apply a template" button and its sheet for the empty states that are not the blank
 * canvas: the phone "No items yet" card and the Agile empty Schedule (#5579).
 *
 * The open flag lives here so it dies with the empty state, for the reason given on
 * `BlankProjectStart`.
 */
export function ApplyTemplateOffer({
  templateApply,
  variant = 'secondary',
}: ApplyTemplateOfferProps) {
  const [open, setOpen] = useState(false);
  if (!templateApply) return null;
  return (
    <>
      <Button variant={variant} className="max-md:min-h-11" onClick={() => setOpen(true)}>
        Apply a template
      </Button>
      {open && <ApplyTemplateSheet {...templateApply} onClose={() => setOpen(false)} />}
    </>
  );
}
