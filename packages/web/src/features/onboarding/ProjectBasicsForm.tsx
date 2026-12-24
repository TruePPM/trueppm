import { useId } from 'react';
import { useCalendarLibrary } from '@/hooks/useProjectCalendars';
import { useInheritedCalendar } from '@/features/shell/useInheritedCalendar';
import { isUsableStart, type FirstProjectDraft } from './firstProject';

const FIELD =
  'mt-2 h-11 w-full rounded-md border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

type Basics = Pick<FirstProjectDraft, 'name' | 'start' | 'calendar'>;

interface Props {
  value: Basics;
  onChange: (patch: Partial<Basics>) => void;
  /** The workspace refuses a calendar of the project's own, so there is nothing to choose. */
  calendarLocked: boolean;
  disabled: boolean;
}

/** Name, start date and working calendar: the three things a new project needs. */
export function ProjectBasicsForm({ value, onChange, calendarLocked, disabled }: Props) {
  const id = useId();
  const inherited = useInheritedCalendar(null);
  const { data: library } = useCalendarLibrary();
  const badStart = !isUsableStart(value.start);
  return (
    <div className="space-y-6">
      <div>
        <label
          htmlFor={`${id}-name`}
          className="block text-sm font-semibold text-neutral-text-primary"
        >
          Project name
        </label>
        <input
          id={`${id}-name`}
          type="text"
          required
          maxLength={255}
          value={value.name}
          disabled={disabled}
          onChange={(e) => onChange({ name: e.target.value })}
          className={FIELD}
        />
      </div>
      <div>
        <label
          htmlFor={`${id}-start`}
          className="block text-sm font-semibold text-neutral-text-primary"
        >
          Start date
        </label>
        <input
          id={`${id}-start`}
          type="date"
          required
          value={value.start}
          disabled={disabled}
          aria-invalid={badStart || undefined}
          aria-describedby={badStart ? `${id}-start-error` : undefined}
          onChange={(e) => onChange({ start: e.target.value })}
          className={FIELD}
        />
        {badStart && (
          <p id={`${id}-start-error`} className="mt-1 text-xs text-semantic-critical">
            Enter a full date.
          </p>
        )}
      </div>
      <div>
        <label
          htmlFor={`${id}-calendar`}
          className="block text-sm font-semibold text-neutral-text-primary"
        >
          Working calendar
        </label>
        <select
          id={`${id}-calendar`}
          value={value.calendar ?? ''}
          disabled={disabled || calendarLocked}
          aria-describedby={`${id}-calendar-hint`}
          onChange={(e) => onChange({ calendar: e.target.value === '' ? null : e.target.value })}
          className={FIELD}
        >
          <option value="">
            {inherited.loading
              ? 'Loading…'
              : inherited.source === 'system_default'
                ? 'Monday to Friday, no holidays'
                : `${inherited.name} (workspace calendar)`}
          </option>
          {(library ?? [])
            .filter((c) => c.id !== inherited.id)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
        <p id={`${id}-calendar-hint`} className="mt-1 text-xs text-neutral-text-secondary">
          {calendarLocked
            ? 'This workspace sets one calendar for every project.'
            : 'Sets working days and holidays, so it moves the dates.'}
        </p>
      </div>
    </div>
  );
}
