import { useEffect, useId, useRef } from 'react';
import type { ProgramMethodology } from '@/api/types';
import { METHODOLOGY_HINT, METHODOLOGY_OPTIONS } from './onboardingStages';

export interface WorkspaceProfileDraft {
  name: string;
  methodology: ProgramMethodology;
}

interface Props {
  draft: WorkspaceProfileDraft;
  onChange: (next: WorkspaceProfileDraft) => void;
}

/** Stage 1 body: workspace name and planning methodology — the only two profile fields. */
export function WorkspaceProfileStep({ draft, onChange }: Props) {
  const nameId = useId();
  const hintId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  // Default focus on the name field, once, when the step mounts.
  useEffect(() => {
    nameRef.current?.focus();
  }, []);
  return (
    <div className="space-y-8">
      <div>
        <label htmlFor={nameId} className="block text-sm font-semibold text-neutral-text-primary">
          Workspace name
        </label>
        <input
          id={nameId}
          type="text"
          ref={nameRef}
          required
          maxLength={100}
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          className="mt-2 h-11 w-full rounded-md border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        />
      </div>
      <fieldset aria-describedby={hintId}>
        <legend className="text-sm font-semibold text-neutral-text-primary">
          How does your team plan?
        </legend>
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {METHODOLOGY_OPTIONS.map((o) => {
            const selected = draft.methodology === o.value;
            return (
              <label
                key={o.value}
                className={
                  'flex min-h-[44px] cursor-pointer flex-col justify-center rounded-md border px-3 py-2 focus-within:ring-2 focus-within:ring-brand-primary focus-within:ring-offset-1 ' +
                  (selected
                    ? 'border-brand-primary bg-brand-primary/10'
                    : 'border-neutral-border bg-neutral-surface hover:bg-neutral-surface-sunken')
                }
              >
                <input
                  type="radio"
                  name="methodology"
                  value={o.value}
                  checked={selected}
                  onChange={() => onChange({ ...draft, methodology: o.value })}
                  className="sr-only"
                />
                <span className="flex items-center gap-1.5 text-sm font-semibold text-neutral-text-primary">
                  {/* A non-color cue for the selection (web rule 12: never color alone). */}
                  {selected && (
                    <svg
                      aria-hidden="true"
                      data-testid="methodology-selected-check"
                      viewBox="0 0 16 16"
                      className="h-4 w-4 shrink-0 text-brand-primary"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M3 8.5l3 3 7-7" />
                    </svg>
                  )}
                  {o.label}
                </span>
                <span className="text-xs text-neutral-text-secondary">{o.caption}</span>
              </label>
            );
          })}
        </div>
        <p id={hintId} className="mt-2 text-xs text-neutral-text-secondary">
          {METHODOLOGY_HINT}
        </p>
      </fieldset>
    </div>
  );
}
