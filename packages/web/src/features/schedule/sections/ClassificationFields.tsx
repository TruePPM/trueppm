import {
  createContext,
  useContext,
  useId,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import { FieldWriteStatus } from '@/components/FieldWrite';
import { useTaskClassificationState } from '@/hooks/useTaskClassification';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { docsUrl } from '@/lib/docsUrl';
import { sendFieldWrite } from '@/lib/fieldWrites';
import { getActiveDateFormat } from '@/lib/formatUtcDate';
import {
  formatInstantDate,
  getActiveTimeZone,
  resolveUserDatePrefs,
} from '@/lib/formatUserDateTime';
import { ROLE_ADMIN } from '@/lib/roles';
import {
  DELIVERY_MODE_DOC,
  GOVERNANCE_CLASSES,
  GOVERNANCE_HELP,
  TASK_TYPES,
  WORK_MODES,
  governanceLabel,
  modeCountsText,
  rollupLabel,
  taskTypeLabel,
} from '@/lib/taskClassification';
import { useDrawerSectionStore } from '@/stores/drawerSectionStore';
import { useFieldWrite } from '@/stores/fieldWriteStore';
import type { Task } from '@/types';
import { MODE_LABEL, deliveryModeLabel } from '../deliveryModePresentation';

const LABEL_CLASS =
  'block text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2';
const FOCUS_CLASS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';
const SELECT_CLASS = `w-full min-h-11 md:min-h-9 rounded-control border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary ${FOCUS_CLASS}`;
const LINK_CLASS = `inline-flex min-h-11 items-center rounded-chip underline md:min-h-0 ${FOCUS_CLASS}`;

/** Opens the task's history. The drawer switches tabs; the task page scrolls to it. */
const OpenHistoryContext = createContext<(() => void) | null>(null);
export const OpenHistoryProvider = OpenHistoryContext.Provider;

function useOpenHistory(): () => void {
  const fromHost = useContext(OpenHistoryContext);
  const openSection = useDrawerSectionStore((s) => s.setOpen);
  return () => {
    if (fromHost) return fromHost();
    openSection('activity', true);
    const section = document.querySelector<HTMLElement>('[data-section-id="activity"]');
    section?.scrollIntoView({ block: 'start' });
    section?.querySelector('button')?.focus();
  };
}

export interface ClassificationFieldsProps {
  task: Task;
  projectId: string;
  userRole: number | null | undefined;
  /** The server's verdict on whether this caller may edit the task. */
  canEdit: boolean;
}

/**
 * How a task is delivered and which overlay governs it (#3300).
 *
 * Two fields, because they are two axes: a governance word never labels a delivery mode.
 * The person who plans the work edits them here. Everyone else gets them last, folded
 * away and as plain text, so a team member never meets this vocabulary first.
 */
export function ClassificationFields(props: ClassificationFieldsProps) {
  const planner = props.canEdit && (props.userRole ?? 0) >= ROLE_ADMIN;
  // Keyed by task: a disclosure opened on one task does not carry to the next.
  return planner ? (
    <EditableFields {...props} />
  ) : (
    <PlanningDetails key={props.task.id} {...props} />
  );
}

/** "Changed to Gated by Priya N. on Nov 18 · History". Silent when never changed. */
function LastChange({ to, by, at }: { to: string; by: string | null; at: string | null }) {
  const openHistory = useOpenHistory();
  if (!at) return null;
  const date = formatInstantDate(
    at,
    resolveUserDatePrefs(getActiveTimeZone(), getActiveDateFormat()),
  );
  return (
    <p className="mt-1 text-xs text-neutral-text-secondary">
      Changed to {to}
      {by ? ` by ${by}` : ''} on {date} ·{' '}
      <button
        type="button"
        className={LINK_CLASS}
        aria-label="History of this task"
        onClick={openHistory}
      >
        History
      </button>
    </p>
  );
}

function EditableFields({ task, projectId }: ClassificationFieldsProps) {
  const ids = useId();
  const { mutate: updateTask } = useUpdateTask();
  const typeWrite = useFieldWrite(task.id, 'type');
  const modeWrite = useFieldWrite(task.id, 'delivery_mode');
  const governanceWrite = useFieldWrite(task.id, 'governance_class');
  const {
    data: state,
    isError,
    refetch,
  } = useTaskClassificationState(projectId, task.id, {
    version: task.serverVersion,
  });
  const type: string | undefined = typeWrite?.value ?? task.taskType;
  const mode: string | undefined = modeWrite?.value ?? task.deliveryMode;
  const governance: string | undefined = governanceWrite?.value ?? task.governanceClass;
  const isPhase = task.isSummary;
  const counts = state && modeCountsText(state.mode_counts);

  function commit(
    field: 'type' | 'delivery_mode' | 'governance_class',
    label: string,
    value: string,
    display: string,
  ) {
    sendFieldWrite(updateTask, {
      id: task.id,
      projectId,
      [field]: value,
      fieldWrite: { field, label, taskName: task.name, value, display },
    });
  }

  return (
    <div className="space-y-4" data-testid="classification-fields">
      <Field
        id={`${ids}-type`}
        label="Type"
        value={type}
        note={null}
        input={(described) => (
          <select
            id={`${ids}-type`}
            aria-describedby={described}
            value={type}
            onChange={(e) => commit('type', 'Type', e.target.value, taskTypeLabel(e.target.value))}
            className={SELECT_CLASS}
          >
            {TASK_TYPES.map((t) => (
              <option key={t} value={t}>
                {taskTypeLabel(t)}
              </option>
            ))}
            <UnknownOption value={type} known={TASK_TYPES} />
          </select>
        )}
      >
        <FieldWriteStatus write={typeWrite} inputId={`${ids}-type`} className="mt-1" />
      </Field>

      <Field
        id={`${ids}-mode`}
        label={isPhase ? 'Delivery mode (this row)' : 'Delivery mode'}
        value={mode}
        note={state && mode === state.default_delivery_mode ? 'project default' : null}
        input={(described) =>
          task.isMilestone ? (
            // A gate: its mode, its zero duration and its milestone flag are one fact.
            <p id={`${ids}-mode`} className="text-sm text-neutral-text-primary">
              {MODE_LABEL.milestone}
            </p>
          ) : (
            <select
              id={`${ids}-mode`}
              aria-describedby={described}
              value={mode}
              onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                commit(
                  'delivery_mode',
                  'Delivery mode',
                  e.target.value,
                  deliveryModeLabel(e.target.value),
                )
              }
              className={SELECT_CLASS}
            >
              {WORK_MODES.map((m) => (
                <option key={m} value={m}>
                  {MODE_LABEL[m]}
                </option>
              ))}
              <UnknownOption value={mode} known={WORK_MODES} />
            </select>
          )
        }
      >
        <FieldWriteStatus write={modeWrite} inputId={`${ids}-mode`} className="mt-1" />
        {state && mode === state.delivery_mode && (
          <LastChange
            to={deliveryModeLabel(state.delivery_mode)}
            by={state.delivery_mode_changed_by}
            at={state.delivery_mode_changed_at}
          />
        )}
      </Field>

      <div>
        <div className={LABEL_CLASS}>Rolls up as</div>
        {state ? (
          <p className="text-sm text-neutral-text-primary">{rollupLabel(state.rolls_up_as)}</p>
        ) : isError ? (
          <p className="text-xs text-neutral-text-secondary">
            Couldn&rsquo;t load how this rolls up.{' '}
            <button type="button" className={LINK_CLASS} onClick={() => void refetch()}>
              Try again
            </button>
          </p>
        ) : (
          <Skeleton label="how this rolls up" />
        )}
        {isPhase && counts && (
          <p className="mt-1 text-xs text-neutral-text-secondary">Its tasks: {counts}</p>
        )}
      </div>

      <Field
        id={`${ids}-governance`}
        label="Governance"
        value={governance}
        note={
          task.parentGovernanceInherited && task.parentId && !governanceWrite
            ? 'inherited from parent'
            : null
        }
        input={(described) => (
          <select
            id={`${ids}-governance`}
            aria-describedby={described}
            value={governance}
            onChange={(e) =>
              commit(
                'governance_class',
                'Governance',
                e.target.value,
                governanceLabel(e.target.value),
              )
            }
            className={SELECT_CLASS}
          >
            {GOVERNANCE_CLASSES.map((g) => (
              <option key={g} value={g}>
                {governanceLabel(g)}
              </option>
            ))}
            <UnknownOption value={governance} known={GOVERNANCE_CLASSES} />
          </select>
        )}
      >
        <FieldWriteStatus write={governanceWrite} inputId={`${ids}-governance`} className="mt-1" />
        {state && governance === state.governance_class && (
          <LastChange
            to={governanceLabel(state.governance_class)}
            by={state.governance_class_changed_by}
            at={state.governance_class_changed_at}
          />
        )}
      </Field>

      <Help />
    </div>
  );
}

