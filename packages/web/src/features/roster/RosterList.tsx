/**
 * The project's Team list: one row per rostered person with their booking on this
 * project, what fills their fullest week, their ceiling and their peak.
 *
 * Two different numbers sit on a row and must not be confused. **"N% available"** is
 * `effectiveMaxUnits`, the person's availability as of today, and says nothing about
 * load. **Ceiling, peak and the shares** come from `/projects/{id}/roster-load/`, where
 * the server measured one week. Neither is ever derived from the other here: a person at
 * 100% available is not "full", and only the server's `over` draws the ▲.
 *
 * A figure the reader may not see arrives null with `reason: "withheld"` and is written
 * as "Withheld". It is never a 0 and never a blank, because both read as "has room".
 */
import { useEffect, useRef, useState } from 'react';
import type { AllocationContribution, RosterLoad, RosterLoadPerson } from '@/api/types';
import type { ProjectResource } from '@/types';
import { AvatarInitials } from '@/components/AvatarInitials';
import { OverallocBadge } from '@/components/Overalloc';
import { SplitBar, type SplitBarShare } from '@/components/page2/SplitBar';
import { Stepper } from '@/components/page2/Stepper';
import { FOCUS_RING } from '@/components/page2/classes';
import { toast } from '@/components/Toast/toast';
import {
  useAllocationCheck,
  useSaveAllocation,
  type AllocationProposal,
} from '@/hooks/useAllocation';
import { fmtUtcRange, fmtUtcShort } from '@/lib/formatUtcDate';
import { BookingEditor, draftDateError, type BookingDraft } from './BookingEditor';
import { SkillChip } from './SkillChip';
import { KindTile } from '@/features/resources/KindTile';
import { NotCosted } from '@/features/resources/NotCosted';
import { tileKind, tasksAtOnce } from '@/features/resources/resourceKind';

/** The most a booking may hold, as `POST /allocations/` bounds it. */
const MAX_SHARE_PCT = 400;

interface RosterListProps {
  items: ProjectResource[];
  /** The roster's bookings and load; undefined while loading or after a failed read. */
  load: RosterLoad | undefined;
  /** True when the load read failed, so rows say so instead of looking unbooked. */
  loadFailed: boolean;
  /** Whether the reader may change bookings here. */
  canBook: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Filter string applied client-side against name and job role. */
  filterQuery: string;
}

/**
 * One column template for the header and the rows, so they cannot drift apart. The table
 * shape needs `xl` and the full width: with the detail panel open the rows stack instead.
 */
const COLUMNS =
  'xl:grid xl:max-w-none xl:grid-cols-[minmax(210px,1.6fr)_168px_minmax(120px,0.8fr)_minmax(170px,1.6fr)_72px_116px] xl:items-center xl:gap-x-3';

