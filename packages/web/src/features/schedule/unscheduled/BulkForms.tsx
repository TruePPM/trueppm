import { useId, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import type { ApiSprint, Task } from '@/types';
import {
  LAG_FIELD_LABEL,
  LAG_MAX_DAYS,
  LAG_MIN_DAYS,
  LAG_UNIT_SUFFIX,
  LINK_TYPE_OPTIONS,
  clampLagDays,
  type CanonicalLinkType,
} from '../deps/linkTypes';
import { useDebouncedValue } from '../pickerScope';
import { matchesQuery } from '../ScheduleDependencyPicker';
import { formatShortDate } from '../scheduleUtils';
import type { UnscheduledActions } from './useUnscheduledActions';
import { useLinkDryRun, type LinkAfter } from './useUnscheduled';
import { dryRunResult, taskCount } from './wording';

export type BulkFormKind = 'link' | 'start' | 'sprint';

export interface BulkFormProps {
  kind: BulkFormKind;
  projectId: string;
  taskIds: string[];
  allTasks: Task[];
  sprints: ApiSprint[];
  /** The project's date as the server resolves it. */
  today: string | undefined;
  actions: UnscheduledActions;
  /** `written` is true when the act changed something. */
  onClose: (written: boolean) => void;
  /** Raises Cancel and submit to the 44px touch floor; the desktop popover leaves it off. */
  touch?: boolean;
}

const FIELD =
  'min-h-11 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm ' +
  'text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 ' +
  'focus-visible:ring-brand-primary focus-visible:ring-offset-1';
const MAX_RESULTS = 8;

/** The form behind one bulk act, the same in the desktop popover and the phone sheet. */
export function BulkForm(props: BulkFormProps) {
  if (props.kind === 'link') return <LinkAfterForm {...props} />;
  if (props.kind === 'start') return <SetStartForm {...props} />;
  return <AssignSprintForm {...props} />;
}

function Footer({
  label,
  disabled,
  busy,
  onClose,
  touch,
}: {
  label: string;
  disabled: boolean;
  busy: boolean;
  onClose: (written: boolean) => void;
  touch: boolean | undefined;
}) {
  const height = touch ? 'min-h-11' : undefined;
  return (
    <div className="flex justify-end gap-2 pt-1">
      <Button variant="secondary" size="md" className={height} onClick={() => onClose(false)}>
        Cancel
      </Button>
      <Button
        type="submit"
        variant="primary"
        size="md"
        className={height}
        disabled={disabled || busy}
      >
        {label}
      </Button>
    </div>
  );
}

function LinkAfterForm({ projectId, taskIds, allTasks, actions, onClose, touch }: BulkFormProps) {
  const uid = useId();
  const [query, setQuery] = useState('');
  const [predecessor, setPredecessor] = useState<Task | null>(null);
  const [type, setType] = useState<CanonicalLinkType>('FS');
  const [lagText, setLagText] = useState('0');
  const n = taskIds.length;

  const matches = useMemo(() => {
    const chosen = new Set(taskIds);
    return allTasks.filter(
      (t) =>
        !chosen.has(t.id) &&
        t.status !== 'BACKLOG' &&
        (query.trim() === '' || matchesQuery(t.name, t.wbs, query)),
    );
  }, [allTasks, taskIds, query]);

  const lag = clampLagDays(lagText);
  const link = useMemo<LinkAfter | null>(
    () =>
      predecessor ? { predecessorId: predecessor.id, successorIds: taskIds, type, lag } : null,
    [predecessor, taskIds, type, lag],
  );
  const asked = useDebouncedValue(link, 300);
  const preview = useLinkDryRun(projectId, asked);
  let result = 'Pick the task they follow to see the result.';
  if (link) {
    const answer = preview.data ? dryRunResult(preview.data) : null;
    if (preview.isFetching || asked !== link) result = 'Working out the result…';
    else result = answer ? `Result: ${answer}` : "Result can't be previewed.";
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!link || !predecessor) return;
        // A refusal keeps the form, and what was chosen in it.
        void actions.linkAfter(link, predecessor.name).then((ok) => {
          if (ok) onClose(true);
        });
      }}
    >
      <label htmlFor={`${uid}-q`} className="text-sm font-medium text-neutral-text-primary">
        {n === 1 ? 'It will start after…' : `Each of the ${n} will start after…`}
      </label>
      <input
        id={`${uid}-q`}
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search by name or WBS"
        className={`${FIELD} w-full`}
      />
      <fieldset className="max-h-48 min-h-0 overflow-y-auto rounded-control border border-neutral-border">
        <legend className="sr-only">Predecessor</legend>
        {matches.length === 0 && (
          <p className="px-3 py-2 text-sm text-neutral-text-secondary">No task matches.</p>
        )}
        {matches.slice(0, MAX_RESULTS).map((t) => (
          <label
            key={t.id}
            className="flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm text-neutral-text-primary
              hover:bg-neutral-surface-sunken has-[:checked]:bg-neutral-surface-sunken"
          >
            <input
              type="radio"
              name={`${uid}-pred`}
              checked={predecessor?.id === t.id}
              onChange={() => setPredecessor(t)}
              className="focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            />
            <span className="tppm-mono shrink-0 text-xs text-neutral-text-secondary">{t.wbs}</span>
            <span className="min-w-0 flex-1 truncate" title={t.name}>
              {t.name}
            </span>
            {t.finish && (
              <span className="shrink-0 text-xs text-neutral-text-secondary">
                finishes {formatShortDate(t.finish)}
              </span>
            )}
          </label>
        ))}
      </fieldset>
      {matches.length > MAX_RESULTS && (
        <p className="text-xs text-neutral-text-secondary">
          {matches.length - MAX_RESULTS} more. Type to narrow the list.
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <label className="flex flex-col gap-1 text-xs text-neutral-text-secondary">
          Type
          <select
            value={type}
            onChange={(e) => setType(e.target.value as CanonicalLinkType)}
            className={FIELD}
          >
            {LINK_TYPE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-text-secondary">
          {LAG_FIELD_LABEL}
          <span className="flex items-center gap-1">
            <input
              type="number"
              min={LAG_MIN_DAYS}
              max={LAG_MAX_DAYS}
              value={lagText}
              onChange={(e) => setLagText(e.target.value)}
              className={`${FIELD} tppm-mono w-20`}
            />
            {LAG_UNIT_SUFFIX}
          </span>
        </label>
      </div>
      <p role="status" className="text-sm text-neutral-text-secondary">
        {result}
      </p>
      <Footer
        label={`Add ${n} ${n === 1 ? 'link' : 'links'}`}
        disabled={!link}
        busy={actions.isPending}
        onClose={onClose}
        touch={touch}
      />
    </form>
  );
}

function SetStartForm({ taskIds, today, actions, onClose, touch }: BulkFormProps) {
  const uid = useId();
  const [date, setDate] = useState(today ?? '');
  const past = !!date && !!today && date < today;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (date) {
          void actions.setStart(taskIds, date).then((ok) => {
            if (ok) onClose(true);
          });
        }
      }}
    >
      <label htmlFor={`${uid}-date`} className="text-sm font-medium text-neutral-text-primary">
        Start {taskCount(taskIds.length)} on
      </label>
      <input
        id={`${uid}-date`}
        type="date"
        value={date}
        onChange={(e) => setDate(e.target.value)}
        aria-describedby={past ? `${uid}-past` : undefined}
        className={`${FIELD} tppm-mono w-full`}
      />
      <p
        id={`${uid}-past`}
        role="status"
        className="text-sm text-neutral-text-secondary empty:sr-only"
      >
        {past ? 'This date is in the past. The tasks stay To do.' : ''}
      </p>
      <Footer
        label="Set start"
        disabled={!date}
        busy={actions.isPending}
        onClose={onClose}
        touch={touch}
      />
    </form>
  );
}

