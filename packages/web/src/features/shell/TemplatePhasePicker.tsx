import { useId, useMemo, useState } from 'react';
import { ChevronRightIcon } from '@/components/Icons';
import { useProjectTemplateOutline } from '@/hooks/useProjectTemplates';

interface TopRow {
  path: string;
  name: string;
  isPhase: boolean;
  below: number;
}

/**
 * Leave whole phases of the chosen template out before applying it (#3087, ADR-1720).
 *
 * Closed by default, because applying the whole template is the ordinary case. Every box
 * starts checked and unchecking one leaves its phase out, so the list always reads as
 * what will be written. The last checked box is disabled: the server refuses an apply
 * that would write nothing.
 *
 * The rows come from the template's own `outline`, read when this is opened. There is no
 * finer choice on purpose. Trimming inside a phase is an edit to make in the project.
 */
export function TemplatePhasePicker({
  templateId,
  templateName,
  excluded,
  onChange,
}: {
  templateId: string;
  templateName: string;
  excluded: readonly string[];
  onChange: (paths: readonly string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  const noteId = useId();
  const { data, isLoading, isError } = useProjectTemplateOutline(templateId, open);

  const rows = useMemo<TopRow[]>(() => {
    const tops: TopRow[] = [];
    for (const row of data ?? []) {
      if (row.depth === 0 && row.wbs_path) {
        tops.push({
          path: row.wbs_path,
          name: row.name,
          isPhase: row.kind === 'phase',
          below: 0,
        });
      } else if (tops.length > 0) {
        tops[tops.length - 1].below += 1;
      }
    }
    return tops;
  }, [data]);

  const canChoose = rows.length > 1 && rows.some((row) => row.isPhase);
  const keptCount = rows.length - excluded.length;

  function toggle(path: string) {
    onChange(excluded.includes(path) ? excluded.filter((p) => p !== path) : [...excluded, path]);
  }

  return (
    <div className="rounded-card border border-neutral-border">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center gap-1.5 rounded-card px-3 text-left text-xs font-medium text-brand-primary
                   hover:bg-neutral-surface-raised
                   focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
        />
        Leave phases out
        <span className="ml-auto font-normal text-neutral-text-secondary">
          {excluded.length > 0 ? `${excluded.length} left out` : 'Applying all of it'}
        </span>
      </button>
      <div id={regionId} hidden={!open} className="px-3 pb-3">
        {open && isLoading && (
          <p role="status" className="text-xs text-neutral-text-secondary">
            Loading phases…
          </p>
        )}
        {open && isError && (
          <p role="status" className="text-xs text-neutral-text-secondary">
            Couldn&rsquo;t load the phases. You can still apply the whole template.
          </p>
        )}
        {open && data && !canChoose && (
          <p role="status" className="text-xs text-neutral-text-secondary">
            This template has no separate phases to leave out.
          </p>
        )}
        {open && data && canChoose && (
          <fieldset aria-describedby={noteId}>
            <legend className="sr-only">Phases of {templateName} to apply</legend>
            <div className="max-h-48 overflow-y-auto">
              {rows.map((row) => {
                const kept = !excluded.includes(row.path);
                return (
                  <label
                    key={row.path}
                    className="flex min-h-11 items-center gap-2 text-xs text-neutral-text-primary"
                  >
                    <input
                      type="checkbox"
                      checked={kept}
                      disabled={kept && keptCount === 1}
                      onChange={() => toggle(row.path)}
                      className="h-4 w-4 shrink-0 rounded border-neutral-border accent-brand-primary
                                 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
                    />
                    <span className="min-w-0 break-words">{row.name}</span>
                    {row.below > 0 && (
                      <span className="ml-auto shrink-0 text-neutral-text-secondary">
                        {row.below} row{row.below === 1 ? '' : 's'} under it
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
            <p id={noteId} className="mt-2 text-xs text-neutral-text-secondary">
              An unchecked phase is not written, with everything under it and every link to it. At
              least one has to stay.
            </p>
          </fieldset>
        )}
      </div>
    </div>
  );
}