/** One labeled select with its qualifier. A skeleton, never blank, until the task has a value. */
function Field({
  id,
  label,
  value,
  note,
  input,
  children,
}: {
  id: string;
  label: string;
  value: string | undefined;
  note: string | null;
  input: (describedBy: string | undefined) => ReactNode;
  children: ReactNode;
}) {
  const noteId = `${id}-note`;
  return (
    <div>
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      {value === undefined ? (
        <Skeleton label={label.toLowerCase()} />
      ) : (
        <>
          {input(note ? noteId : undefined)}
          {note && (
            <p id={noteId} className="mt-1 text-xs text-neutral-text-secondary">
              · {note}
            </p>
          )}
        </>
      )}
      {children}
    </div>
  );
}

/** Keeps a select honest about a value this client does not know (a newer server). */
function UnknownOption({ value, known }: { value: string | undefined; known: readonly string[] }) {
  if (value === undefined || known.includes(value)) return null;
  return (
    <option value={value} disabled>
      ? Unknown ({value})
    </option>
  );
}

function Skeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={`Loading ${label}`}
      className="h-9 rounded-control bg-neutral-surface-sunken motion-safe:animate-pulse"
    />
  );
}

function Help() {
  return (
    <p className="text-xs text-neutral-text-secondary">
      Delivery mode decides how progress rolls up and how the forecast samples it. {GOVERNANCE_HELP}{' '}
      <a href={docsUrl(DELIVERY_MODE_DOC)} target="_blank" rel="noreferrer" className={LINK_CLASS}>
        How modes work
      </a>
    </p>
  );
}

