import { useEffect, useRef, type ReactNode } from 'react';
import type { ResourceKind, UsageCeilingUnit } from '@/api/types';
import { isAlwaysOnCalendar, useCalendars } from '@/hooks/useCalendars';
import { ALWAYS_ON, useAllPeople } from '@/hooks/useResources';
import { useAgents } from '@/features/agents/useAgents';
import { FOCUS_RING } from '@/components/page2/classes';
import {
  FIELDS_BY_KIND,
  MAX_TASK_KINDS,
  isBlankRow,
  type ProfileValues,
  type TaskKindRow,
} from './resourceKind';

const INPUT = `min-h-[44px] w-full rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 ${FOCUS_RING}`;

const BUTTON = `min-h-[44px] rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 ${FOCUS_RING}`;

interface Props {
  kind: Exclude<ResourceKind, 'person'>;
  values: ProfileValues;
  onChange: (patch: Partial<ProfileValues>) => void;
  calendarId: string;
  onCalendarChange: (id: string) => void;
  errors: Record<string, string>;
  /** Stored values the caller was not shown: the key was omitted, which is not "none". */
  withheld?: { reviewer: boolean; agent: boolean };
  /** Stored names, so a choice missing from the option list still reads as itself. */
  storedNames?: { reviewer?: string | null; agent?: string | null };
  disabled?: boolean;
}

