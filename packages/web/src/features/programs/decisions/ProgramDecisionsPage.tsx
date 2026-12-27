/**
 * /programs/:programId/decisions — the program decision log (ADR-1310, #4772).
 *
 * Two lists: what the program is waiting on (soonest due first) and what it has
 * decided (most recent first). Withdrawn decisions are kept by the server but not
 * listed here — withdrawing is how a member takes a decision off the log without
 * deleting the record.
 *
 * Not the project Decisions view under Reports (ADR-0167), which reads
 * decision-flagged task notes. That one records what a team noted it decided;
 * this one tracks a named call with an owner and a due date until it is made.
 */
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { DataTable, type DataTableColumn } from '@/components/page2/DataTable';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useProgram } from '@/hooks/useProgram';
import { useProgramId } from '@/hooks/useProgramId';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { localTodayIso } from '@/lib/localDate';
import { isSameUser } from '@/lib/userId';
import { describeWriteRefusal, type WriteRefusal } from '@/lib/writeRefusal';
import { useProgramMembers } from '../hooks/useProgramMembers';
import {
  ESTIMATE_DEFINITION,
  baselineLinkLabel,
  decidedLabel,
  decisionWriteAccess,
  dueLabel,
  estimateAsOf,
  linkLabel,
  ownerName,
  type ProgramDecision,
  type ProgramDecisionBaselineLink,
  type ProgramDecisionStatus,
} from './decisionListModel';
import { useProgramDecisions, useSaveProgramDecision } from './useProgramDecisions';

const FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';
// not a placeholder (rule 122 scope): disabled while the request is pending or the form is incomplete
const SECONDARY_BUTTON = `min-h-[44px] rounded-control border border-neutral-border px-3 text-sm font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken disabled:opacity-50 ${FOCUS}`;
// not a placeholder (rule 122 scope): disabled while the request is pending or the form is incomplete
const PRIMARY_BUTTON = `min-h-[44px] rounded-control bg-brand-primary px-4 text-sm font-medium text-neutral-text-inverse hover:opacity-90 disabled:opacity-50 ${FOCUS}`;
const FIELD = `min-h-[44px] w-full rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary ${FOCUS}`;

