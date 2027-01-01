import { useRef, useState, type ReactNode, type Ref } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import axios from 'axios';
import type { CapacityWhatIfReason, CapacityWhatIfResponse } from '@/api/types';
import { Button } from '@/components/Button';
import { DateFormatEcho } from '@/components/DateFormatEcho';
import { EmptyState } from '@/components/EmptyState';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { HeatGrid13 } from '@/components/page2/HeatGrid13';
import { NotComputable } from '@/components/page2/NotComputable';
import { PageFrame } from '@/components/page2/PageFrame';
import { PageTitle, SectionHeading } from '@/components/page2/PageTitle';
import { Stepper } from '@/components/page2/Stepper';
import { TYPE } from '@/components/page2/typeScale';
import { QueryErrorState } from '@/components/QueryErrorState';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useCapacityWhatIf, type WhatIfParam, type WhatIfQuery } from '@/hooks/useCapacityWhatIf';
import { useFeatureFlag } from '@/lib/featureFlags';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { supportCode } from '@/lib/supportCode';
import { LOAD_ESTIMATE_NOTE, withheldNote } from './LoadHeatMap';
import { LoadMarkNotes } from './loadMarks';
import { PEOPLE_PATH } from './peoplePath';
import {
  clampWindow,
  gridRow,
  inputsLink,
  otherRolesSentence,
  PHONE_WEEKS,
  phoneWindowStart,
  readQuery,
  remainingSentence,
  sameQuery,
  seatRow,
} from './whatIfModel';

const FIELD = `h-11 w-full rounded-lg border border-p1-hairline bg-p1-surface-1 px-2 text-sm text-p1-text-1 ${FOCUS_RING}`;

/**
 * `/people/what-if` — "what if we hire one more": 13 weeks of load before and after one
 * modeled hire (#4807). Shell v2 only, like the People page it is opened from.
 *
 * One stateless question. The inputs live in the address and nowhere else, the server
 * does all the arithmetic (`GET /me/capacity-what-if/`), and nothing is saved: there is
 * no scenario to name, keep or compare, and "Copy link" copies the inputs, not the answer.
 */
export function WhatIfPage() {
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  if (!v2) return <Navigate to="/resources" replace />;
  return <WhatIfBody />;
}

