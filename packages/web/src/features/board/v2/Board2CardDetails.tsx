import { LabelPillRow } from '@/components/LabelPill';
import { OverallocBadge } from '@/components/Overalloc';
import { Avatar, AvatarStack, UnassignedAvatar } from '@/components/page2/Avatar';
import { STATUS_GLYPH } from '@/components/page2/StatusChip';
import { KindTile } from '@/features/resources/KindTile';
import { nameWithKind, tileKind } from '@/features/resources/resourceKind';
import { BOOKINGS_NOT_COUNTED } from '@/features/resource/BookingsNotCounted';
import type { Task } from '@/types';
import { CustomFieldMarks, populatedCardFields } from '../CustomFieldMarks';
import { cardFacts, useBoardCardContext } from './boardCardFacts';

/** Custom fields drawn on the card. The rest are counted here and read in the drawer. */
const CUSTOM_FIELD_CAP = 3;

/**
 * The quiet half of a Comfortable card: facts, epic, labels and custom fields. Everything
 * is static text, because it sits inside the card's one button; opening the card is how a
 * dependency, risk or note is read in full. The card names itself by title and status and
 * is DESCRIBED by this block (`id`), so tabbing across the board does not read it all.
 */
export function Board2CardDetails({ task, id }: { task: Task; id: string }) {
  const ctx = useBoardCardContext();
  const facts = cardFacts(task, ctx);
  const epic = task.parentEpic ? ctx.epicNames.get(task.parentEpic) : undefined;
  const labels = task.labels ?? [];
  const fields = populatedCardFields(ctx.customFields, task.customFields);
  return (
    <span
      id={id}
      aria-hidden="true"
      data-testid="board2-card-details"
      className="flex min-w-0 flex-col gap-1.5 empty:hidden"
    >
      {facts.length > 0 && (
        <span className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-xs text-p1-text-2">
          {facts.map((f) => (
            <span
              key={f.key}
              data-fact={f.key}
              className={`min-w-0 break-words tabular-nums ${f.watch ? 'text-p1-risk-text' : ''}`}
            >
              {f.watch && `${STATUS_GLYPH.risk} `}
              {f.text}
            </span>
          ))}
        </span>
      )}
      {(epic || labels.length > 0) && (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          {epic && (
            <span
              title={`Epic: ${epic}`}
              className="min-w-0 max-w-full truncate rounded-full border border-p1-hairline bg-p1-surface-2 px-1.5 text-xs text-p1-text-2"
            >
              Epic: {epic}
            </span>
          )}
          <LabelPillRow labels={labels} pillMaxWidthClass="max-w-[8rem]" />
        </span>
      )}
      {fields.length > 0 && (
        <span className="block min-w-0 text-xs text-p1-text-2">
          <CustomFieldMarks
            fields={fields.slice(0, CUSTOM_FIELD_CAP).map((f) => f.field)}
            values={task.customFields}
            density="comfortable"
          />
          {fields.length > CUSTOM_FIELD_CAP && `+${fields.length - CUSTOM_FIELD_CAP} more fields`}
        </span>
      )}
    </span>
  );
}

/** A stack entry: a person's face, or the named tile of an agent, machine or crew (rule 471). */
function stackEntry({ name, kind }: Task['assignees'][number]) {
  const tile = tileKind(kind);
  return { name, tile: tile ? { kind: tile, label: nameWithKind(name, kind) } : undefined };
}

/** Who has the card: one name, or up to three marks and a count, with any over-allocation. */
export function Board2CardOwners({ task }: { task: Task }) {
  const over = useBoardCardContext().overalloc.get(task.id);
  const owners = task.assignees;
  const allPeople = !owners.some((o) => tileKind(o.kind));
  const peak = Math.max(0, ...owners.map((p) => over?.get(p.resourceId) ?? 0));
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-p1-text-2">
      {owners.length === 0 ? (
        <>
          <UnassignedAvatar size={22} />
          <span aria-hidden="true">Unassigned</span>
        </>
      ) : owners.length === 1 ? (
        <span className="flex min-w-0 items-center gap-1.5">
          {tileKind(owners[0].kind) ? (
            <KindTile kind={owners[0].kind} size={22} />
          ) : (
            <Avatar name={owners[0].name} size={22} decorative />
          )}
          <span className="truncate" title={owners[0].name}>
            {owners[0].name}
          </span>
        </span>
      ) : (
        <>
          <AvatarStack people={owners.map(stackEntry)} size={22} />
          <span aria-hidden="true">
            {owners.length} {allPeople ? 'people' : 'assignees'}
          </span>
        </>
      )}
      {peak > 0 && (
        <span title={BOOKINGS_NOT_COUNTED}>
          <OverallocBadge
            value={peak === Infinity ? 'No capacity' : `Assigned ${peak.toFixed(1)}× capacity`}
          />
          <span className="sr-only">. {BOOKINGS_NOT_COUNTED}</span>
        </span>
      )}
    </span>
  );
}
