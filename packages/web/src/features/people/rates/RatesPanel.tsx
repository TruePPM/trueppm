import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Banner } from '@/components/page2/Banner';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { StatusChip } from '@/components/page2/StatusChip';
import { FOCUS_RING } from '@/components/page2/classes';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import type { MyRateEditorGrant } from '@/hooks/useCurrentUser';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { formatHours, formatMoney } from '@/lib/formatMoney';
import { jobRolesInUse } from '../jobRoles';
import { PersonLink } from '../PersonLink';
import { usePersonLinks } from '../usePersonLinks';
import { GrantOnDesktopNote } from './GrantOnDesktopNote';
import { RateEditor } from './RateEditor';
import {
  useRateCoverage,
  useRateRows,
  type RateChange,
  type RateCoverage,
  type RateRow,
} from './useRates';

const CHIP = `inline-flex h-11 items-center gap-1.5 rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-pressed:border-p1-brand aria-pressed:bg-p1-brand-tint ${FOCUS_RING}`;

const FIELD = `h-11 rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 ${FOCUS_RING}`;
/** Job role filter values: `''` is every role, and a role is prefixed so it can't collide. */
const NO_ROLE = 'none';
const roleValue = (role: string) => (role.trim() ? `role:${role.trim()}` : NO_ROLE);

export interface RatesPanelProps {
  isAdmin: boolean;
  /** Set when the viewer is here through a Rate editor grant. */
  grant: MyRateEditorGrant | null;
}

/**
 * People › Rates (#4810, #4849): one current hourly rate per catalog resource.
 *
 * Every figure is the server's. Rates have no history and no start date (ADR-1324), so
 * nothing here offers or implies one.
 */
