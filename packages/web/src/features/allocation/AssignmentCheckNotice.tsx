import { useEffect, useRef } from 'react';
import { Button } from '@/components/Button';
import { InfoIcon } from '@/components/Icons';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { checkBreaks, type AssignmentCheckState } from '@/hooks/useAllocation';
import { isClientRejection } from '@/lib/apiError';
import { AllocationVerdictSurface } from './AllocationVerdictSurface';
import { ASSIGNMENTS_ONLY_NOTE, checkErrorText, fitsText, notCheckedText } from './verdictText';

export interface AssignmentCheckNoticeProps {
  /** The check on the held change, or undefined when nothing is held. */
  check: AssignmentCheckState | undefined;
  personName: string;
  /** Said while nothing is held, for example what the last save found. */
  idleText?: string;
  onAccept: (reason: string) => void;
  /** Drop the held change. Leave out where the surface has its own Cancel. */
  onCancel?: () => void;
  acceptLabel?: string;
  busy?: boolean;
}

/**
 * What a proposed assignment does to someone's load, said next to the picker before it is
 * saved: checking, fits, not checked and why, failed, or the verdict panel.
 *
 * Mount it before there is anything to say, so the status line's changes are announced.
 */
export function AssignmentCheckNotice({
  check,
  personName,
  idleText = '',
  onAccept,
  onCancel,
  acceptLabel,
  busy = false,
}: AssignmentCheckNoticeProps) {
  const result = check?.result;
  const breaks = checkBreaks(check);

  // A picker is often at the edge of a scrolled drawer or form, so the answer that stops
  // the save would open out of sight.
  const rootRef = useRef<HTMLDivElement>(null);
  const stopped = breaks || Boolean(check?.error);
  useEffect(() => {
    if (stopped) rootRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [stopped]);

  let status = idleText;
  if (busy) status = 'Saving…';
  else if (check?.isChecking) status = `Checking load for ${personName}…`;
  else if (check?.error || breaks) status = '';
  else if (result?.verdict) status = fitsText(result.verdict);
  else if (result) status = notCheckedText(personName, result.not_judged_reason);

  const cancel = onCancel && (
    <Button variant="secondary" className={PAGE_BUTTON} disabled={busy} onClick={onCancel}>
      Cancel
    </Button>
  );

  return (
    <div ref={rootRef} className="flex flex-col gap-2">
      <p role="status" className={status ? 'text-xs text-neutral-text-secondary' : 'sr-only'}>
        {status.startsWith('Load not checked') && (
          <InfoIcon className="mr-1 inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
        )}
        {status}
      </p>
      {result?.verdict && !check?.error && (
        <p className="text-xs text-neutral-text-secondary">{ASSIGNMENTS_ONLY_NOTE}</p>
      )}
      {check?.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 text-sm text-semantic-critical"
        >
          <span>{checkErrorText(check.error)}</span>
          {/* A refusal would be refused again; only a failure is worth repeating. */}
          {!isClientRejection(check.error) && (
            <Button variant="secondary" className={PAGE_BUTTON} onClick={check.retry}>
              Check again
            </Button>
          )}
          {cancel}
        </div>
      )}
      {breaks && result?.verdict && (
        <>
          <AllocationVerdictSurface
            verdict={result.verdict}
            personName={personName}
            change="assignment"
            acceptLabel={acceptLabel}
            busy={busy}
            onAccept={onAccept}
          />
          {cancel && <div>{cancel}</div>}
        </>
      )}
    </div>
  );
}
