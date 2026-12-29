import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import type { ApiSprint, Task } from '@/types';
import { UnscheduledTaskRow } from '../UnscheduledTaskRow';
import { BulkForm, type BulkFormKind } from './BulkForms';
import type { Unscheduled } from './useUnscheduled';
import type { UnscheduledActions } from './useUnscheduledActions';
import { useTraySelection, type TraySelection } from './useTraySelection';
import { PLACEABLE, UNLINKED, dateSpan, drivenBy, engineRunLabel, notComputable } from './wording';

export interface TrayProps {
  id: string;
  projectId: string;
  data: Unscheduled;
  allTasks: Task[];
  byId: ReadonlyMap<string, Task>;
  sprints: ApiSprint[];
  today: string | undefined;
  actions: UnscheduledActions;
  /** False for a viewer: the rows read, and nothing offers to change them. */
  canEdit: boolean;
  /** Linking needs a higher role than dating does. */
  canLink: boolean;
  onDragStart?: (task: Task, x: number, y: number) => void;
}

const HEADER = 'text-xs font-semibold uppercase tracking-[.06em] text-neutral-text-secondary';
const CHECKBOX =
  'h-4 w-4 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

export function RowCheckbox({ task, selection }: { task: Task; selection: TraySelection }) {
  return (
    <label className="-my-1 flex min-h-9 shrink-0 cursor-pointer items-center pr-1">
      <input
        type="checkbox"
        className={CHECKBOX}
        checked={selection.isChecked(task.id)}
        onChange={() => selection.toggle(task.id)}
        aria-label={`Select ${task.name}`}
      />
    </label>
  );
}

/** Where focus goes once an act takes its rows out of the tray. */
interface Return {
  /** Position of the first row acted on. */
  index: number;
  /** Rows in the tray when the act began. */
  total: number;
}

/**
 * An act removes the rows, and with them the control that had focus. Focus then goes to
 * the checkbox of the row now in that place, or to the tray heading.
 */