export function RatesPanel({ isAdmin, grant }: RatesPanelProps) {
  const phone = useBreakpoint() === 'sm';
  const [missingOnly, setMissingOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  // "Edit in Rates" on a Directory record names the person (#5590). Read on mount:
  // the filters start clear, so none of them can hide that row.
  const [params] = useSearchParams();
  const [target] = useState(() => params.get('person'));
  const [showDeactivated, setShowDeactivated] = useState(() => params.get('deactivated') === '1');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const rowsQuery = useRateRows(isAdmin && showDeactivated);
  const coverage = useRateCoverage();
  const filterRef = useRef<HTMLButtonElement>(null);
  // The row's button unmounts while its editor is open, so focus is handed back when
  // the button mounts again rather than at the moment the editor closes.
  const returnFocusTo = useRef<string | null>(target);

  if (rowsQuery.isLoading || coverage.isLoading) {
    return <LoadingSkeleton label="Loading rates…" variant="rows" rows={5} />;
  }
  if (!rowsQuery.data || !coverage.data) {
    return (
      <QueryErrorState
        variant="inline"
        message="Rates didn’t load."
        error={rowsQuery.error ?? coverage.error}
        onRetry={() => {
          void rowsQuery.refetch();
          void coverage.refetch();
        }}
      />
    );
  }

  const { currency } = coverage.data;
  const missing = rowsQuery.data.filter((r) => r.cost_rate == null);
  const needle = search.trim().toLocaleLowerCase();
  const matches = (r: RateRow) =>
    r.name.toLocaleLowerCase().includes(needle) && (role === '' || roleValue(r.job_role) === role);
  // A row being edited stays put, whatever the filters or a refetch now say about it.
  const rows = rowsQuery.data.filter(
    (r) => r.id === editingId || (matches(r) && (!missingOnly || r.cost_rate == null)),
  );
  const editing = rowsQuery.data.find((r) => r.id === editingId);
  const filtering = needle !== '' || role !== '';
  const roles = jobRolesInUse(rowsQuery.data).map((name) => ({
    value: roleValue(name),
    label: name,
  }));
  if (role === NO_ROLE || rowsQuery.data.some((r) => !r.job_role.trim())) {
    roles.push({ value: NO_ROLE, label: 'No role set' });
  }
  // Keep the chosen role listed after the last person leaves it.
  if (role !== '' && !roles.some((o) => o.value === role)) {
    roles.push({ value: role, label: role.slice('role:'.length) });
  }

  const close = () => {
    if (editing && !matches(editing)) {
      // Filtered out while it was open: the row goes, so its button can't take focus.
      searchRef.current?.focus();
    } else {
      returnFocusTo.current = editingId;
    }
    setEditingId(null);
  };
  const onSaved = (row: RateRow, change: RateChange) => {
    const after = change.cost_rate_after;
    setSaved(
      after === null
        ? `Saved. ${row.name} has no rate.`
        : `Saved. ${row.name} costs ${formatMoney(after, change.currency)}/h.`,
    );
    close();
    if (missingOnly) {
      // The row is about to leave the list, so its button cannot hold focus.
      returnFocusTo.current = null;
      filterRef.current?.focus();
    }
  };
  const rateButton = (row: RateRow) => (
    <RateButton
      row={row}
      currency={currency}
      onOpen={() => {
        setSaved('');
        setEditingId(row.id);
      }}
      takeFocus={() => {
        if (returnFocusTo.current !== row.id) return false;
        returnFocusTo.current = null;
        return true;
      }}
    />
  );
  const editor = (row: RateRow) => (
    <RateEditor
      key={row.id}
      row={row}
      currency={currency}
      onCancel={close}
      onSaved={(change) => onSaved(row, change)}
    />
  );

  return (
    <div className="flex flex-col gap-3">
      {!isAdmin && grant && <GrantBanner grant={grant} />}
      <CoverageLine coverage={coverage.data} />
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={searchRef}
          type="search"
          aria-label="Search by name"
          placeholder="Search by name…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className={`${FIELD} w-full sm:w-56`}
        />
        <select
          aria-label="Job role"
          value={role}
          onChange={(e) => setRole(e.target.value)}
          className={`${FIELD} w-full min-w-0 sm:w-auto sm:max-w-xs`}
        >
          <option value="">All job roles</option>
          {roles.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <button
          ref={filterRef}
          type="button"
          aria-pressed={missingOnly}
          onClick={() => setMissingOnly((on) => !on)}
          className={CHIP}
        >
          Missing rate · {missing.length}
        </button>
        {isAdmin && (
          <button
            type="button"
            aria-pressed={showDeactivated}
            onClick={() => setShowDeactivated((on) => !on)}
            className={CHIP}
          >
            Show deactivated
          </button>
        )}
      </div>
      <p role="status" className="m-0 text-sm text-p1-text-2 empty:hidden">
        {saved}
      </p>
      {target && !rowsQuery.isFetching && !rowsQuery.data.some((r) => r.id === target) && (
        <p className="m-0 text-sm text-p1-text-2">The person you opened isn’t in this list.</p>
      )}
      {/* Always mounted, so a screen reader hears the count change. */}
      <p role="status" className="m-0 text-xs text-p1-text-2 empty:hidden">
        {filtering ? `Showing ${rows.length} of ${rowsQuery.data.length} people.` : ''}
      </p>
      {rows.length === 0 ? (
        <p className="m-0 text-sm text-p1-text-2">
          {filtering
            ? 'No people match these filters.'
            : missingOnly
              ? 'Nobody is missing a rate.'
              : 'No one is in the Directory yet. Add people there, then set their rates here.'}
        </p>
      ) : phone ? (
        <ul aria-label="Rates" className="m-0 flex list-none flex-col p-0">
          {rows.map((row) => (
            <li
              key={row.id}
              className="flex items-center justify-between gap-3 border-b border-p1-hairline py-1"
            >
              <Person row={row} />
              {rateButton(row)}
            </li>
          ))}
        </ul>
      ) : (
        <table className="w-full border-collapse text-left text-sm">
          <caption className="sr-only">Hourly rate per person</caption>
          <thead>
            <tr className="border-b border-p1-hairline text-xs text-p1-text-2">
              <th scope="col" className="py-2 pr-3 font-medium">
                Person
              </th>
              <th scope="col" className="py-2 font-medium">
                Hourly rate
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-p1-hairline align-top">
                <th scope="row" className="w-1/3 py-2 pr-3 font-normal">
                  <Person row={row} />
                </th>
                <td className="py-1">{row.id === editingId ? editor(row) : rateButton(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {phone && <GrantOnDesktopNote />}
      {phone && editing && (
        <RateSheet name={editing.name} onClose={close}>
          {editor(editing)}
        </RateSheet>
      )}
    </div>
  );
}

function RateSheet({
  name,
  onClose,
  children,
}: {
  name: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <BottomSheet isOpen onClose={onClose} titleId={titleId}>
      <div className="flex flex-col gap-3 p-4">
        <h2 id={titleId} className="m-0 text-base font-semibold text-p1-text-1">
          {name}
        </h2>
        {children}
      </div>
    </BottomSheet>
  );
}

function Person({ row }: { row: RateRow }) {
  const links = usePersonLinks();
  return (
    <span className="flex min-w-0 flex-col">
      <span className="flex flex-wrap items-center gap-2 text-p1-text-1">
        {/* The Directory cannot open a deactivated person by link (the read 404s). */}
        <PersonLink
          to={row.is_deleted ? null : links.directory(row.id)}
          className="inline-block py-2.5 -my-2.5"
        >
          {row.name}
        </PersonLink>
        {row.is_deleted && <StatusChip tone="neutral" label="Deactivated" />}
      </span>
      {row.job_role && <span className="text-xs text-p1-text-2">{row.job_role}</span>}
    </span>
  );
}

function RateButton({
  row,
  currency,
  onOpen,
  takeFocus,
}: {
  row: RateRow;
  currency: string;
  onOpen: () => void;
  takeFocus: () => boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  // Runs after every commit on purpose: on a phone this button never unmounts, so a
  // mount-only effect would miss the sheet closing.
  useEffect(() => {
    if (takeFocus()) ref.current?.focus();
  });
  const rate = row.cost_rate == null ? null : `${formatMoney(row.cost_rate, currency)}/h`;
  return (
    <button
      ref={ref}
      type="button"
      onClick={onOpen}
      aria-label={rate ? `Edit rate for ${row.name}, ${rate}` : `Add rate for ${row.name}`}
      className={`inline-flex h-11 min-w-[44px] shrink-0 items-center rounded-md border px-3 text-sm hover:bg-p1-surface-2 ${FOCUS_RING} ${
        rate
          ? 'border-transparent font-mono tabular-nums text-p1-text-1 hover:border-p1-hairline'
          : 'border-dashed border-p1-hairline-strong text-p1-text-2'
      }`}
    >
      {rate ?? 'Add rate'}
    </button>
  );
}

function CoverageLine({ coverage }: { coverage: RateCoverage }) {
  if (Number(coverage.logged_hours) === 0) {
    return <p className="m-0 text-sm text-p1-text-2">No project hours are logged yet.</p>;
  }
  return (
    <div data-testid="rate-coverage" className="text-sm text-p1-text-2">
      <span className="text-p1-text-1">
        {formatHours(coverage.priced_hours)} of {formatHours(coverage.logged_hours)} logged hours
        have a rate.
      </span>{' '}
      <DefinitionTip
        term="Priced hours"
        definition={coverage.definitions.priced_hours}
        asOf={coverage.as_of}
      />
    </div>
  );
}

function GrantBanner({ grant }: { grant: MyRateEditorGrant }) {
  const { formatInstantDate } = useUserDateFormat();
  const on = formatInstantDate(grant.granted_at, 'medium');
  return (
    <Banner tone="info" data-testid="rate-editor-banner">
      You’re a Rate editor for everyone in the Directory. Granted{' '}
      {grant.granted_by_name ? `by ${grant.granted_by_name} ` : ''}on {on}. A new rate re-prices
      hours already logged as well as new ones.
    </Banner>
  );
}
