import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  isFullRetro,
  useSaveSprintRetro,
  useSprintRetro,
  useSprintRetroPrior,
  useUpdateRetroVisibility,
  usePromoteRetroActionItem,
  type SprintRetroActionItem,
  type SprintRetroActionItemInput,
  type SprintRetroPayload,
} from '@/hooks/useSprints';
import {
  useRetroBoard,
  useCreateBoardItem,
  useUpdateBoardItem,
  useDeleteBoardItem,
  useConvertStickyToAction,
  type RetroBoardColumnKey,
} from '@/hooks/useRetroBoard';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { UNDO_WINDOW_MS } from '@/components/Toast/toastStore';
import { usePausableAutoDismiss } from '@/components/Toast/usePausableAutoDismiss';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { PriorRetroSection } from './PriorRetroSection';
import { RetroSummaryCard } from './RetroSummaryCard';
import { RetroBoardHeader } from './RetroBoardHeader';
import { RetroColumns } from './RetroColumns';
import { RetroActionItems, type DraftActionItem } from './RetroActionItems';
import { RetroNotes } from './RetroNotes';
import { TeamHealthPulse } from './TeamHealthPulse';
import type { PendingSticky } from './RetroColumn';

interface Props {
  sprintId: string;
  /** True when the sprint is COMPLETED — switches copy to read-only emphasis. */
  isClosed: boolean;
  /** When the requesting user can change visibility (retro author or Project ADMIN+). */
  canEditVisibility?: boolean;
  /** Sprint lifecycle state, when available, to gate the board read-only / not-yet-open. */
  sprintState?: 'PLANNED' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
}

let tempCounter = 0;
function nextTempId(): string {
  tempCounter += 1;
  return `temp-${Date.now()}-${tempCounter}`;
}

// Pending-list state updaters, hoisted to module scope so the mutation callbacks
// below stay flat (they call these rather than nesting a `setPending((cur) => …)`
// arrow inside each onSuccess/onError).
const dropPending = (tempId: string) => (cur: PendingSticky[]) =>
  cur.filter((p) => p.tempId !== tempId);
const setPendingFailed =
  (tempId: string, failed: boolean) => (cur: PendingSticky[]) =>
    cur.map((p) => (p.tempId === tempId ? { ...p, failed } : p));

/** A one-time amber toast shown when a peer's edit superseded a local in-flight edit. */
interface ReconcileToast {
  id: string;
  author: string;
  /** The local text that was replaced — re-PATCHed if the user hits Undo. */
  localText: string;
  itemId: string;
}

/**
 * The live multi-writer retro surface (#851 / ADR-0117).
 *
 * Composes the sticky board (multi-writer), the existing single-author action
 * items (with the #858 Promote button, preserved unchanged), the notes
 * facilitator field, and the team-health pulse. Below the retro's visibility
 * threshold it falls back to the counts-only summary card (psych-safety, same
 * as the original RetroPanel). Owns the optimistic-create pending list, the
 * LWW reconcile toast, and the single-author notes/actions save.
 */