/** The capacity inputs for a non-human resource; which ones draw follows the kind. */
export function ProfileFields({
  kind,
  values,
  onChange,
  calendarId,
  onCalendarChange,
  errors,
  withheld,
  storedNames,
  disabled,
}: Props) {
  const fields = FIELDS_BY_KIND[kind];
  const calendars = useCalendars();
  const people = useAllPeople();

  return (
    <fieldset disabled={disabled} className="m-0 flex flex-col gap-4 border-0 p-0">
      <legend className="sr-only">Capacity profile</legend>
      {fields.includes('agent') && (
        <Row label="Linked agent" id="profile-agent" error={errors.agent}>
          {withheld?.agent ? (
            <Withheld />
          ) : (
            <AgentSelect
              value={values.agent}
              storedName={storedNames?.agent}
              onChange={(agent) => onChange({ agent })}
            />
          )}
        </Row>
      )}
      <Row
        label="Throughput (units per working day at 100%)"
        id="profile-throughput"
        error={errors.throughput}
      >
        <input
          id="profile-throughput"
          type="number"
          inputMode="decimal"
          min="0.01"
          step="any"
          value={values.throughput}
          onChange={(e) => onChange({ throughput: e.target.value })}
          className={INPUT}
        />
      </Row>
      <Row
        label="Concurrency (tasks in progress at once)"
        id="profile-concurrency"
        error={errors.concurrency ?? errors.max_units}
      >
        <input
          id="profile-concurrency"
          type="number"
          inputMode="numeric"
          min="1"
          max="99"
          step="1"
          value={values.concurrency}
          onChange={(e) => onChange({ concurrency: e.target.value })}
          className={INPUT}
        />
      </Row>
      <Row
        label="Review hours per day (the reviewer’s)"
        id="profile-review-hours"
        error={errors.review_hours_per_day}
      >
        <input
          id="profile-review-hours"
          type="number"
          inputMode="decimal"
          min="0"
          max="24"
          step="any"
          value={values.review_hours_per_day}
          onChange={(e) => onChange({ review_hours_per_day: e.target.value })}
          className={INPUT}
        />
      </Row>
      <Row
        label="Review minutes per unit (0 means no review needed)"
        id="profile-review-minutes"
        error={errors.review_minutes_per_unit}
      >
        <input
          id="profile-review-minutes"
          type="number"
          inputMode="decimal"
          min="0"
          step="any"
          value={values.review_minutes_per_unit}
          onChange={(e) => onChange({ review_minutes_per_unit: e.target.value })}
          className={INPUT}
        />
      </Row>
      <Row label="Reviewer" id="profile-reviewer" error={errors.reviewer}>
        {withheld?.reviewer ? (
          <Withheld />
        ) : (
          <select
            id="profile-reviewer"
            aria-describedby={people.isError ? 'profile-reviewer-hint' : undefined}
            value={values.reviewer}
            onChange={(e) => onChange({ reviewer: e.target.value })}
            className={INPUT}
          >
            <option value="">None</option>
            {values.reviewer && !people.data?.some((p) => p.id === values.reviewer) && (
              <option value={values.reviewer}>{storedNames?.reviewer ?? 'Current reviewer'}</option>
            )}
            {(people.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        {people.isError && (
          <p id="profile-reviewer-hint" className="m-0 text-xs text-p1-text-2">
            Couldn’t load people.
          </p>
        )}
      </Row>
      <TaskKindFields
        rows={values.task_kinds}
        onChange={(task_kinds) => onChange({ task_kinds })}
        errors={errors}
        readOnly={disabled}
      />
      <Row label="Calendar" id="profile-calendar" error={errors.calendar ?? errors.calendar_preset}>
        <select
          id="profile-calendar"
          value={calendarId}
          onChange={(e) => onCalendarChange(e.target.value)}
          className={INPUT}
        >
          <option value="">Workspace default</option>
          {/* Kept while picked: a refetch can list an always-on calendar under another id. */}
          {(calendarId === ALWAYS_ON || !calendars.calendars.some(isAlwaysOnCalendar)) && (
            <option value={ALWAYS_ON}>
              {calendars.calendars.some((c) => c.name === 'Always on')
                ? 'Always on (no days off)'
                : 'Always on'}
            </option>
          )}
          {calendarId &&
            calendarId !== ALWAYS_ON &&
            !calendars.calendars.some((c) => c.id === calendarId) && (
              <option value={calendarId}>Current calendar</option>
            )}
          {calendars.calendars.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </Row>
      {fields.includes('usage_ceiling') && (
        <div className="grid grid-cols-2 gap-2">
          <Row label="Usage ceiling" id="profile-ceiling" error={errors.usage_ceiling}>
            <input
              id="profile-ceiling"
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              value={values.usage_ceiling}
              onChange={(e) => onChange({ usage_ceiling: e.target.value })}
              className={INPUT}
            />
          </Row>
          <Row label="Ceiling unit" id="profile-ceiling-unit" error={errors.usage_ceiling_unit}>
            <select
              id="profile-ceiling-unit"
              value={values.usage_ceiling_unit}
              onChange={(e) =>
                onChange({ usage_ceiling_unit: e.target.value as UsageCeilingUnit | '' })
              }
              className={INPUT}
            >
              <option value="">No ceiling</option>
              <option value="tokens">Tokens</option>
              <option value="iterations">Iterations</option>
              <option value="calls">Calls</option>
            </select>
          </Row>
        </div>
      )}
    </fieldset>
  );
}

let addedRows = 0;

/**
 * The kinds of task with a pace of their own. Blank rows are left out of the request, so a
 * server message on row N belongs to the Nth row that is filled in.
 */
function TaskKindFields({
  rows,
  onChange,
  errors,
  readOnly,
}: {
  rows: readonly TaskKindRow[];
  onChange: (rows: TaskKindRow[]) => void;
  errors: Record<string, string>;
  /** Draws no add or remove control; the fieldset around this already disables the inputs. */
  readOnly?: boolean;
}) {
  const addRef = useRef<HTMLButtonElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const focusNext = useRef<'added' | 'add-button' | null>(null);
  useEffect(() => {
    if (focusNext.current === 'add-button') addRef.current?.focus();
    if (focusNext.current === 'added') {
      groupRef.current?.querySelector<HTMLInputElement>('[data-row]:last-of-type input')?.focus();
    }
    focusNext.current = null;
  }, [rows]);

  const isFull = rows.length >= MAX_TASK_KINDS;
  let sent = -1;
  return (
    <div
      ref={groupRef}
      role="group"
      aria-labelledby="profile-task-kinds"
      aria-describedby="profile-task-kinds-hint"
      className="flex flex-col gap-2"
    >
      <p id="profile-task-kinds" className="m-0 text-xs text-p1-text-2">
        Kinds of task
      </p>
      <p id="profile-task-kinds-hint" className="m-0 text-xs text-p1-text-2">
        For work with a pace of its own. The figures above cover every other kind, and any figure
        left blank here.
      </p>
      {rows.map((row, i) => {
        const at = isBlankRow(row) ? null : `task_kinds.${(sent += 1)}`;
        const patch = (change: Partial<TaskKindRow>) =>
          onChange(rows.map((r) => (r.key === row.key ? { ...r, ...change } : r)));
        const field = (name: 'name' | 'throughput' | 'review_minutes_per_unit') => {
          const id = `profile-task-kind-${i}-${name}`;
          const error = at ? errors[`${at}.${name}`] : undefined;
          return {
            row: { id, error },
            input: {
              id,
              value: row[name],
              onChange: (e: { target: { value: string } }) => patch({ [name]: e.target.value }),
              'aria-invalid': error ? true : undefined,
              'aria-describedby': error ? `${id}-error` : undefined,
              className: INPUT,
            },
          };
        };
        const name = field('name');
        const throughput = field('throughput');
        const minutes = field('review_minutes_per_unit');
        return (
          <div
            key={row.key}
            data-row
            role="group"
            aria-label={`Kind of task ${i + 1}`}
            className="flex flex-col gap-2 rounded-lg border border-p1-hairline p-3"
          >
            <Row label="Name of this kind of task" {...name.row}>
              <input type="text" maxLength={80} {...name.input} />
            </Row>
            <div className="grid grid-cols-2 items-end gap-2">
              <Row label="Units per working day" {...throughput.row}>
                <input
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="any"
                  {...throughput.input}
                />
              </Row>
              <Row label="Minutes of review a unit" {...minutes.row}>
                <input type="number" inputMode="decimal" min="0" step="any" {...minutes.input} />
              </Row>
            </div>
            {!readOnly && (
              <button
                type="button"
                aria-label={`Remove ${row.name.trim() || `kind of task ${i + 1}`}`}
                onClick={() => {
                  focusNext.current = 'add-button';
                  onChange(rows.filter((r) => r.key !== row.key));
                }}
                className={`${BUTTON} self-start`}
              >
                Remove
              </button>
            )}
          </div>
        );
      })}
      {errors.task_kinds && (
        <p role="alert" className="m-0 text-xs text-p1-critical">
          {errors.task_kinds}
        </p>
      )}
      {isFull && <p className="m-0 text-xs text-p1-text-2">{MAX_TASK_KINDS} kinds is the most.</p>}
      {!readOnly && (
        <button
          ref={addRef}
          type="button"
          // not a placeholder (rule 122 scope): disabled only at the limit, which the line above states
          disabled={isFull}
          onClick={() => {
            focusNext.current = 'added';
            addedRows += 1;
            onChange([
              ...rows,
              { key: `new:${addedRows}`, name: '', throughput: '', review_minutes_per_unit: '' },
            ]);
          }}
          className={`${BUTTON} self-start disabled:cursor-not-allowed`}
        >
          + Add a kind of task
        </button>
      )}
    </div>
  );
}

/** Mounted only for an AI agent, so other kinds never ask for the agent list. */
function AgentSelect({
  value,
  storedName,
  onChange,
}: {
  value: string;
  storedName?: string | null;
  onChange: (id: string) => void;
}) {
  const agents = useAgents();
  return (
    <>
      <select
        id="profile-agent"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby="profile-agent-hint"
        className={INPUT}
      >
        <option value="">None</option>
        {value && !agents.data?.agents.some((a) => a.id === value) && (
          <option value={value}>{storedName ?? 'Current agent'}</option>
        )}
        {(agents.data?.agents ?? []).map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <p id="profile-agent-hint" className="m-0 text-xs text-p1-text-2">
        {agents.isError
          ? 'Couldn’t load agents.'
          : 'Its actions appear on the Agents page. The link grants nothing.'}
      </p>
    </>
  );
}

function Withheld() {
  return (
    <p className="m-0 flex min-h-[44px] items-center text-sm text-p1-text-2">Not shown to you</p>
  );
}

function Row({
  label,
  id,
  error,
  children,
}: {
  label: string;
  id: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs text-p1-text-2">
        {label}
      </label>
      {children}
      {error && (
        <p id={`${id}-error`} role="alert" className="m-0 text-xs text-p1-critical">
          {error}
        </p>
      )}
    </div>
  );
}