function useReturnFocus(total: number, pending: MutableRefObject<Return | null>) {
  const sectionRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Every render, not only when the count moves: the popover can close after the rows go.
  useEffect(() => {
    const at = pending.current;
    if (!at || total >= at.total) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    pending.current = null;
    const boxes = sectionRef.current?.querySelectorAll<HTMLElement>(
      '[role="list"] input[type="checkbox"]',
    );
    (boxes?.[Math.min(at.index, boxes.length - 1)] ?? headingRef.current)?.focus();
  });
  // The last row takes the tray with it, so what is left of the strip takes focus.
  useEffect(
    () => () => {
      if (!pending.current) return;
      pending.current = null;
      if (document.activeElement && document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>('[aria-label="Unscheduled tasks"] button')?.focus();
    },
    [pending],
  );
  return { sectionRef, headingRef };
}

function Tray({
  id,
  label,
  heading,
  intro,
  aside,
  columns,
  selection,
  total,
  footer,
  children,
  returnTo,
}: {
  id: string;
  label: string;
  heading: string;
  intro: ReactNode;
  aside?: ReactNode;
  columns: ReactNode;
  selection: TraySelection | null;
  total: number;
  footer: ReactNode;
  children: ReactNode;
  returnTo: MutableRefObject<Return | null>;
}) {
  const { sectionRef, headingRef } = useReturnFocus(total, returnTo);
  return (
    <section
      ref={sectionRef}
      id={id}
      aria-label={label}
      // 330px, giving height back to the plan in a short window (rule 354).
      className="flex h-[330px] min-h-[108px] shrink flex-col border-t border-neutral-border bg-neutral-surface-sunken"
    >
      <div className="flex shrink-0 items-baseline gap-3 px-4 py-2">
        <h3
          ref={headingRef}
          tabIndex={-1}
          className="shrink-0 rounded-control text-sm font-semibold text-neutral-text-primary
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
        >
          {heading}
        </h3>
        <div className="min-w-0 flex-1 text-sm text-neutral-text-secondary">{intro}</div>
        {aside}
      </div>
      <div
        className={`flex shrink-0 items-center gap-3 border-b border-neutral-border px-4 py-1 ${HEADER}`}
      >
        {selection && (
          <label className="flex min-h-8 shrink-0 cursor-pointer items-center pr-1">
            <input
              type="checkbox"
              className={CHECKBOX}
              checked={total > 0 && selection.checked.length === total}
              ref={(el) => {
                if (el) {
                  el.indeterminate =
                    selection.checked.length > 0 && selection.checked.length < total;
                }
              }}
              onChange={selection.toggleAll}
              aria-label="Select every task in this list"
            />
          </label>
        )}
        <span className="w-14 shrink-0">WBS</span>
        <span className="flex-1">Task</span>
        {columns}
      </div>
      <div role="list" aria-label={label} className="min-h-0 flex-1 overflow-y-auto">
        {children}
      </div>
      {footer}
    </section>
  );
}

const FOOTER =
  'flex shrink-0 flex-wrap items-center gap-2 border-t border-neutral-border px-4 py-2 text-sm text-neutral-text-secondary';

/** Tasks the engine can date: check them and accept its dates. */
export function PlaceableTray({ id, data, byId, actions, canEdit, onDragStart }: TrayProps) {
  const rows = useMemo(
    () =>
      data.placeable.flatMap((row) => {
        const task = byId.get(row.id);
        return task ? [{ row, task }] : [];
      }),
    [data.placeable, byId],
  );
  const selection = useTraySelection(useMemo(() => rows.map((r) => r.row.id), [rows]));
  const { formatInstant } = useUserDateFormat();
  const { stale } = data._provenance;
  const blocked = notComputable(data, byId);
  const ready = !stale && blocked === null;
  const run = engineRunLabel(data._provenance.computed_at, formatInstant);
  const returnTo = useRef<Return | null>(null);
  const accept = (ids: string[]) => {
    if (!ready || ids.length === 0) return;
    returnTo.current = {
      index: Math.max(
        0,
        rows.findIndex((r) => ids.includes(r.row.id)),
      ),
      total: rows.length,
    };
    void actions.acceptDates(ids, data._provenance).then((ok) => {
      if (!ok) returnTo.current = null;
    });
  };
  const why = stale ? 'recomputing…' : (blocked ?? undefined);
  const whySuffix = why ? `, ${why}` : '';
  const n = selection.checked.length;

  return (
    <Tray
      id={id}
      label={`${PLACEABLE.word}, unscheduled tasks`}
      heading={`${PLACEABLE.word} · ${data.counts.placeable}`}
      intro={
        blocked ??
        'These are linked to work with dates, so the engine has computed a start. Accept it to commit it as the plan.'
      }
      columns={
        <>
          <span className="min-w-0 flex-1">Driven by</span>
          <span className="w-52 shrink-0">Engine start → finish</span>
          {canEdit && <span className="w-20 shrink-0" />}
        </>
      }
      selection={canEdit ? selection : null}
      total={rows.length}
      returnTo={returnTo}
      footer={
        canEdit && (
          <div className={FOOTER}>
            {n > 0 ? (
              <>
                <span>{n} selected</span>
                <Button
                  variant="primary"
                  size="sm"
                  aria-disabled={!ready || actions.isPending || undefined}
                  onClick={() => accept(selection.checked)}
                >
                  Accept {n} engine {n === 1 ? 'date' : 'dates'}
                </Button>
                <span>{why ?? 'One change, with one Undo.'}</span>
              </>
            ) : (
              <span>Check tasks to accept several at once.</span>
            )}
          </div>
        )
      }
    >
      {rows.map(({ row, task }) => (
        <UnscheduledTaskRow
          key={row.id}
          task={task}
          onDragStart={canEdit ? onDragStart : undefined}
          leading={canEdit && <RowCheckbox task={task} selection={selection} />}
        >
          <span
            className="min-w-0 flex-1 truncate text-xs text-neutral-text-secondary"
            title={drivenBy(row, byId)}
          >
            {drivenBy(row, byId)}
          </span>
          <span className="flex w-52 shrink-0 flex-col py-0.5">
            {ready ? (
              <>
                <span className="tppm-mono text-xs text-neutral-text-primary">{dateSpan(row)}</span>
                <span className="text-xs text-neutral-text-secondary">{run}</span>
              </>
            ) : (
              <span className="text-xs text-neutral-text-secondary">
                {stale ? 'recomputing…' : 'not computable'}
              </span>
            )}
          </span>
          {canEdit && (
            <span className="w-20 shrink-0 text-right">
              <Button
                variant="secondary"
                size="sm"
                aria-disabled={!ready || !row.start || actions.isPending || undefined}
                aria-label={`Accept ${task.name}${whySuffix}`}
                onClick={() => {
                  if (row.start) accept([row.id]);
                }}
              >
                Accept
              </Button>
            </span>
          )}
        </UnscheduledTaskRow>
      ))}
    </Tray>
  );
}

/** Tasks nothing leads to: link them, date them, or hand them to a sprint. */
export function UnlinkedTray({
  id,
  projectId,
  data,
  allTasks,
  byId,
  sprints,
  today,
  actions,
  canEdit,
  canLink,
  onDragStart,
}: TrayProps) {
  const rows = useMemo(
    () => data.unlinked_ids.flatMap((taskId) => byId.get(taskId) ?? []),
    [data.unlinked_ids, byId],
  );
  const selection = useTraySelection(useMemo(() => rows.map((t) => t.id), [rows]));
  const itl = useIterationLabel();
  const successorOnly = useMemo(() => new Set(data.successor_only_ids), [data.successor_only_ids]);
  const [form, setForm] = useState<{
    kind: BulkFormKind;
    ids: string[];
    from: HTMLElement;
    total: number;
    index: number;
  } | null>(null);
  const returnTo = useRef<Return | null>(null);
  const close = useCallback(
    (written: boolean = false) => {
      if (written && form) {
        returnTo.current = {
          // The rows may already be gone by now, so both are as they were on opening.
          index: form.index,
          total: form.total,
        };
      }
      // The opener can be gone: its row leaves the tray when the act lands.
      if (form?.from.isConnected) form.from.focus();
      setForm(null);
    },
    [form],
  );
  const popover = useAnchoredPopover<HTMLElement, HTMLDivElement>({
    open: form !== null,
    width: 420,
    estimatedHeight: form?.kind === 'link' ? 460 : 200,
    onDismiss: () => setForm(null),
  });
  const { triggerRef, popoverRef, reposition } = popover;
  // The submit button disables while the act is out, so focus is seated again (rule 362).
  const trapRef = useFocusTrap<HTMLDivElement>(
    form !== null && popover.popoverStyle !== null,
    undefined,
    actions.isPending,
  );
  useLayoutEffect(() => {
    triggerRef.current = form?.from ?? null;
    if (!form) return;
    reposition();
    popoverRef.current?.querySelector<HTMLElement>('input, select, button')?.focus();
  }, [form, triggerRef, popoverRef, reposition]);

  const open = (kind: BulkFormKind, ids: string[]) => (e: MouseEvent<HTMLElement>) =>
    setForm({
      kind,
      ids,
      from: e.currentTarget,
      total: rows.length,
      index: Math.max(
        0,
        rows.findIndex((t) => ids.includes(t.id)),
      ),
    });
  const titles: Record<BulkFormKind, string> = {
    link: 'Link after a task',
    start: 'Set a start date',
    sprint: `Assign to a ${itl.lower}`,
  };
  const n = selection.checked.length;
  const people = data.counts.unlinked_with_resources;
  const total = data.counts.unlinked;

  return (
    <>
      <Tray
        returnTo={returnTo}
        id={id}
        label={`${UNLINKED.word}, unscheduled tasks`}
        heading={`${UNLINKED.word} · ${total}`}
        intro={
          <>
            {people > 0 && (
              <strong className="font-semibold text-neutral-text-primary">
                {total === 1
                  ? 'This task has people assigned.'
                  : `${people} of these ${total} ${people === 1 ? 'has' : 'have'} people assigned.`}{' '}
                Until placed, their load is counted at the engine&apos;s earliest date, which can be
                the wrong week.{' '}
              </strong>
            )}
            The engine has nothing to place these from. Link each to the work it follows, give it a
            date, or pull it into a {itl.lower}.
          </>
        }
        columns={canEdit && <span className="w-64 shrink-0" />}
        selection={canEdit ? selection : null}
        total={rows.length}
        footer={
          canEdit && (
            <div className={FOOTER}>
              {n > 0 ? (
                <>
                  <span>{n} selected</span>
                  {canLink && (
                    <Button variant="primary" size="sm" onClick={open('link', selection.checked)}>
                      Link {n} after…
                    </Button>
                  )}
                  <Button variant="secondary" size="sm" onClick={open('start', selection.checked)}>
                    Set start for {n}…
                  </Button>
                  <Button variant="secondary" size="sm" onClick={open('sprint', selection.checked)}>
                    Assign {n} to {itl.lower}…
                  </Button>
                  <span>Each is one change, with one Undo.</span>
                </>
              ) : (
                <span>Check tasks to act on several at once.</span>
              )}
            </div>
          )
        }
      >
        {rows.map((task) => (
          <UnscheduledTaskRow
            key={task.id}
            task={task}
            note={
              successorOnly.has(task.id) ? 'has successors only · still needs a start' : undefined
            }
            onDragStart={canEdit ? onDragStart : undefined}
            leading={canEdit && <RowCheckbox task={task} selection={selection} />}
          >
            {canEdit && (
              <span className="flex w-64 shrink-0 justify-end gap-1">
                {canLink && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Link… ${task.name}`}
                    onClick={open('link', [task.id])}
                  >
                    Link…
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Set date ${task.name}`}
                  onClick={open('start', [task.id])}
                >
                  Set date
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${itl.singular}… ${task.name}`}
                  onClick={open('sprint', [task.id])}
                >
                  {itl.singular}…
                </Button>
              </span>
            )}
          </UnscheduledTaskRow>
        ))}
      </Tray>
      {form &&
        popover.popoverStyle &&
        createPortal(
          // Escape is a panel-level key; every control inside is a real one.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div
            ref={(el) => {
              popoverRef.current = el;
              trapRef.current = el;
            }}
            role="dialog"
            aria-modal="true"
            aria-label={titles[form.kind]}
            style={popover.popoverStyle}
            className="z-50 overflow-y-auto rounded-card border border-neutral-border bg-neutral-surface p-4 shadow-pop"
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.stopPropagation();
              close();
            }}
          >
            <BulkForm
              key={`${form.kind}:${form.ids.join()}`}
              kind={form.kind}
              projectId={projectId}
              taskIds={form.ids}
              allTasks={allTasks}
              sprints={sprints}
              today={today}
              actions={actions}
              onClose={close}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
