import { useState } from 'react';
import { Button } from '@/components/Button';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { TemplateCardBody, templateCardFields } from '@/features/shell/TemplateCard';
import { useProjectTemplates, type ProjectTemplate } from '@/hooks/useProjectTemplates';
import { ChoiceCard } from './ChoiceCard';

type Origin = NonNullable<ProjectTemplate['origin']>;
type SourceFilter = 'all' | Origin;

const ORIGIN_LABEL: Record<Origin, string> = {
  trueppm: 'TruePPM',
  workspace: 'Workspace',
  program: 'Program',
};

const FILTERS: ReadonlyArray<{ value: SourceFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'trueppm', label: ORIGIN_LABEL.trueppm },
  { value: 'workspace', label: ORIGIN_LABEL.workspace },
  { value: 'program', label: ORIGIN_LABEL.program },
];

const EMPTY: Record<SourceFilter, { title: string; body: string }> = {
  all: { title: 'No templates yet', body: 'Go back and start blank, or load sample data.' },
  trueppm: { title: 'No TruePPM templates here', body: 'This install has none loaded.' },
  workspace: {
    title: 'No workspace templates yet',
    body: 'Once you have a project you like, publish it as a template from its settings.',
  },
  program: {
    title: 'No program templates yet',
    body: 'Templates published inside one program show here.',
  },
};

/** What a preview of this template can say, from the server's own count. */
function rangeLine(template: ProjectTemplate): string | null {
  const ranged = template.counts?.three_point_count;
  if (ranged === undefined) return null;
  if (ranged === 0) return 'Single durations · finish date only';
  return `${ranged} of ${template.task_count} rows with three-point durations · P80 forecast`;
}

interface Props {
  selectedId: string | null;
  onSelect: (template: ProjectTemplate) => void;
}

/** The template list with its source filter. */
export function TemplatePicker({ selectedId, onSelect }: Props) {
  const { data, isPending, isError, error, refetch } = useProjectTemplates();
  const [source, setSource] = useState<SourceFilter>('all');

  if (isError) {
    return (
      <QueryErrorState
        variant="inline"
        message="Couldn't load templates."
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }
  if (isPending) return <LoadingSkeleton label="Loading templates…" variant="rows" rows={3} />;

  const rows = source === 'all' ? data : data.filter((t) => t.origin === source);
  const offerTruePpm =
    source !== 'all' && source !== 'trueppm' && data.some((t) => t.origin === 'trueppm');

  return (
    <div className="flex flex-col gap-4">
      <fieldset>
        <legend className="sr-only">Show templates from</legend>
        <div className="inline-flex flex-wrap gap-1 rounded-control border border-neutral-border bg-neutral-surface p-1">
          {FILTERS.map((f) => (
            <label
              key={f.value}
              className={
                'flex min-h-[44px] cursor-pointer items-center rounded-control px-3 text-sm font-medium focus-within:ring-2 focus-within:ring-brand-primary focus-within:ring-offset-1 ' +
                (source === f.value
                  ? 'bg-sage-500 text-navy-900 dark:bg-sage-400'
                  : 'text-neutral-text-secondary hover:bg-neutral-surface-sunken')
              }
            >
              <input
                type="radio"
                name="template-source"
                value={f.value}
                checked={source === f.value}
                onChange={() => setSource(f.value)}
                className="sr-only"
              />
              {f.label}
            </label>
          ))}
        </div>
      </fieldset>

      {rows.length === 0 ? (
        <div className="rounded-card border border-dashed border-neutral-border p-6">
          <p className="text-sm font-semibold text-neutral-text-primary">{EMPTY[source].title}</p>
          <p className="mt-1 text-sm text-neutral-text-secondary">{EMPTY[source].body}</p>
          {offerTruePpm && (
            <Button
              variant="secondary"
              className="mt-4 min-h-[44px] px-4 text-sm"
              onClick={() => setSource('trueppm')}
            >
              Show TruePPM templates
            </Button>
          )}
        </div>
      ) : (
        <fieldset>
          <legend className="sr-only">Templates</legend>
          <div className="flex flex-col gap-3">
            {rows.map((t) => {
              const range = rangeLine(t);
              return (
                <ChoiceCard
                  key={t.id}
                  group="template"
                  value={t.id}
                  checked={selectedId === t.id}
                  onSelect={() => onSelect(t)}
                >
                  <TemplateCardBody
                    {...templateCardFields(t)}
                    // The chip has to use the filter's words, or "TruePPM" would list
                    // cards labeled "Community".
                    chip={t.origin ? ORIGIN_LABEL[t.origin] : t.provenance}
                    // The version has its own chip below.
                    usageLine={undefined}
                  />
                  <span className="flex flex-wrap items-center gap-2 text-xs text-neutral-text-secondary">
                    <span className="tppm-mono rounded-chip border border-neutral-border px-1.5 py-0.5">
                      v{t.version}
                    </span>
                    {range && <span className="tppm-mono">{range}</span>}
                  </span>
                </ChoiceCard>
              );
            })}
          </div>
        </fieldset>
      )}
    </div>
  );
}