function WhatIfBody() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const address = readQuery(params);
  // A change shows at once and is the base of the next one: the router commits the
  // address in a transition, and a control waiting for it would snap back first.
  const [draft, setDraft] = useState<WhatIfQuery | null>(null);
  if (draft && sameQuery(draft, address)) setDraft(null);
  const query = draft ?? address;
  const { data, error, isError, refetch } = useCapacityWhatIf(query);
  // The last answer keeps the inputs on screen (and focused) if the next read fails.
  const [last, setLast] = useState<CapacityWhatIfResponse>();
  if (data && data !== last) setLast(data);
  const startRef = useRef<HTMLInputElement>(null);

  const go = (next: WhatIfQuery) => {
    setDraft(next);
    setParams({ ...next }, { replace: true });
  };
  const set = (key: WhatIfParam, value: string | null) => {
    const next = { ...query };
    if (value === null) delete next[key];
    else next[key] = value;
    go(next);
  };
  const reset = () => go({});

  const badInput = axios.isAxiosError(error) && error.response?.status === 400;
  let results: ReactNode;
  if (isError && badInput) {
    results = (
      <EmptyState
        variant="page"
        title="An input can’t be used"
        description="The address holds a value the model does not accept, such as a date it can’t read. Reset goes back to the starting inputs."
        actions={[
          <Button key="reset" variant="secondary" className={PAGE_BUTTON} onClick={reset}>
            Reset inputs
          </Button>,
        ]}
      />
    );
  } else if (isError) {
    results = (
      <QueryErrorState
        variant="page"
        message="Couldn’t load the capacity model."
        stillWorks="Your inputs are still in the address, and the Capacity view still works."
        supportCode={supportCode(error)}
        error={error}
        onRetry={() => void refetch()}
      />
    );
  } else if (!data) {
    results = <LoadingSkeleton label="Loading the capacity model…" variant="rows" rows={6} />;
  } else {
    results = <Results data={data} onPickStart={() => startRef.current?.focus()} />;
  }

  return (
    <PageFrame
      width="contained"
      header={
        <PageTitle
          back={{ label: 'Capacity', onBack: () => void navigate(PEOPLE_PATH) }}
          description="Load over the next 13 weeks, before and after one modeled hire. Nothing is saved or booked."
        >
          What if we hire one more?
        </PageTitle>
      }
    >
      <div className="flex flex-col gap-6 lg:flex-row">
        {last && last.roles.length > 0 && (
          <Inputs data={last} query={query} set={set} reset={reset} startRef={startRef} />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-5">{results}</div>
      </div>
    </PageFrame>
  );
}

interface InputsProps {
  data: CapacityWhatIfResponse;
  query: WhatIfQuery;
  set: (key: WhatIfParam, value: string | null) => void;
  reset: () => void;
  startRef: Ref<HTMLInputElement>;
}

/** The parameter column. A control shows the address's value, else the server's default. */
function Inputs({ data, query, set, reset, startRef }: InputsProps) {
  const { inputs, roles, projects } = data;
  const number = (key: WhatIfParam, fallback: number) => {
    const value = Number(query[key] ?? fallback);
    return Number.isFinite(value) ? value : fallback;
  };
  const role = query.role ?? inputs.role ?? '';
  const start = query.start ?? inputs.start;
  const rampWeeks = number('ramp_weeks', inputs.ramp_weeks);
  const chosen =
    query.projects === undefined
      ? new Set(projects.map((p) => p.id))
      : new Set(query.projects.split(','));

  const toggle = (id: string) => {
    const next = projects.map((p) => p.id).filter((p) => (p === id) !== chosen.has(p));
    set('projects', next.length === projects.length ? null : next.join(','));
  };

  return (
    <section
      aria-label="Inputs"
      className="flex shrink-0 flex-col gap-4 md:grid md:grid-cols-3 lg:flex lg:w-56 lg:border-r lg:border-p1-hairline lg:pr-5"
    >
      <label className="flex flex-col gap-1 text-xs text-p1-text-2">
        Role
        <select className={FIELD} value={role} onChange={(e) => set('role', e.target.value)}>
          {!roles.some((r) => r.role === role) && <option value={role}>{role}</option>}
          {roles.map((r) => (
            <option key={r.role} value={r.role}>
              {r.role} ({r.people_count})
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-col gap-1">
        <label className="flex flex-col gap-1 text-xs text-p1-text-2">
          Start date
          <input
            ref={startRef}
            type="date"
            className={FIELD}
            value={start}
            onChange={(e) => set('start', e.target.value || null)}
          />
        </label>
        <DateFormatEcho value={start} />
        <p className="m-0 text-xs text-p1-text-2">
          Counted from the first whole week, {fmtUtcShort(inputs.start_week)}.
        </p>
      </div>
      <Stepper
        label="Ramp-up"
        value={rampWeeks}
        min={0}
        max={13}
        step={1}
        unit={rampWeeks === 1 ? ' week' : ' weeks'}
        onChange={(v) => set('ramp_weeks', String(v))}
      />
      <Stepper
        label="Productivity in the first week"
        value={number('ramp_from', inputs.ramp_from_pct)}
        disabled={rampWeeks === 0}
        onChange={(v) => set('ramp_from', String(v))}
      />
      <Stepper
        label="Weekly capacity, share of full time"
        value={number('capacity', inputs.capacity_pct)}
        min={10}
        step={10}
        onChange={(v) => set('capacity', String(v))}
      />
      <fieldset className="m-0 border-0 p-0">
        <legend className="p-0 text-xs text-p1-text-2">Takes work from</legend>
        {projects.map((p) => (
          <label
            key={p.id}
            className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded text-sm text-p1-text-1 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-p1-focus"
          >
            <input
              type="checkbox"
              checked={chosen.has(p.id)}
              onChange={() => toggle(p.id)}
              className="h-4 w-4 shrink-0 accent-[oklch(var(--p1-brand))] focus:outline-none"
            />
            <span className="min-w-0 break-words">{p.name}</span>
          </label>
        ))}
        {data.ignored_project_count > 0 && (
          <p className="m-0 text-xs text-p1-text-2">
            {data.ignored_project_count} {data.ignored_project_count === 1 ? 'project' : 'projects'}{' '}
            in this link left out: you can’t read load there.
          </p>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" className={PAGE_BUTTON} onClick={reset}>
          Reset
        </Button>
        <CopyLink url={inputsLink(window.location.origin, inputs, query)} />
      </div>
    </section>
  );
}

function CopyLink({ url }: { url: string }) {
  // Keyed on the link, so a changed input clears "Link copied".
  const [result, setResult] = useState<{ url: string; ok: boolean } | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setResult({ url, ok: true });
    } catch {
      // Clipboard access can be refused, or absent over plain http.
      setResult({ url, ok: false });
    }
  };
  const current = result?.url === url ? result : null;
  return (
    <>
      <Button variant="secondary" className={PAGE_BUTTON} onClick={() => void copy()}>
        Copy link
      </Button>
      <p role="status" className="m-0 basis-full text-xs text-p1-text-2">
        {current?.ok && 'Link copied. It holds these inputs, not the result.'}
        {current?.ok === false && 'Couldn’t copy. Copy the address from the address bar instead.'}
      </p>
    </>
  );
}

/** What each reason for an empty model says, and the next step. No upsell (rule 231). */
function emptyCopy(
  reason: CapacityWhatIfReason,
  data: CapacityWhatIfResponse,
): { title: string; description: string } {
  switch (reason) {
    case 'no_projects':
      return {
        title: 'No load to model',
        description:
          'The model reads projects where you are a Scheduler, Admin or Owner. Ask a project owner for that role to use it on their people.',
      };
    case 'all_withheld':
      return {
        title: 'Load is withheld for your projects',
        description:
          withheldNote(data.scope.capacity_withheld_project_count) ??
          'The teams on your projects have to share their capacity signal with your role band.',
      };
    case 'no_people':
      return {
        title: 'No people to model',
        description: 'Nobody is on the roster of your projects or has work in these 13 weeks.',
      };
    case 'no_roles':
      return {
        title: 'No job roles to hire for',
        description:
          'The model moves work between people with the same job role, and nobody on your projects has one. A workspace admin can set job roles in the Directory.',
      };
    case 'no_people_in_role':
      return {
        title: `Nobody on your projects is a ${data.inputs.role}`,
        description: 'Pick another role to see its load.',
      };
  }
}

function Results({ data, onPickStart }: { data: CapacityWhatIfResponse; onPickStart: () => void }) {
  if (data.reason) {
    const copy = emptyCopy(data.reason, data);
    return (
      <EmptyState
        variant="page"
        title={copy.title}
        description={copy.description}
        actions={[
          <Link
            key="capacity"
            to={data.reason === 'no_roles' ? `${PEOPLE_PATH}?view=directory` : PEOPLE_PATH}
            className={`inline-flex min-h-[44px] items-center rounded text-sm text-p1-text-1 underline ${FOCUS_RING}`}
          >
            {data.reason === 'no_roles' ? 'Open the Directory' : 'Back to Capacity'}
          </Link>,
        ]}
      />
    );
  }
  const otherRoles = otherRolesSentence(data);
  const withheld = withheldNote(data.scope.capacity_withheld_project_count);
  const peak = data.peak_after_start_pct;
  // A null peak has two causes: no modeled week is at or after the start, or nobody in
  // the role has capacity in those that are. Only the first is fixed by the date.
  const startsAfterWindow = data.inputs.start_week > data.weeks.at(-1)!;
  const estimated = data.before.some((p) => p.includes_estimate);
  return (
    <>
      <section aria-label="Effect of the hire" className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-x-10 gap-y-3">
          <Figure
            term="Person-weeks over 100%"
            definition={data.definitions.over_person_weeks}
            before={String(data.over_person_weeks.before)}
            after={String(data.over_person_weeks.after)}
          />
          {peak.before !== null && peak.after !== null && (
            <Figure
              term="Peak after the start date"
              definition={data.definitions.peak_after_start_pct}
              before={`${peak.before}%`}
              after={`${peak.after}%`}
            />
          )}
        </div>
        {(peak.before === null || peak.after === null) && (
          <NotComputable
            label="Peak after the start date"
            missing={
              startsAfterWindow
                ? 'the hire has no working week in these 13'
                : 'nobody with this role has capacity after the start date'
            }
            fix={
              startsAfterWindow && (
                <button
                  type="button"
                  onClick={onPickStart}
                  className={`min-h-[44px] rounded text-p1-text-1 underline ${FOCUS_RING}`}
                >
                  Pick an earlier start date
                </button>
              )
            }
          />
        )}
        <p role="status" className={`m-0 text-p1-text-1 ${TYPE.body}`}>
          {remainingSentence(data)}
        </p>
        {otherRoles && <p className={`m-0 text-p1-text-2 ${TYPE.body}`}>{otherRoles}</p>}
      </section>
      <Grids data={data} />
      <LoadMarkNotes cells={[...data.before, ...data.after].flatMap((p) => p.cells)} />
      {estimated && <p className="m-0 text-xs text-p1-text-2">{LOAD_ESTIMATE_NOTE}</p>}
      {withheld && <p className="m-0 text-xs text-p1-text-2">{withheld}</p>}
    </>
  );
}

function Figure(props: { term: string; definition: string; before: string; after: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <DefinitionTip term={props.term} definition={props.definition} />
      <p className={`m-0 text-p1-text-1 ${TYPE.tile}`}>
        {props.before} <span className="font-normal text-p1-text-2">to</span> {props.after}
      </p>
    </div>
  );
}

type Side = 'before' | 'after';

function Grids({ data }: { data: CapacityWhatIfResponse }) {
  const phone = useBreakpoint() === 'sm';
  const [side, setSide] = useState<Side>('after');
  // Null follows the start week; paging pins it.
  const [paged, setPaged] = useState<number | null>(null);
  const from = phone ? (paged ?? phoneWindowStart(data.weeks, data.inputs.start_week)) : 0;
  const to = phone ? from + PHONE_WEEKS : data.weeks.length;
  const weeks = data.weeks.slice(from, to);

  const before = (
    <HeatGrid13
      label="Load before the hire"
      weeks={weeks}
      startWeek={data.inputs.start_week}
      rows={data.before.map((p) => gridRow(p, from, to))}
      legend={phone}
      definition={phone ? data.definitions.load_pct : undefined}
      asOf={phone ? data.as_of : undefined}
    />
  );
  const after = (
    <HeatGrid13
      label="Load after the hire"
      weeks={weeks}
      startWeek={data.inputs.start_week}
      rows={data.after.map((p) => gridRow(p, from, to))}
      modeledSeat={seatRow(data, from, to)}
      definition={data.definitions.load_pct}
      asOf={data.as_of}
    />
  );

  if (!phone) {
    return (
      <>
        <section aria-labelledby="what-if-before" className="flex flex-col gap-2">
          <SectionHeading id="what-if-before">Before</SectionHeading>
          {before}
        </section>
        <section aria-labelledby="what-if-after" className="flex flex-col gap-2">
          <SectionHeading id="what-if-after">After</SectionHeading>
          {after}
        </section>
      </>
    );
  }
  return (
    <section aria-label="Load grid" className="flex flex-col gap-3">
      <fieldset className="m-0 flex overflow-hidden rounded-lg border border-p1-hairline p-0">
        <legend className="sr-only">Show load</legend>
        {(['before', 'after'] as const).map((s) => (
          <label
            key={s}
            className="flex h-11 flex-1 cursor-pointer items-center justify-center bg-p1-surface-1 text-sm text-p1-text-2 has-[:checked]:bg-p1-brand has-[:checked]:font-medium has-[:checked]:text-p1-on-brand has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-p1-focus"
          >
            <input
              type="radio"
              name="what-if-side"
              className="sr-only"
              checked={side === s}
              onChange={() => setSide(s)}
            />
            {s === 'before' ? 'Before' : 'After'}
          </label>
        ))}
      </fieldset>
      <div className="flex items-center justify-between gap-2">
        <PageWeeks
          label="Earlier weeks"
          atEnd={from === 0}
          onClick={() => setPaged(clampWindow(data.weeks, from - PHONE_WEEKS))}
        />
        <PageWeeks
          label="Later weeks"
          atEnd={to >= data.weeks.length}
          onClick={() => setPaged(clampWindow(data.weeks, from + PHONE_WEEKS))}
        />
      </div>
      {side === 'before' ? before : after}
    </section>
  );
}

/** `aria-disabled` at the end, so the press that reaches it keeps focus (rule 471). */
function PageWeeks(props: { label: string; atEnd: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-disabled={props.atEnd || undefined}
      onClick={() => !props.atEnd && props.onClick()}
      className={`min-h-[44px] rounded-lg border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 aria-disabled:text-p1-text-3 ${FOCUS_RING}`}
    >
      {props.label}
    </button>
  );
}
