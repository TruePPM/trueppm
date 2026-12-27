import type { ReactNode } from 'react';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { methodologyLabel } from '@/lib/methodologyLabel';
import type { Methodology } from '@/types';
import type { MethodologyProvenance } from '../hooks/useMethodologyProvenance';

type Scope = 'project' | 'program' | 'workspace';

/**
 * What the setting reaches. The project line has none: the banner above it already
 * compares the project with the scope it inherits from.
 */
const REACH: Record<Scope, string | null> = {
  project: null,
  program: 'applies to new projects only',
  workspace: 'applies to new programs and projects',
};

interface MethodologyProvenanceLineProps {
  /** Id of the sentence, for the control's `aria-describedby`. */
  id: string;
  scope: Scope;
  /**
   * This object's own saved methodology, from the page's own read. Under a workspace lock
   * it can differ from the value in force, and that is the point: it is what the object
   * goes back to if the lock is lifted.
   */
  value: Methodology;
  provenance: MethodologyProvenance;
}

/**
 * The one line under a methodology control saying who set it and when (ADR-1721).
 *
 * A statement, never a control: no link, no expander, and the same sentence whether or not
 * the setting can be edited. Losing the read loses only the origin, never the value.
 */
export function MethodologyProvenanceLine({
  id,
  scope,
  value,
  provenance,
}: MethodologyProvenanceLineProps) {
  const { formatInstantDate } = useUserDateFormat();
  if (provenance.status === 'unknown') return null;

  const label = (
    <strong className="font-semibold text-neutral-text-primary">{methodologyLabel(value)}</strong>
  );
  const date = (iso: string) => (
    <span className="font-mono">{formatInstantDate(iso, 'medium')}</span>
  );
  const reach = REACH[scope];
  // After a clause the reach continues the line; after a full stop it is a sentence.
  const continued = reach && <> · {reach}</>;
  const asSentence = reach && ` ${reach[0].toUpperCase()}${reach.slice(1)}.`;

  let sentence: ReactNode;
  switch (provenance.status) {
    case 'changed':
      sentence = provenance.setBy ? (
        <>
          Set to {label} by {provenance.setBy} on {date(provenance.setAt)}
          {continued}
        </>
      ) : (
        <>
          Set to {label} on {date(provenance.setAt)}. Who changed it is visible to admins.
          {asSentence}
        </>
      );
      break;
    case 'never':
      sentence = (
        <>
          {label} — never configured since this {scope} was created
          {provenance.createdAt && <> on {date(provenance.createdAt)}</>}
          {continued}
        </>
      );
      break;
    case 'loading':
      sentence = (
        <>
          {label}{' '}
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-40 max-w-full rounded bg-neutral-surface-sunken align-middle motion-safe:animate-pulse"
          />
          <span className="sr-only">Loading who set this</span>
          {continued}
        </>
      );
      break;
    case 'failed':
      sentence = (
        <>
          {label}. Who set it could not be loaded.{asSentence}
        </>
      );
  }

  return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-2 text-[11px] text-neutral-text-secondary">
      <p id={id} aria-busy={provenance.status === 'loading' || undefined}>
        {sentence}
      </p>
      {provenance.status === 'failed' && (
        <button
          type="button"
          onClick={provenance.retry}
          aria-label="Retry loading who set the methodology"
          className="rounded font-medium text-neutral-text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          Retry
        </button>
      )}
    </div>
  );
}