export function RetroBoardSurface({
  sprintId,
  isClosed,
  canEditVisibility = false,
  sprintState,
}: Props) {
  const itl = useIterationLabel();
  const retroQuery = useSprintRetro(sprintId);
  const priorQuery = useSprintRetroPrior(sprintId);
  const board = useRetroBoard(sprintId);

  const createItem = useCreateBoardItem(sprintId);
  const updateItem = useUpdateBoardItem(sprintId);
  const deleteItem = useDeleteBoardItem(sprintId);
  const convert = useConvertStickyToAction(sprintId);

  const save = useSaveSprintRetro(sprintId);
  const updateVisibility = useUpdateRetroVisibility(sprintId);
  const promote = usePromoteRetroActionItem(sprintId);

  const wsState = useWsConnectionStore((s) => s.state);
  const offline = wsState === 'stale' || wsState === 'failed';

  // Lifecycle gating (ADR-0117 §6): writable when ACTIVE or COMPLETED; CANCELLED
  // locks the board read-only; PLANNED shows a "not yet open" message. When the
  // sprint state isn't passed, fall back to the isClosed prop (COMPLETED ⇒
  // editable) so the board stays usable.
  const lifecycle: NonNullable<Props['sprintState']> =
    sprintState ?? (isClosed ? 'COMPLETED' : 'ACTIVE');
  const cancelled = lifecycle === 'CANCELLED';
  const planned = lifecycle === 'PLANNED';
  const boardReadOnly = cancelled || planned;

  // --- Optimistic pending creates (not yet confirmed by the server) ---
  const [pending, setPending] = useState<PendingSticky[]>([]);

  // --- Remote-add tracking for the enter animation + SR announcement ---
  // We diff the server item ids across renders; any id that appears without a
  // matching local create is "remote".
  const knownIdsRef = useRef<Set<string>>(new Set());
  const localCreatedIdsRef = useRef<Set<string>>(new Set());
  const [remoteIds, setRemoteIds] = useState<Set<string>>(new Set());

  const serverItems = useMemo(() => board.data?.items ?? [], [board.data]);

  useEffect(() => {
    const next = new Set<string>();
    const fresh = new Set(remoteIds);
    for (const it of serverItems) {
      if (!knownIdsRef.current.has(it.id)) {
        // New id this render. If we created it locally it's not remote.
        if (!localCreatedIdsRef.current.has(it.id)) {
          fresh.add(it.id);
        }
      }
      next.add(it.id);
    }
    knownIdsRef.current = next;
    // Drop remote flags for ids that are gone (deleted) to keep the set bounded.
    for (const id of fresh) {
      if (!next.has(id)) fresh.delete(id);
    }
    setRemoteIds(fresh);
    // serverItems identity changes only when the board cache changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverItems]);

  // --- LWW reconcile toast: a peer's edit superseded a local in-flight edit ---
  const inflightEditsRef = useRef<Map<string, string>>(new Map()); // itemId -> local text
  const [toast, setToast] = useState<ReconcileToast | null>(null);

  // The dwell pauses on hover and on focus-within (web rule 378): this toast holds
  // the ONLY route back to the local edit a peer's write replaced, so counting it
  // down while a keyboard user is still traversing toward Undo removes the control
  // out from under them (WCAG 2.2.1, 2.4.3). Same hook as `ToastHost` and the
  // Schedule's action toast — one implementation, not three (#3356).
  const { pauseHandlers: reconcileToastPause } = usePausableAutoDismiss({
    active: toast !== null,
    durationMs: UNDO_WINDOW_MS,
    restartKey: toast,
    onDismiss: () => setToast(null),
  });

  // --- Sticky handlers ---
  // Shared create path for both the initial add and the retry-after-failure: fires
  // the mutation and reconciles the pending entry on success/error. The pending
  // entry itself is seeded by handleAdd (new) or reset by handleRetry (clear failed)
  // before this runs.
  const runCreate = useCallback(
    (column: RetroBoardColumnKey, text: string, tempId: string) => {
      createItem.mutate(
        { column, text, tempId },
        {
          onSuccess: (created) => {
            localCreatedIdsRef.current.add(created.id);
            setPending(dropPending(tempId));
          },
          onError: () => setPending(setPendingFailed(tempId, true)),
        },
      );
    },
    [createItem],
  );

  const handleAdd = useCallback(
    (column: RetroBoardColumnKey, text: string) => {
      const tempId = nextTempId();
      setPending((cur) => [...cur, { tempId, column, text, failed: false }]);
      runCreate(column, text, tempId);
    },
    [runCreate],
  );

  const handleRetry = useCallback(
    (tempId: string) => {
      const failed = pending.find((p) => p.tempId === tempId);
      if (!failed) return;
      setPending(setPendingFailed(tempId, false));
      runCreate(failed.column, failed.text, tempId);
    },
    [pending, runCreate],
  );

  const handleDiscard = useCallback((tempId: string) => {
    setPending((cur) => cur.filter((p) => p.tempId !== tempId));
  }, []);

  const handleEdit = useCallback(
    (id: string, text: string) => {
      const before = serverItems.find((it) => it.id === id);
      const beforeText = before?.text ?? '';
      inflightEditsRef.current.set(id, text);
      updateItem.mutate(
        { id, text },
        {
          onSettled: (data) => {
            inflightEditsRef.current.delete(id);
            // LWW reconcile: the server returned text that differs from BOTH
            // what we sent and the pre-edit value — a peer's write landed first
            // and superseded ours. Offer a one-time Undo that re-applies ours.
            if (data && data.text !== text && data.text !== beforeText) {
              setToast({
                id: nextTempId(),
                author: data.author_username ?? 'a teammate',
                localText: text,
                itemId: id,
              });
            }
          },
        },
      );
    },
    [updateItem, serverItems],
  );

  const handleUndoReconcile = useCallback(() => {
    if (!toast) return;
    updateItem.mutate({ id: toast.itemId, text: toast.localText });
    setToast(null);
  }, [toast, updateItem]);

  const handleDelete = useCallback(
    (id: string) => {
      deleteItem.mutate(id);
    },
    [deleteItem],
  );

  const handleConvert = useCallback(
    (id: string) => {
      convert.mutate(id);
    },
    [convert],
  );

  // -------------------------------------------------------------------------
  // Below-threshold summary branch — identical to the original RetroPanel.
  // -------------------------------------------------------------------------
  if (retroQuery.data && !isFullRetro(retroQuery.data)) {
    return (
      <Layout>
        {/* The region's accessible name on the below-threshold branch (the full
            branch gets it from RetroBoardHeader's heading). */}
        <h2
          id="retro-panel-heading"
          className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
        >
          Retrospective
        </h2>
        <PriorRetroSection prior={priorQuery.data ?? null} />
        <RetroSummaryCard summary={retroQuery.data} />
      </Layout>
    );
  }

  const retro: SprintRetroPayload | null | undefined = retroQuery.data;

  return (
    <Layout>
      <RetroBoardHeader
        visibility={retro?.team_visibility ?? null}
        canEditVisibility={canEditVisibility}
        visibilityPending={updateVisibility.isPending}
        onChangeVisibility={(v) => updateVisibility.mutate(v)}
        offline={offline}
      />

      <PriorRetroSection prior={priorQuery.data ?? null} />

      {planned ? (
        <p className="text-sm italic text-neutral-text-secondary px-1 py-2">
          The retro board opens when this {itl.lower} is active.
        </p>
      ) : (
        <>
          {cancelled && (
            <p role="status" className="text-xs italic text-neutral-text-disabled">
              This {itl.lower} was canceled — the retro is read-only.
            </p>
          )}
          {board.data && (
            <RetroColumns
              columns={board.data.columns}
              items={serverItems}
              pending={pending}
              remoteIds={remoteIds}
              readOnly={boardReadOnly}
              convertingId={convert.isPending ? (convert.variables ?? null) : null}
              onAdd={handleAdd}
              onEdit={handleEdit}
              onDelete={handleDelete}
              onConvert={handleConvert}
              onRetry={handleRetry}
              onDiscard={handleDiscard}
            />
          )}
        </>
      )}

      {/* LWW reconcile toast (role=status; one-time, 8s Undo). */}
      {toast && (
        <div
          role="status"
          {...reconcileToastPause}
          className="flex items-center justify-between gap-3 rounded border border-semantic-warning/40
            bg-semantic-warning-bg px-3 py-2 text-xs text-neutral-text-primary"
        >
          <span>This card was updated by {toast.author} — your version was replaced.</span>
          <button
            type="button"
            onClick={handleUndoReconcile}
            className="font-medium text-brand-primary hover:text-brand-primary-dark underline whitespace-nowrap
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
          >
            Undo
          </button>
        </div>
      )}

      {!planned && (
        <SingleAuthorSections
          sprintId={sprintId}
          isClosed={isClosed}
          readOnly={cancelled}
          retro={retro}
          save={save}
          promote={promote}
        />
      )}

      {!planned && <TeamHealthPulse sprintId={sprintId} canRespond={!boardReadOnly} />}
    </Layout>
  );
}

function Layout({ children }: { children: ReactNode }) {
  return (
    <section
      aria-labelledby="retro-panel-heading"
      className="border-t border-neutral-border bg-neutral-surface px-6 py-4 flex flex-col gap-4"
    >
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Single-author Notes + Action items, preserving the original FullEditor.
// ---------------------------------------------------------------------------

interface SingleAuthorProps {
  sprintId: string;
  isClosed: boolean;
  readOnly: boolean;
  retro: SprintRetroPayload | null | undefined;
  save: ReturnType<typeof useSaveSprintRetro>;
  promote: ReturnType<typeof usePromoteRetroActionItem>;
}

const EMPTY_DRAFT: DraftActionItem = { text: '', story_points: '' };

/**
 * Story points as the save sends them: a whole number, or null. The input is
 * `type=number` and accepts "2.5"; the server only takes integers (#4591), so the
 * value is rounded here rather than sent to fail with a 400 on every retry.
 */
function pointsToSend(raw: string): number | null {
  const sp = raw.trim();
  if (!sp) return null;
  const n = Number(sp);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function snapshot(text: string, points: number | null): string {
  return `${text}\u0000${points ?? ''}`;
}

function draftSnapshot(d: DraftActionItem): string {
  return snapshot(d.text.trim(), pointsToSend(d.story_points));
}

function toDrafts(items: SprintRetroActionItem[], nextKey: () => string): DraftActionItem[] {
  return items.map((it) => ({
    id: it.id,
    draftKey: nextKey(),
    text: it.text,
    story_points: it.story_points != null ? String(it.story_points) : '',
    synced: snapshot(it.text, it.story_points),
  }));
}

/** The server's refusal text for a 400 that names `action_items`, if any. */
function saveRefusal(err: unknown): string | null {
  const res = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (res?.status !== 400 || !res.data || typeof res.data !== 'object') return null;
  const detail = (res.data as Record<string, unknown>).action_items;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail) && typeof detail[0] === 'string') return detail[0];
  return null;
}

/** Keep the first draft per server id; a later duplicate is dropped. */
function dedupeById(drafts: DraftActionItem[]): DraftActionItem[] {
  const seen = new Set<string>();
  const out = drafts.filter((d) => {
    if (!d.id) return true;
    if (seen.has(d.id)) return false;
    seen.add(d.id);
    return true;
  });
  return out.length === drafts.length ? drafts : out;
}

function SingleAuthorSections({
  sprintId: _sprintId,
  isClosed,
  readOnly,
  retro,
  save,
  promote,
}: SingleAuthorProps) {
  const itl = useIterationLabel();
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<DraftActionItem[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const keySeq = useRef(0);
  const nextKey = useCallback(() => `draft-${++keySeq.current}`, []);
  // Server ids (and draft keys) the user removed locally. The retro is multi-writer
  // (ADR-0117), so a refetch can carry items this draft has never seen — a peer's
  // save, or a sticky converted to an action item. Those are appended to the draft
  // (otherwise the next save would delete them); an item the user removed here
  // must not come back the same way before their save lands.
  const removedIds = useRef(new Set<string>());
  const removedKeys = useRef(new Set<string>());

  // `updated_at` of the newest retro state this draft has been reconciled with. A
  // cached read older than our own save's response must not be reconciled: it
  // still lists rows that save deleted or re-created under new ids.
  const syncedAt = useRef(0);

  // Bring the draft in line with a server list. A row that was saved, is no
  // longer on the server (a peer removed it) and has not been edited here since
  // is dropped; an edited one stays, and the next save re-creates it. Server rows
  // the draft has never held are appended, unless the user removed them here.
  const reconcile = useCallback(
    (cur: DraftActionItem[], serverItems: SprintRetroActionItem[]): DraftActionItem[] => {
      const onServer = new Set(serverItems.map((it) => it.id));
      const kept = cur.filter(
        (d) => !d.id || onServer.has(d.id) || d.synced === undefined || draftSnapshot(d) !== d.synced,
      );
      const have = new Set(kept.flatMap((d) => (d.id ? [d.id] : [])));
      const unseen = serverItems.filter(
        (it) => !have.has(it.id) && !removedIds.current.has(it.id),
      );
      if (!unseen.length && kept.length === cur.length) return cur;
      return [...kept, ...toDrafts(unseen, nextKey)];
    },
    [nextKey],
  );

  useEffect(() => {
    if (hydrated) return;
    if (retro === undefined) return;
    if (retro === null) {
      setHydrated(true);
      return;
    }
    setNotes(retro.notes);
    setItems(toDrafts(retro.action_items, nextKey));
    syncedAt.current = Date.parse(retro.updated_at) || 0;
    setHydrated(true);
  }, [retro, hydrated, nextKey]);

  // After hydration, fold in server items the draft does not hold yet. Never while
  // a save is in flight: its response is what tells us which server rows are the
  // draft's own new items, and folding first would duplicate them.
  const savePending = save.isPending;
  useEffect(() => {
    if (!hydrated || savePending || !retro) return;
    const at = Date.parse(retro.updated_at) || 0;
    if (at < syncedAt.current) return;
    syncedAt.current = at;
    setItems((cur) => reconcile(cur, retro.action_items));
  }, [retro, hydrated, savePending, reconcile]);

  const persistedById = useMemo<Map<string, SprintRetroActionItem>>(
    () => new Map((retro?.action_items ?? []).map((it) => [it.id, it])),
    [retro],
  );

  function handleSave() {
    const sent: {
      key: string | undefined;
      id: string | undefined;
      text: string;
      synced: string;
    }[] = [];
    const payload: SprintRetroActionItemInput[] = items.flatMap<SprintRetroActionItemInput>(
      (it) => {
        const text = it.text.trim();
        if (!text) return [];
        const story_points = pointsToSend(it.story_points);
        sent.push({ key: it.draftKey, id: it.id, text, synced: snapshot(text, story_points) });
        return [{ ...(it.id ? { id: it.id } : {}), text, story_points }];
      },
    );
    save.mutate(
      { notes: notes.trim(), action_items: payload },
      {
        // Adopt the server's ids so the next save edits these rows instead of
        // deleting and re-creating them, which would drop a promotion made in
        // between (#4591). Only ids are written into the CURRENT draft, matched by
        // the draft key each entry was sent from — the inputs stay editable while
        // the POST is in flight, and text typed meanwhile must survive.
        onSuccess: (data) => {
          if (!isFullRetro(data)) return;
          const returned = data.action_items;
          const returnedIds = new Set(returned.map((r) => r.id));
          const sentIds = new Set(sent.flatMap((e) => (e.id ? [e.id] : [])));
          // Rows this save created: a new entry, or a stale id (a peer removed the
          // item) that the server re-created under a new id. Claimed by text, in
          // send order.
          const unclaimed = returned.filter((r) => !sentIds.has(r.id));
          const savedByKey = new Map<string, { id: string; synced: string }>();
          for (const e of sent) {
            let id = e.id && returnedIds.has(e.id) ? e.id : undefined;
            if (!id) {
              const at = unclaimed.findIndex((r) => r.text === e.text);
              if (at < 0) continue;
              id = unclaimed.splice(at, 1)[0].id;
              // Removed locally while the save was in flight: keep it removed.
              if (e.key && removedKeys.current.has(e.key)) removedIds.current.add(id);
            }
            if (e.key) savedByKey.set(e.key, { id, synced: e.synced });
          }
          syncedAt.current = Math.max(syncedAt.current, Date.parse(data.updated_at) || 0);
          setItems((cur) =>
            dedupeById(
              reconcile(
                cur.map((d) => {
                  const saved = d.draftKey ? savedByKey.get(d.draftKey) : undefined;
                  return saved ? { ...d, ...saved } : d;
                }),
                returned,
              ),
            ),
          );
        },
      },
    );
  }

  function handleRemove(idx: number) {
    const removed = items[idx];
    if (removed?.id) removedIds.current.add(removed.id);
    if (removed?.draftKey) removedKeys.current.add(removed.draftKey);
    setItems((cur) => cur.filter((_, i) => i !== idx));
  }

  return (
    <>
      <p className="text-xs text-neutral-text-disabled italic">
        {isClosed
          ? 'Notes and action items are still editable — retros can be amended after close.'
          : `Add action items mid-${itl.lower}; promote each explicitly to land it in the project backlog.`}
      </p>

      <RetroNotes notes={notes} onChange={setNotes} />

      <RetroActionItems
        items={items}
        persistedById={persistedById}
        savePending={save.isPending}
        promotePending={promote.isPending}
        onAdd={() => setItems((cur) => [...cur, { ...EMPTY_DRAFT, draftKey: nextKey() }])}
        onUpdate={(idx, patch) =>
          setItems((cur) => cur.map((it, i) => (i === idx ? { ...it, ...patch } : it)))
        }
        onRemove={handleRemove}
        onPromote={(id) => promote.mutate(id)}
      />

      <div className="flex items-center justify-between gap-3">
        {save.isError && (
          <p role="alert" className="text-xs text-semantic-critical">
            {saveRefusal(save.error) !== null
              ? `Failed to save retro: ${saveRefusal(save.error)}`
              : 'Failed to save retro. Please try again.'}
          </p>
        )}
        {save.isSuccess && !save.isPending && (
          <p role="status" className="text-xs text-semantic-on-track">
            Retro saved.
          </p>
        )}
        {promote.isError && (
          <p role="alert" className="text-xs text-semantic-critical">
            Failed to promote item. Please try again.
          </p>
        )}
        <button
          type="button"
          onClick={handleSave}
          disabled={save.isPending || readOnly}
          // not a placeholder (rule 122 scope): disabled while the request is pending or without permission
          className="ml-auto h-8 px-3 rounded text-xs font-medium bg-brand-primary text-neutral-text-inverse
            disabled:opacity-50 disabled:cursor-not-allowed hover:bg-brand-primary-dark
            focus:outline-none focus:ring-2 focus:ring-white
            focus:ring-offset-2 focus:ring-offset-brand-primary"
        >
          {save.isPending ? 'Saving…' : 'Save notes & actions'}
        </button>
      </div>
    </>
  );
}
