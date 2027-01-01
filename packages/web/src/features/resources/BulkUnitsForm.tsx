import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { AllocationVerdictSurface } from '@/features/allocation/AllocationVerdictSurface';
import {
  ASSIGNMENTS_ONLY_NOTE,
  checkErrorText,
  notCheckedText,
} from '@/features/allocation/verdictText';
import type { BulkUnitsProject } from '@/api/types';
import {
  bulkUnitsKey,
  bulkUnitsRefusal,
  useBulkUnitsCheck,
  useSaveBulkUnits,
} from '@/hooks/useBulkUnits';
import type { ResourceAssignment } from '@/hooks/useResourceAssignments';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';

/** The server's bound on one request. */
const MAX_SELECTED = 50;

export interface BulkUnitsFormProps {
  resourceId: string;
  personName: string;
  /** Every assignment the reader may change, which "Select all" picks. */
  editable: ResourceAssignment[];
  selected: ResourceAssignment[];
  /** Some listed rows are on projects where the reader may not change them. */
  someReadOnly: boolean;
  onSelect: (ids: string[]) => void;
  onCancel: () => void;
  /** Called with what to say once the save is in. */
  onSaved: (message: string) => void;
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** What the check found, when nothing stops the save. */
function clearText(projects: BulkUnitsProject[], personName: string, pct: number): string {
  const changing = projects.reduce((sum, p) => sum + p.changing, 0);
  if (changing === 0) return `Every selected assignment is already at ${pct}%.`;
  const unjudged = projects.filter((p) => p.fits === null);
  if (unjudged.length === 0) {
    return `${count(changing, 'assignment')} will change. Nothing goes over the ceiling because of it.`;
  }
  return unjudged
    .map((p) => `${p.project_name}: ${notCheckedText(personName, p.not_judged_reasons[0] ?? null)}`)
    .join(' ');
}

/**
 * One allocation for the selected assignments, across projects (#3463).
 *
 * The change is checked before it is saved, with the whole selection counted. Each project
 * whose part goes over the person's ceiling is shown in turn and needs its own reason,
 * because that is where the reason is kept. The save changes every row or none.
 *
 * It shows no score and no total: the figures are the check's own (rule 231).
 */
export function BulkUnitsForm({
  resourceId,
  personName,
  editable,
  selected,
  someReadOnly,
  onSelect,
  onCancel,
  onSaved,
}: BulkUnitsFormProps) {
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState('');
  // Reasons belong to the exact change they were given for.
  const [accepted, setAccepted] = useState<{ key: string; reasons: Record<string, string> }>({
    key: '',
    reasons: {},
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const stepRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => inputRef.current?.focus(), []);

  const pct = /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  const validPct = pct >= 1 && pct <= 200;
  const tooMany = selected.length > MAX_SELECTED;
  const proposal =
    validPct && selected.length > 0 && !tooMany
      ? { resource: resourceId, assignments: selected.map((a) => a.id), units: pct / 100 }
      : null;
  const key = proposal ? JSON.stringify(bulkUnitsKey(proposal)) : '';
  const reasons = accepted.key === key ? accepted.reasons : {};

  const check = useBulkUnitsCheck(proposal);
  const save = useSaveBulkUnits();
  const busy = save.isPending;
  const breaking = (check.projects ?? []).filter((p) => p.fits === false);
  const current = breaking.find((p) => !(p.project in reasons));
  const step = current ? breaking.indexOf(current) + 1 : 0;
  const stepTitle =
    current &&
    current.project_name +
      (breaking.length > 1 ? ` (${step} of ${breaking.length} projects over the ceiling)` : '');
  const nothingToDo = check.projects?.every((p) => p.changing === 0) ?? false;
  const canSave = Boolean(proposal && check.projects) && !current && !nothingToDo && !busy;

  // Accepting one project replaces the panel that held focus with the next project's.
  const currentId = current?.project;
  useEffect(() => {
    // On a phone the next project opens in its own sheet, which has taken the focus.
    if (step > 1 && !document.activeElement?.closest('[aria-modal="true"]')) {
      stepRef.current?.focus();
    }
  }, [step, currentId]);

  function commit(withReasons: Record<string, string>) {
    if (!proposal || busy) return;
    save.mutate(
      { proposal, reasons: withReasons },
      {
        onSuccess: (result) =>
          onSaved(`Saved. ${count(result.changed, 'assignment')} changed to ${pct}%.`),
      },
    );
  }

  function accept(project: string, reason: string) {
    const next = { ...reasons, [project]: reason };
    setAccepted({ key, reasons: next });
    if (breaking.every((p) => p.project in next)) commit(next);
  }

  const projectCount = new Set(selected.map((a) => a.projectId)).size;
  let status = 'Select the assignments to change.';
  if (busy) status = 'Saving…';
  else if (tooMany) status = `Select ${MAX_SELECTED} or fewer. ${selected.length} are selected.`;
  else if (selected.length > 0) {
    status = `${selected.length} selected in ${count(projectCount, 'project')}.`;
    if (check.isChecking) status += ` Checking load for ${personName}…`;
    else if (check.projects && !current) {
      status += ` ${clearText(check.projects, personName, pct)}`;
    }
  }

  // A ceiling refusal is not repeated here: it is the panel below.
  const saveError = save.error && proposal && !bulkUnitsRefusal(save.error) ? save.error : null;

  return (
    <form
      aria-label={`Edit allocations for ${personName}`}
      noValidate
      className="flex flex-col gap-3 rounded-md border border-p1-hairline-strong p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) commit(reasons);
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={inputId} className="text-xs text-neutral-text-secondary">
            New allocation (%)
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="number"
            inputMode="numeric"
            min={1}
            max={200}
            step={5}
            value={value}
            readOnly={busy}
            aria-invalid={(value !== '' && !validPct) || undefined}
            aria-describedby={value !== '' && !validPct ? errorId : undefined}
            onChange={(e) => {
              setValue(e.target.value);
              save.reset();
            }}
            className="h-8 w-20 rounded border border-neutral-border bg-neutral-surface px-2 text-right text-sm tppm-mono max-md:h-11 max-md:text-base [@media(pointer:coarse)]:h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
          />
        </div>
        <Button
          variant="secondary"
          className={PAGE_BUTTON}
          disabled={busy}
          onClick={() => onSelect(editable.map((a) => a.id))}
        >
          Select all {editable.length}
        </Button>
      </div>
      {value !== '' && !validPct && (
        <p id={errorId} className="text-xs text-semantic-critical">
          Enter a whole number from 1 to 200.
        </p>
      )}

      <p role="status" className="text-xs text-neutral-text-secondary">
        {status}
      </p>
      {check.projects && (
        <p className="text-xs text-neutral-text-secondary">{ASSIGNMENTS_ONLY_NOTE}</p>
      )}
      {someReadOnly && (
        <p className="text-xs text-neutral-text-secondary">
          Rows without a checkbox are on projects that are archived or where you don’t have the
          Resource Manager role.
        </p>
      )}

      {check.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 text-sm text-semantic-critical"
        >
          <span>{checkErrorText(check.error)}</span>
          {!isClientRejection(check.error) && (
            <Button variant="secondary" className={PAGE_BUTTON} onClick={check.retry}>
              Check again
            </Button>
          )}
        </div>
      )}
      {saveError && (
        <p role="alert" className="text-sm text-semantic-critical">
          {extractValidationMessage(saveError, 'Couldn’t save. No allocation was changed.')}
        </p>
      )}

      {current?.verdict && (
        <div className="flex flex-col gap-2">
          <p
            ref={stepRef}
            tabIndex={-1}
            className="text-sm font-semibold text-neutral-text-primary focus:outline-none"
          >
            {stepTitle}
          </p>
          <AllocationVerdictSurface
            key={current.project}
            verdict={current.verdict}
            personName={personName}
            change="bulk"
            sheetTitle={stepTitle}
            busy={busy}
            acceptLabel={step < breaking.length ? 'Accept and review next' : undefined}
            onAccept={(reason) => accept(current.project, reason)}
          />
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <Button type="submit" className={PAGE_BUTTON} disabled={!canSave}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
        <Button variant="secondary" className={PAGE_BUTTON} disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
