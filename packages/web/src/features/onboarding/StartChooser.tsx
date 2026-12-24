import type { StartWay } from './firstProject';
import { ChoiceCard } from './ChoiceCard';

const WAYS: ReadonlyArray<{ value: StartWay; label: string; detail: string }> = [
  {
    value: 'template',
    label: 'Start from a template',
    detail: 'Pick a ready-made plan and see its dates before you create anything.',
  },
  {
    value: 'sample',
    label: 'Explore with sample data',
    detail: 'Load an example program with work already under way.',
  },
  {
    value: 'import',
    label: 'Import a file',
    detail: 'Bring in an MS Project XML file or a TruePPM export.',
  },
  { value: 'blank', label: 'Start blank', detail: 'Name a project and add tasks yourself.' },
];

/** The first question of the stage: how do you want to begin. */
export function StartChooser({
  way,
  onChange,
}: {
  way: StartWay;
  onChange: (way: StartWay) => void;
}) {
  return (
    <fieldset>
      <legend className="sr-only">How do you want to begin?</legend>
      <div className="flex flex-col gap-3">
        {WAYS.map((w) => (
          <ChoiceCard
            key={w.value}
            group="start-way"
            value={w.value}
            checked={way === w.value}
            onSelect={() => onChange(w.value)}
          >
            <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-neutral-text-primary">
              {w.label}
              {w.value === 'template' && (
                <span className="rounded-chip border border-brand-primary/30 bg-brand-primary/10 px-1.5 py-0.5 text-xs font-medium text-brand-primary">
                  Recommended
                </span>
              )}
            </span>
            <span className="text-xs text-neutral-text-secondary">{w.detail}</span>
          </ChoiceCard>
        ))}
      </div>
    </fieldset>
  );
}