/** The same facts for someone who does not plan the work. Loads only when opened. */
function PlanningDetails({ task, projectId }: ClassificationFieldsProps) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const { data: state } = useTaskClassificationState(projectId, task.id, {
    version: task.serverVersion,
    enabled: open,
  });
  const { deliveryMode, governanceClass } = task;
  return (
    <div data-testid="planning-details">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen(!open)}
        className={`flex min-h-11 w-full items-center gap-2 rounded-chip text-left text-xs font-semibold uppercase tracking-widest text-neutral-text-secondary ${FOCUS_CLASS}`}
      >
        <span
          aria-hidden="true"
          className={`inline-block w-2 motion-safe:transition-transform ${open ? 'rotate-90' : ''}`}
        >
          ▶
        </span>
        Planning details
        {!open && deliveryMode && governanceClass && (
          <span className="truncate font-normal normal-case tracking-normal">
            · {deliveryModeLabel(deliveryMode)} · {governanceLabel(governanceClass)}
          </span>
        )}
      </button>
      <div id={bodyId} hidden={!open} className="pb-2">
        {open && (
          <>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm text-neutral-text-primary">
              <dt className="text-neutral-text-secondary">Type</dt>
              <dd>{task.taskType ? taskTypeLabel(task.taskType) : 'Loading…'}</dd>
              <dt className="text-neutral-text-secondary">Delivery mode</dt>
              <dd title={deliveryMode}>
                {deliveryMode ? deliveryModeLabel(deliveryMode) : 'Loading…'}
                {state && deliveryMode === state.default_delivery_mode && ' · project default'}
              </dd>
              {state && (
                <>
                  <dt className="text-neutral-text-secondary">Rolls up as</dt>
                  <dd>{rollupLabel(state.rolls_up_as)}</dd>
                </>
              )}
              <dt className="text-neutral-text-secondary">Governance</dt>
              <dd title={governanceClass}>
                {governanceClass ? governanceLabel(governanceClass) : 'Loading…'}
              </dd>
            </dl>
            <div className="mt-2">
              <Help />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