export function RosterList({
  items,
  load,
  loadFailed,
  canBook,
  selectedId,
  onSelect,
  filterQuery,
}: RosterListProps) {
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set());
  const q = filterQuery.toLowerCase();
  // A row with an unsaved booking stays, whatever the filter says: dropping it from the
  // list would discard the change without a word.
  const shown = items.filter(
    (pr) =>
      !q ||
      editing.has(pr.id) ||
      pr.resource.name.toLowerCase().includes(q) ||
      pr.resource.jobRole.toLowerCase().includes(q),
  );

  if (shown.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-32 text-sm text-neutral-text-secondary">
        {filterQuery ? 'No matching team members' : 'No one on this project yet'}
      </div>
    );
  }

  const asTable = selectedId === null;
  const people = new Map(load?.people.map((p) => [p.id, p]));

  function markEditing(id: string, isEditing: boolean) {
    setEditing((prev) => {
      if (prev.has(id) === isEditing) return prev;
      const next = new Set(prev);
      if (isEditing) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return (
    <>
      {/* Each cell also carries its own label, so the visual header is hidden from
          assistive technology rather than read twice. */}
      <div
        aria-hidden="true"
        className={`hidden border-b border-neutral-border px-4 py-2 text-xs text-p1-text-2 ${asTable ? COLUMNS : ''}`}
      >
        <span>Resource</span>
        <span>This project</span>
        <span>Dates</span>
        <span>Fullest week</span>
        <span>Ceiling</span>
        <span>Peak</span>
      </div>
      <ul aria-label="Project roster" className="flex flex-col divide-y divide-neutral-border">
        {shown.map((pr) => (
          <RosterRow
            key={pr.id}
            item={pr}
            person={people.get(pr.id)}
            loadFailed={loadFailed}
            span={load ? { start: load.start, end: load.end } : null}
            canBook={canBook}
            isSelected={pr.id === selectedId}
            asTable={asTable}
            onSelect={onSelect}
            onEditingChange={markEditing}
          />
        ))}
      </ul>
    </>
  );
}

interface RosterRowProps {
  item: ProjectResource;
  person: RosterLoadPerson | undefined;
  loadFailed: boolean;
  /** The weeks the load covers, and the dates offered to someone with no booking. */
  span: { start: string; end: string } | null;
  canBook: boolean;
  isSelected: boolean;
  asTable: boolean;
  onSelect: (id: string) => void;
  onEditingChange: (id: string, isEditing: boolean) => void;
}

function RosterRow({
  item,
  person,
  loadFailed,
  span,
  canBook,
  isSelected,
  asTable,
  onSelect,
  onEditingChange,
}: RosterRowProps) {
  const { name } = item.resource;
  const [draft, setDraft] = useState<BookingDraft | null>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const datesRef = useRef<HTMLButtonElement>(null);
  const save = useSaveAllocation();

  const booking = person?.booking ?? null;
  const saved: BookingDraft = {
    share: booking?.share_pct ?? 0,
    start: booking?.start ?? span?.start ?? '',
    end: booking?.end ?? span?.end ?? '',
  };
  const current = draft ?? saved;
  const changed =
    draft !== null &&
    (draft.share !== saved.share ||
      // With nothing booked and nothing to book, other dates are not a change.
      (draft.share > 0 && (draft.start !== saved.start || draft.end !== saved.end)));
  const proposal: AllocationProposal | null =
    changed && !draftDateError(draft)
      ? {
          project: item.projectId,
          resource: item.resourceId,
          share_pct: draft.share,
          start: draft.start,
          end: draft.end,
        }
      : null;
  const check = useAllocationCheck(proposal);

  const isEditing = draft !== null;
  useEffect(() => {
    onEditingChange(item.id, isEditing);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reports transitions only; the callback is new every render
  }, [item.id, isEditing]);

  function change(patch: Partial<BookingDraft>) {
    if (save.isPending) return;
    // An error about the last attempt says nothing about the new one.
    save.reset();
    setDraft({ ...current, ...patch });
    // Taking offered dates removes the button that was pressed; Save is what comes next.
    if (patch.start !== undefined && patch.end !== undefined) saveRef.current?.focus();
  }

  function close() {
    setDraft(null);
    save.reset();
    datesRef.current?.focus();
  }

  function commit(overageReason?: string) {
    if (!proposal || save.isPending) return;
    save.mutate(
      {
        ...proposal,
        ...(overageReason !== undefined && { accept_overage: true, reason: overageReason }),
      },
      {
        onSuccess: () => {
          close();
          toast.success(
            proposal.share_pct === 0
              ? `Removed ${name}'s booking.`
              : `Booked ${name} at ${proposal.share_pct}%.`,
          );
        },
      },
    );
  }

  const label = asTable ? 'text-xs text-p1-text-2 xl:sr-only' : 'text-xs text-p1-text-2';
  const bookable = canBook && person !== undefined;

  return (
    <li
      className={[
        'flex flex-col gap-3 border-l-2 px-4 py-3 xl:py-1',
        isSelected ? 'border-brand-primary bg-brand-primary/5' : 'border-transparent',
      ].join(' ')}
    >
      {/* Stacked, the facts pair up in two columns so a row stays short enough to scan. */}
      <div
        className={`grid min-h-[52px] max-w-2xl grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 ${asTable ? COLUMNS : ''}`}
      >
        <div className={`col-span-2 min-w-0 ${asTable ? 'xl:col-span-1' : ''}`}>
          <PersonButton item={item} isSelected={isSelected} onSelect={onSelect} />
        </div>

        <div className="flex flex-col gap-1">
          {bookable ? (
            <>
              <span aria-hidden="true" className={label}>
                This project
              </span>
              <Stepper
                label={`${name}'s share of this project`}
                hideLabel
                value={current.share}
                max={MAX_SHARE_PCT}
                disabled={save.isPending}
                onChange={(share) => change({ share })}
              />
            </>
          ) : (
            <p className="text-sm text-p1-text-1">
              <span className={label}>This project</span>{' '}
              <BookedShare person={person} loadFailed={loadFailed} />
            </p>
          )}
        </div>

        <div className="flex flex-col items-start gap-1">
          <span aria-hidden="true" className={label}>
            Dates
          </span>
          {bookable ? (
            <button
              ref={datesRef}
              type="button"
              aria-expanded={isEditing}
              aria-label={`${name}'s booking dates: ${datesText(booking)}. Edit`}
              onClick={() => (isEditing ? close() : setDraft(saved))}
              className={`min-h-11 rounded text-left text-sm text-p1-text-1 underline decoration-dotted underline-offset-4 ${FOCUS_RING}`}
            >
              {datesText(booking)}
            </button>
          ) : (
            <span className="text-sm text-p1-text-1">
              {person ? datesText(booking) : <Pending loadFailed={loadFailed} />}
            </span>
          )}
        </div>

        <div className={`col-span-2 flex min-w-0 flex-col gap-1 ${asTable ? 'xl:col-span-1' : ''}`}>
          <span className={label}>Fullest week</span>
          <Shares person={person} loadFailed={loadFailed} />
        </div>

        <p className="flex flex-col gap-1 text-sm text-p1-text-1">
          <span className={label}>Ceiling</span>{' '}
          {person ? (
            <span className="tabular-nums">
              {person.ceiling_pct === null ? 'Withheld' : `${person.ceiling_pct}%`}
            </span>
          ) : (
            <Pending loadFailed={loadFailed} />
          )}
        </p>

        <div className="flex flex-col items-start gap-1 text-sm text-p1-text-1">
          <span className={label}>Peak</span>{' '}
          {person ? <Peak person={person} /> : <Pending loadFailed={loadFailed} />}
        </div>
      </div>

      {tileKind(item.resource.kind) && <NotCosted />}

      {draft && bookable && (
        <BookingEditor
          personName={name}
          draft={draft}
          changed={changed}
          check={check}
          saving={save.isPending}
          saveError={save.error}
          saveRef={saveRef}
          onChange={change}
          onSave={commit}
          onCancel={close}
        />
      )}
    </li>
  );
}

function PersonButton({
  item,
  isSelected,
  onSelect,
}: {
  item: ProjectResource;
  isSelected: boolean;
  onSelect: (id: string) => void;
}) {
  const { name, jobRole, skills } = item.resource;
  const initials = name
    .split(' ')
    .map((w) => w[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
  const topSkills = skills.slice(0, 3);
  const extraCount = skills.length - topSkills.length;
  return (
    <button
      type="button"
      aria-current={isSelected ? 'true' : undefined}
      onClick={() => onSelect(item.id)}
      className={`flex min-h-11 w-full min-w-0 items-center gap-3 rounded text-left hover:bg-neutral-surface-raised ${FOCUS_RING}`}
    >
      {tileKind(item.resource.kind) ? (
        <KindTile kind={item.resource.kind} size={36} />
      ) : (
        <AvatarInitials initials={initials} size="lg" />
      )}
      <span className="flex min-w-0 flex-col">
        <span className="break-words text-sm font-medium text-neutral-text-primary">{name}</span>{' '}
        <span className="flex flex-wrap gap-x-2 text-xs text-neutral-text-secondary">
          {jobRole && <span>{jobRole}</span>}{' '}
          {/* The word is what keeps this from reading as load, so it is on screen. */}
          <span>
            {tileKind(item.resource.kind)
              ? tasksAtOnce(item.effectiveMaxUnits)
              : `${Math.round(item.effectiveMaxUnits * 100)}% available`}
          </span>
        </span>
        {topSkills.length > 0 && (
          <span className="mt-1 flex flex-wrap gap-1">
            {topSkills.map((s) => (
              <SkillChip key={s.id} name={s.skill.name} proficiency={s.proficiency} />
            ))}
            {extraCount > 0 && (
              <span className="self-center text-xs text-neutral-text-secondary">
                +{extraCount} more
              </span>
            )}
          </span>
        )}
      </span>
    </button>
  );
}

function datesText(booking: RosterLoadPerson['booking']): string {
  if (!booking) return 'Not booked';
  if (!booking.start || !booking.end) return 'No dates';
  return fmtUtcRange(booking.start, booking.end);
}

/** A cell with no answer yet, which is neither a zero nor a withheld figure. */
function Pending({ loadFailed }: { loadFailed: boolean }) {
  return <span className="text-p1-text-2">{loadFailed ? 'Not loaded' : 'Loading…'}</span>;
}

function BookedShare({
  person,
  loadFailed,
}: {
  person: RosterLoadPerson | undefined;
  loadFailed: boolean;
}) {
  if (!person) return <Pending loadFailed={loadFailed} />;
  return (
    <span className="tabular-nums">{person.booking ? `${person.booking.share_pct}%` : '—'}</span>
  );
}

const SHARE_LABEL: Record<AllocationContribution['kind'], string> = {
  this_change: 'This project',
  this_project: 'This project',
  other_project: 'Another project',
  other_work: 'Other work',
  time_off: 'Time off',
};

function toShare(line: AllocationContribution): SplitBarShare {
  const isThis = line.kind === 'this_project' || line.kind === 'this_change';
  return {
    label:
      line.kind === 'other_project' && line.project_name
        ? line.project_name
        : SHARE_LABEL[line.kind],
    pct: line.pct,
    tone: isThis ? 'this' : line.kind === 'time_off' ? 'time_off' : 'other',
  };
}

function Shares({
  person,
  loadFailed,
}: {
  person: RosterLoadPerson | undefined;
  loadFailed: boolean;
}) {
  if (!person) {
    return (
      <span className="text-sm">
        <Pending loadFailed={loadFailed} />
      </span>
    );
  }
  if (person.shares.length > 0) return <SplitBar shares={person.shares.map(toShare)} />;
  return (
    <span className="text-sm text-p1-text-2">
      {person.reason === 'withheld' ? 'Load withheld' : 'Nothing booked or assigned'}
    </span>
  );
}

function Peak({ person }: { person: RosterLoadPerson }) {
  const { over, peak_pct: peak, peak_week: week } = person;
  // The server's verdict, never worked out here, takes the percent's place. The
  // over-allocated mark and week stay: that is a second, separate fact.
  const value =
    person.review?.status === 'review_bound'
      ? '◆ review-bound'
      : peak === null
        ? 'Withheld'
        : `${peak}%`;
  return (
    <>
      {over ? <OverallocBadge value={value} /> : <span className="tabular-nums">{value}</span>}{' '}
      {(over || week) && (
        <span className="text-xs text-p1-text-2">
          {over ? 'Over' : ''}
          {over && week ? ', ' : ''}
          {week ? `week of ${fmtUtcShort(week)}` : ''}
        </span>
      )}
    </>
  );
}