function NewDecisionForm({ programId, onDone }: { programId: string; onDone: () => void }) {
  const members = useProgramMembers(programId);
  const save = useSaveProgramDecision(programId);
  const [title, setTitle] = useState('');
  const [owner, setOwner] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [impactNote, setImpactNote] = useState('');

  const refusal = describeWriteRefusal(save.error, "Couldn't save the decision.");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    save.mutate(
      {
        body: {
          title: title.trim(),
          owner: owner ? Number(owner) : null,
          due_date: dueDate || null,
          impact_note: impactNote,
        },
      },
      { onSuccess: onDone },
    );
  };

  return (
    <form
      onSubmit={submit}
      aria-label="Log a decision"
      className="mb-6 flex flex-col gap-3 rounded-card border border-neutral-border bg-neutral-surface p-4"
    >
      <div>
        <label
          htmlFor="decision-title"
          className="mb-1 block text-sm font-medium text-neutral-text-primary"
        >
          Decision
        </label>
        <input
          id="decision-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Go or no-go on the vendor cutover"
          maxLength={512}
          required
          className={FIELD}
        />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <label
            htmlFor="decision-owner"
            className="mb-1 block text-sm font-medium text-neutral-text-primary"
          >
            Owner
          </label>
          <select
            id="decision-owner"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            className={FIELD}
          >
            <option value="">No owner</option>
            {(members.data ?? []).map((m) => (
              <option key={m.id} value={String(m.user)}>
                {m.user_detail.username}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor="decision-due"
            className="mb-1 block text-sm font-medium text-neutral-text-primary"
          >
            Due date
          </label>
          <input
            id="decision-due"
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            className={FIELD}
          />
        </div>
      </div>
      <div>
        <label
          htmlFor="decision-impact"
          className="mb-1 block text-sm font-medium text-neutral-text-primary"
        >
          Owner&apos;s impact estimate
        </label>
        <textarea
          id="decision-impact"
          value={impactNote}
          onChange={(e) => setImpactNote(e.target.value)}
          rows={2}
          placeholder="e.g. recovers 2 days · P80 back to Dec 5"
          aria-describedby="decision-impact-hint"
          className={`${FIELD} py-2`}
        />
        <p id="decision-impact-hint" className="mt-1 text-xs text-neutral-text-secondary">
          Shown as the owner&apos;s estimate, dated — TruePPM does not compute it.
        </p>
      </div>
      <RefusalLine refusal={refusal} testId="decision-form-error" />
      <div className="flex gap-2">
        <button type="submit" disabled={save.isPending || !title.trim()} className={PRIMARY_BUTTON}>
          {/* Rule 372(a): the verb stays on a 4xx (the same bytes are refused the
              same way); only a failure a replay could fix becomes "Retry". */}
          {save.isPending ? 'Saving…' : refusal?.retryable ? 'Retry' : 'Save decision'}
        </button>
        <button type="button" onClick={onDone} className={SECONDARY_BUTTON}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * A refused write, as the server explained it (rule 372): a closed program's 403,
 * an illegal status move's 400 and a dropped connection each read as themselves,
 * not as one hardcoded sentence. A sibling `role="alert"`, never inside a status.
 */
function RefusalLine({ refusal, testId }: { refusal: WriteRefusal | null; testId: string }) {
  if (!refusal) return null;
  return (
    <div role="alert" data-testid={testId} className="mt-1 text-sm text-semantic-critical">
      <p>{refusal.message}</p>
      {refusal.detail && <p>{refusal.detail}</p>}
    </div>
  );
}

interface SectionProps {
  heading: string;
  /** Names the table; must not repeat the heading, which already names the region. */
  caption: string;
  emptyText: string;
  list: ReturnType<typeof useProgramDecisions>;
  programId: string;
  canWrite: boolean;
  /** Phone only: start closed, with the count in the heading (Pass 3 §5). */
  collapsible?: boolean;
}

/** Everything a row shows and can do, for the table and the phone card alike. */
function useDecisionActions(programId: string) {
  // One mutation for the section, so a refusal is matched to its row by id: without the
  // check, row A's reason would show under row B.
  const save = useSaveProgramDecision(programId);
  return {
    isPending: (id: string) => save.isPending && save.variables?.id === id,
    refusal: (id: string) =>
      save.variables?.id === id
        ? describeWriteRefusal(save.error, "Couldn't update this decision.")
        : null,
    patch: (id: string, body: { status?: ProgramDecisionStatus; owner?: number }) =>
      save.mutate({ id, body }),
  };
}

function DecisionSummary({
  decision,
  actions,
}: {
  decision: ProgramDecision;
  actions: ReturnType<typeof useDecisionActions>;
}) {
  const link = linkLabel(decision);
  return (
    <div className="py-2">
      <p className="break-words text-sm font-medium text-neutral-text-primary">{decision.title}</p>
      {link && <p className="mt-0.5 break-words text-xs text-neutral-text-secondary">{link}</p>}
      {(decision.baseline_links ?? []).map((l) => (
        <BaselineLink key={l.id} link={l} />
      ))}
      <RefusalLine refusal={actions.refusal(decision.id)} testId="decision-row-error" />
    </div>
  );
}

/** "Led to Baseline v3 · Pad 39C". Read from the trail, so it outlives that baseline. */
function BaselineLink({ link }: { link: ProgramDecisionBaselineLink }) {
  const text = baselineLinkLabel(link);
  return (
    <p className="mt-0.5 text-xs text-neutral-text-secondary">
      {link.project_name === null ? (
        text
      ) : (
        <Link
          to={`/projects/${link.project_id}/settings#baselines`}
          className={`inline-flex min-h-11 items-center underline md:min-h-0 ${FOCUS}`}
        >
          {text}
        </Link>
      )}
    </p>
  );
}

function WhenCell({ decision }: { decision: ProgramDecision }) {
  const { fmtDateShort, formatInstantDate } = useUserDateFormat();
  const due = dueLabel(decision, localTodayIso(), fmtDateShort);
  const decided = decidedLabel(decision, formatInstantDate);
  if (decided) return <span>{decided}</span>;
  if (!due) return <span className="text-neutral-text-secondary">No due date</span>;
  // Overdue is late, not critical path or blocked, so it is not red (rule 440).
  return (
    <span className={due.overdue ? 'font-medium text-p1-risk-text' : undefined}>{due.text}</span>
  );
}

/** The owner's words, verbatim, in body type: never the mono style of a computed figure. */
function EstimateCell({ decision }: { decision: ProgramDecision }) {
  const { formatInstantDate } = useUserDateFormat();
  const asOf = estimateAsOf(decision, formatInstantDate);
  if (!asOf) return <span className="text-neutral-text-secondary">None given</span>;
  return (
    <div className="py-2">
      <p className="whitespace-pre-wrap break-words text-sm text-neutral-text-primary">
        {decision.impact_note}
      </p>
      <p className="text-xs text-neutral-text-secondary">
        <DefinitionTip term="Owner's estimate" definition={ESTIMATE_DEFINITION} /> {asOf}
      </p>
    </div>
  );
}

/**
 * The row's controls. The log records and never gates, so there is no approve or reject.
 *
 * Only the owner is offered Record outcome, because the call is theirs. The server's floor stays
 * Team Member (ADR-1310), so this is what the page offers, not a permission. A row nobody owns
 * would then have no way forward, so a member can take it on.
 */
function DecisionActions({
  decision,
  canWrite,
  actions,
}: {
  decision: ProgramDecision;
  canWrite: boolean;
  actions: ReturnType<typeof useDecisionActions>;
}) {
  const { user } = useCurrentUser();
  if (!canWrite) return null;
  const disabled = actions.isPending(decision.id);
  const button = (label: string, body: { status?: ProgramDecisionStatus; owner?: number }) => (
    <button
      type="button"
      disabled={disabled}
      onClick={() => actions.patch(decision.id, body)}
      className={SECONDARY_BUTTON}
    >
      {label}
    </button>
  );
  if (decision.status !== 'awaiting') return button('Reopen', { status: 'awaiting' });
  return (
    <div className="flex flex-wrap gap-2 py-2">
      {isSameUser(decision.owner, user?.id) && button('Record outcome', { status: 'made' })}
      {decision.owner === null && user && button('Make me the owner', { owner: Number(user.id) })}
      {button('Withdraw', { status: 'withdrawn' })}
    </div>
  );
}

function DecisionSection({
  heading,
  caption,
  emptyText,
  list,
  programId,
  canWrite,
  collapsible = false,
}: SectionProps) {
  const isPhone = useBreakpoint() === 'sm';
  const [open, setOpen] = useState(false);
  const actions = useDecisionActions(programId);
  const collapses = isPhone && collapsible && list.total > 0;
  const showRows = !collapses || open;

  const columns: DataTableColumn<ProgramDecision>[] = [
    {
      key: 'decision',
      header: 'Decision',
      width: '16rem',
      cell: (d) => <DecisionSummary decision={d} actions={actions} />,
    },
    { key: 'owner', header: 'Owner', cell: (d) => ownerName(d) },
    { key: 'when', header: 'When', cell: (d) => <WhenCell decision={d} /> },
    { key: 'estimate', header: 'Impact', cell: (d) => <EstimateCell decision={d} /> },
    ...(canWrite
      ? [
          {
            key: 'actions',
            header: 'Actions',
            cell: (d: ProgramDecision) => (
              <DecisionActions decision={d} canWrite={canWrite} actions={actions} />
            ),
          },
        ]
      : []),
  ];

  let rows;
  if (list.decisions.length === 0) {
    rows = <p className="text-sm text-neutral-text-secondary">{emptyText}</p>;
  } else if (isPhone) {
    rows = (
      <ul className="flex list-none flex-col gap-2 p-0">
        {list.decisions.map((d) => (
          <li
            key={d.id}
            className="rounded-card border border-neutral-border bg-neutral-surface p-3 text-sm"
          >
            <DecisionSummary decision={d} actions={actions} />
            <p className="flex flex-wrap gap-x-2 text-xs text-neutral-text-secondary">
              <span>{ownerName(d)}</span>
              <WhenCell decision={d} />
            </p>
            {d.impact_note.trim() !== '' && <EstimateCell decision={d} />}
            <DecisionActions decision={d} canWrite={canWrite} actions={actions} />
          </li>
        ))}
      </ul>
    );
  } else {
    rows = (
      <DataTable
        caption={caption}
        density="narrative"
        columns={columns}
        rows={list.decisions}
        rowKey={(d) => d.id}
      />
    );
  }

  const count = <span className="font-normal text-neutral-text-secondary">({list.total})</span>;
  return (
    <section aria-labelledby={`decisions-${heading}`} className="mb-6">
      <h2
        id={`decisions-${heading}`}
        className="mb-2 text-sm font-semibold text-neutral-text-primary"
      >
        {collapses ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
            className={`flex min-h-[44px] w-full items-center gap-2 text-left ${FOCUS}`}
          >
            <span aria-hidden="true">{open ? '▾' : '▸'}</span>
            <span>
              {heading} {count}
            </span>
          </button>
        ) : (
          <>
            {heading} {count}
          </>
        )}
      </h2>
      {showRows && rows}
      {showRows && list.hasNextPage && (
        <button
          type="button"
          onClick={() => void list.fetchNextPage()}
          disabled={list.isFetchingNextPage}
          className={`mt-2 ${SECONDARY_BUTTON}`}
        >
          {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      )}
    </section>
  );
}

export function ProgramDecisionsPage() {
  const programId = useProgramId();
  const { data: program } = useProgram(programId);
  const awaiting = useProgramDecisions(programId, 'awaiting');
  const made = useProgramDecisions(programId, 'made');
  const [creating, setCreating] = useState(false);
  // What to offer; the server enforces both halves. See `decisionWriteAccess`.
  const access = decisionWriteAccess(program);
  const canWrite = access === 'write';

  const isLoading = awaiting.isLoading || made.isLoading;
  const error = awaiting.error ?? made.error;
  const isEmpty = !isLoading && !error && awaiting.total === 0 && made.total === 0;

  let body;
  if (isLoading) {
    body = (
      <div
        role="status"
        className="flex flex-col gap-2"
        aria-busy="true"
        aria-label="Loading decisions"
      >
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="h-16 rounded-card border border-neutral-border bg-neutral-surface motion-safe:animate-pulse"
          />
        ))}
      </div>
    );
  } else if (error) {
    body = (
      <QueryErrorState
        variant="inline"
        message="Couldn't load decisions."
        onRetry={() => {
          void awaiting.refetch();
          void made.refetch();
        }}
      />
    );
  } else if (isEmpty) {
    body = (
      <div className="rounded-card border border-neutral-border bg-neutral-surface p-6 text-center">
        <p className="text-sm font-medium text-neutral-text-primary">No decisions logged</p>
        <p className="mt-1 text-sm text-neutral-text-secondary">
          Log the calls this program is waiting on, with an owner and a due date.
        </p>
      </div>
    );
  } else if (programId) {
    body = (
      <>
        <DecisionSection
          heading="Awaiting"
          caption="Decisions this program is waiting on"
          emptyText="Nothing is waiting on a decision."
          list={awaiting}
          programId={programId}
          canWrite={canWrite}
        />
        <DecisionSection
          heading="Made"
          caption="Decisions already taken"
          collapsible
          emptyText="No decisions made yet."
          list={made}
          programId={programId}
          canWrite={canWrite}
        />
      </>
    );
  }

  return (
    <div className="mx-auto max-w-6xl p-4 md:p-6">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-neutral-text-primary">Decisions</h1>
          <p className="mt-1 text-sm text-neutral-text-secondary">
            What this program is waiting on, and what it has decided.
          </p>
        </div>
        {canWrite && !creating && (
          <button type="button" onClick={() => setCreating(true)} className={PRIMARY_BUTTON}>
            Log a decision
          </button>
        )}
      </header>
      {access === 'closed' && (
        <p
          className="mb-4 rounded-card border border-neutral-border bg-neutral-surface p-3 text-sm text-neutral-text-secondary"
          data-testid="decisions-closed-note"
        >
          This program is closed, so its decision log is read-only. Reopen the program to log or
          update decisions.
        </p>
      )}
      {creating && canWrite && programId && (
        <NewDecisionForm programId={programId} onDone={() => setCreating(false)} />
      )}
      {body}
    </div>
  );
}
