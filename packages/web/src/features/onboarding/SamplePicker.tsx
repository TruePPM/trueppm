import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useSamples, type SampleInfo } from '@/hooks/useProgramSeedIo';
import { ChoiceCard } from './ChoiceCard';

/** "3 projects · 88 tasks", or null when the server could not summarize the file. */
export function sampleScale(sample: SampleInfo): string | null {
  if (typeof sample.project_count !== 'number' || typeof sample.task_count !== 'number')
    return null;
  const projects = `${sample.project_count} ${sample.project_count === 1 ? 'project' : 'projects'}`;
  return `${projects} · ${sample.task_count} tasks`;
}

interface Props {
  selectedKey: string | null;
  onSelect: (key: string) => void;
}

/** The bundled samples, with what loading one does to the workspace said before it happens. */
export function SamplePicker({ selectedKey, onSelect }: Props) {
  const { data, isPending, isError, error, refetch } = useSamples();
  if (isError) {
    return (
      <QueryErrorState
        variant="inline"
        message="Couldn't load the samples."
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }
  if (isPending) return <LoadingSkeleton label="Loading samples…" variant="rows" rows={3} />;
  const samples = data.filter((s) => s.available !== false);
  if (samples.length === 0) {
    return (
      <p className="rounded-card border border-dashed border-neutral-border p-6 text-sm text-neutral-text-secondary">
        This install has no sample data. Go back and pick another way to start.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <p className="rounded-card border border-neutral-border bg-neutral-surface-raised p-4 text-sm text-neutral-text-primary">
        Loading a sample adds demo people to this workspace, with their own accounts. Use Remove
        sample on the program when you are done with it.
      </p>
      <fieldset>
        <legend className="sr-only">Sample to load</legend>
        <div className="flex flex-col gap-3">
          {samples.map((s) => (
            <ChoiceCard
              key={s.key}
              group="sample"
              value={s.key}
              checked={selectedKey === s.key}
              onSelect={() => onSelect(s.key)}
            >
              <span className="text-sm font-semibold text-neutral-text-primary">{s.title}</span>
              <span className="text-xs text-neutral-text-secondary">{s.description}</span>
              {sampleScale(s) && (
                <span className="tppm-mono text-xs text-neutral-text-secondary">
                  {sampleScale(s)}
                </span>
              )}
            </ChoiceCard>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