function AssignSprintForm({ taskIds, sprints, actions, onClose, touch }: BulkFormProps) {
  const uid = useId();
  const itl = useIterationLabel();
  const open = sprints.filter((s) => s.state === 'ACTIVE' || s.state === 'PLANNED');
  const [chosen, setChosen] = useState<string>('');
  const sprint = open.find((s) => s.id === chosen);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (sprint) {
          void actions.assignSprint(taskIds, sprint).then((ok) => {
            if (ok) onClose(true);
          });
        }
      }}
    >
      <label htmlFor={`${uid}-sprint`} className="text-sm font-medium text-neutral-text-primary">
        Assign {taskCount(taskIds.length)} to
      </label>
      {open.length === 0 ? (
        <p id={`${uid}-sprint`} className="text-sm text-neutral-text-secondary">
          There is no planned or active {itl.lower} yet.
        </p>
      ) : (
        <select
          id={`${uid}-sprint`}
          value={chosen}
          onChange={(e) => setChosen(e.target.value)}
          className={`${FIELD} w-full`}
        >
          <option value="">Choose a {itl.lower}</option>
          {open.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.state === 'ACTIVE' ? 'active' : 'planned'},{' '}
              {formatShortDate(s.start_date)})
            </option>
          ))}
        </select>
      )}
      <p role="status" className="text-sm text-neutral-text-secondary empty:sr-only">
        {sprint?.state === 'ACTIVE'
          ? `${sprint.name} is already running, so this is a request. It joins the ${itl.lower} once accepted.`
          : ''}
      </p>
      <Footer
        label="Assign"
        disabled={!sprint}
        busy={actions.isPending}
        onClose={onClose}
        touch={touch}
      />
    </form>
  );
}
