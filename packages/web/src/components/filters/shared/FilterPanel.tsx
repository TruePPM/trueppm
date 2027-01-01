import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type MutableRefObject,
  type Ref,
} from 'react';
import { ChevronDownIcon, XMarkIcon } from '@/components/Icons';
import { Button } from '@/components/Button';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { labelDotStyle } from '@/lib/labelColors';
import { GOVERNANCE_CLASSES, governanceLabel } from '@/lib/taskClassification';
import { STATUS_FACET_ORDER, statusDisplayName } from '@/components/filters/statusFilter';
import { MAX_QUERY_LENGTH, OWNER_ME, type SharedFilters } from './sharedFilters';
import { SavedViewsSection } from '@/features/savedViews/SavedViewsSection';
import type { SavedViews } from '@/features/savedViews/useSavedViews';
import type { FilterOption, ViewFilters } from './useViewFilters';

const SEARCH_DEBOUNCE_MS = 250;
/** Above this many options a field gets its own "Find…" box. */
const FIND_THRESHOLD = 8;

const ROW =
  'flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 md:min-h-9 md:[@media(pointer:coarse)]:min-h-11';

/** A titled group inside the panel. */
export function FilterSection({
  title,
  note,
  headingRef,
  children,
}: {
  title: string;
  note?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="border-t border-p1-hairline py-2">
      <h3
        id={id}
        ref={headingRef}
        tabIndex={headingRef ? -1 : undefined}
        className={`m-0 rounded px-2 py-1 text-xs font-semibold text-p1-text-2 ${FOCUS_RING}`}
      >
        {title}
        {note && <span className="font-normal"> · {note}</span>}
      </h3>
      {children}
    </section>
  );
}

/** One checkbox (or radio) line. Also used by a view for its "This view only" toggles. */
export function FilterCheck({
  checked,
  onChange,
  children,
  count,
  type = 'checkbox',
  name,
}: {
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
  count?: number;
  type?: 'checkbox' | 'radio';
  name?: string;
}) {
  return (
    <label className={`${ROW} cursor-pointer`}>
      <input
        type={type}
        name={name}
        checked={checked}
        onChange={onChange}
        className={`h-4 w-4 shrink-0 accent-p1-brand ${FOCUS_RING}`}
      />
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">{children}</span>
      {count !== undefined && (
        <span className="text-xs tabular-nums text-p1-text-2">
          {count}
          <span className="sr-only"> {count === 1 ? 'task' : 'tasks'}</span>
        </span>
      )}
    </label>
  );
}

/** A field row that opens its picker in place. */
function Field({
  label,
  summary,
  open,
  onToggle,
  children,
}: {
  label: string;
  summary: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={onToggle}
        className={`${ROW} ${FOCUS_RING}`}
      >
        <span className="font-medium">{label}</span>
        <span className="min-w-0 flex-1 truncate text-right text-p1-text-2">{summary}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className={`h-4 w-4 shrink-0 text-p1-text-2 ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <div id={id} role="group" aria-label={label} className="pl-2">
          {children}
        </div>
      )}
    </div>
  );
}

function OptionList({
  label,
  options,
  isChecked,
  onPick,
  empty,
  radioName,
  note,
}: {
  label: string;
  options: FilterOption[];
  isChecked: (id: string) => boolean;
  onPick: (id: string) => void;
  empty: string;
  radioName?: string;
  note?: (id: string) => string | null;
}) {
  const [find, setFind] = useState('');
  const needle = find.trim().toLowerCase();
  const visible = needle ? options.filter((o) => o.name.toLowerCase().includes(needle)) : options;
  if (options.length === 0) return <p className="m-0 px-2 py-2 text-xs text-p1-text-2">{empty}</p>;
  return (
    <>
      {options.length > FIND_THRESHOLD && (
        <input
          type="search"
          aria-label={`Find in ${label.toLowerCase()}`}
          placeholder="Find…"
          value={find}
          onChange={(e) => setFind(e.target.value)}
          className={`mb-1 h-9 w-full rounded-md border border-p1-hairline bg-p1-surface-1 px-2 text-sm text-p1-text-1 max-md:h-11 ${FOCUS_RING}`}
        />
      )}
      {visible.map((o) => {
        const why = note?.(o.id) ?? null;
        return (
          <FilterCheck
            key={o.id}
            type={radioName ? 'radio' : 'checkbox'}
            name={radioName}
            checked={isChecked(o.id)}
            onChange={() => onPick(o.id)}
            count={o.count}
          >
            {o.color !== undefined && (
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={labelDotStyle(o.color)}
              />
            )}
            <span className="truncate">{o.name}</span>
            {why && <span className="text-xs text-p1-text-2">⊘ {why}</span>}
          </FilterCheck>
        );
      })}
      {visible.length === 0 && (
        <p className="m-0 px-2 py-2 text-xs text-p1-text-2">Nothing matches that.</p>
      )}
    </>
  );
}

type FieldKey = 'owner' | 'status' | 'label' | 'governance' | 'sprint' | 'epic';

const toggleIn = <T,>(list: readonly T[], value: T): T[] =>
  list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

/**
 * The filter panel's contents, shared by the desktop popover and the phone sheet.
 * Owner starts open so filtering by a person takes two presses from the toolbar.
 */
export function FilterPanel({
  view,
  headingId,
  focus,
  viewOnly,
  savedViews,
  phone,
  onClose,
  flushRef,
}: {
  view: ViewFilters;
  headingId: string;
  /** Where focus lands when the panel opens. */
  focus: 'search' | 'active' | 'none';
  viewOnly?: ReactNode;
  savedViews?: SavedViews;
  phone: boolean;
  onClose: () => void;
  /** Filled with "write the typed search now", for whoever closes the panel. */
  flushRef: MutableRefObject<() => void>;
}) {
  const { filters, entries, options, update, capability } = view;
  const [field, setField] = useState<FieldKey | null>('owner');
  const radioGroup = useId();

  // Typed text is held here and written to the URL after it settles.
  const [draft, setDraft] = useState(filters.q);
  const written = useRef(filters.q);
  useEffect(() => {
    // The URL changed under the box (a chip removed, Clear all, Undo).
    if (filters.q !== written.current) {
      written.current = filters.q;
      setDraft(filters.q);
    }
  }, [filters.q]);
  useEffect(() => {
    const q = draft.trim();
    if (q === written.current) return undefined;
    const timer = setTimeout(() => {
      written.current = q;
      update((current) => ({ ...current, q }));
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft, update]);

  // Closing unmounts the panel and takes the timer with it. Done on close rather than on
  // unmount, which also happens on navigation, where a write would undo the move.
  useEffect(() => {
    flushRef.current = () => {
      const q = draft.trim();
      if (q === written.current) return;
      written.current = q;
      update((current) => ({ ...current, q }));
    };
  });

  const searchRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus === 'search') searchRef.current?.focus();
    if (focus === 'active') activeRef.current?.focus();
  }, [focus]);

  const fieldProps = (key: FieldKey, label: string, count: number, single?: string) => ({
    label,
    open: field === key,
    onToggle: () => setField(field === key ? null : key),
    summary: single ?? (count === 0 ? 'Any' : `${count} selected`),
  });
  const setSingle = (key: 'sprint' | 'epic', id: string) =>
    update((current) => ({ ...current, [key]: id === '' ? null : id }));
  const any = (name: string): FilterOption => ({ id: '', name });
  const labelOf = (key: 'sprint' | 'epic') => entries.find((e) => e.key === key)?.shortLabel;

  const preset = (label: string, pressed: boolean, onPress: () => void, shortcut?: string) => (
    <button
      type="button"
      aria-pressed={pressed}
      aria-keyshortcuts={shortcut}
      onClick={onPress}
      className={`inline-flex h-9 items-center gap-1.5 rounded-full border border-p1-hairline px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-pressed:border-p1-brand aria-pressed:bg-p1-brand-tint max-md:h-11 md:[@media(pointer:coarse)]:h-11 ${FOCUS_RING}`}
    >
      <span aria-hidden="true">{pressed ? '✓' : ''}</span>
      {label}
      {shortcut && !phone && (
        <kbd aria-hidden="true" className="font-mono text-xs text-p1-text-2">
          {shortcut}
        </kbd>
      )}
    </button>
  );
  const flip = (key: 'overdue' | 'critical' | 'blocked' | 'leaf') =>
    update((current: SharedFilters) => ({ ...current, [key]: !current[key] }));

  const clear = (
    <button
      type="button"
      aria-disabled={entries.length === 0}
      onClick={() => {
        // Typed text that has not settled is cleared too, not flushed on close.
        written.current = draft.trim();
        setDraft('');
        view.clearAll();
        if (entries.length > 0) onClose();
      }}
      className={`h-9 rounded-md px-2 text-sm font-semibold text-p1-text-1 underline aria-disabled:font-normal aria-disabled:text-p1-text-2 aria-disabled:no-underline max-md:h-11 ${FOCUS_RING}`}
    >
      Clear all
    </button>
  );
  const settled = view.status === 'ready' || view.status === 'idle';

  return (
    <div className="px-2">
      <header className="flex items-start gap-2 px-2 py-2">
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="m-0 text-sm font-semibold text-p1-text-1">
            Filters <span className="font-normal text-p1-text-2">· {entries.length} active</span>
          </h2>
          <p className="m-0 text-xs text-p1-text-2">Applies to Grid, Board and Schedule</p>
        </div>
        {phone && clear}
      </header>

      <input
        ref={searchRef}
        type="search"
        aria-label="Search tasks"
        placeholder="Search tasks…"
        maxLength={MAX_QUERY_LENGTH}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        className={`mb-2 h-9 w-full rounded-md border border-p1-hairline bg-p1-surface-1 px-2.5 text-sm text-p1-text-1 placeholder:text-p1-text-2 max-md:h-11 ${FOCUS_RING}`}
      />

      <div role="group" aria-label="Presets" className="flex flex-wrap gap-2 px-1 pb-2">
        {preset('Mine', filters.owner.includes(OWNER_ME), view.toggleMine, 'M')}
        {preset('Overdue', filters.overdue, () => flip('overdue'))}
        {preset('Critical', filters.critical, () => flip('critical'))}
      </div>

      {savedViews && (
        <SavedViewsSection
          views={savedViews}
          onOpened={() => {
            // Typed text that has not settled gives way to the view, not the reverse.
            written.current = draft.trim();
            onClose();
          }}
        />
      )}

      {entries.length > 0 && (
        <FilterSection title="Active" headingRef={activeRef}>
          <ul className="m-0 list-none p-0">
            {entries.map((entry) => (
              <li
                key={entry.id}
                className="flex min-h-11 items-center gap-2 px-2 text-sm md:min-h-9"
              >
                <span className="min-w-0 flex-1 truncate text-p1-text-1">{entry.label}</span>
                {entry.inactiveReason && (
                  <span className="text-xs text-p1-text-2">⊘ {entry.inactiveReason}</span>
                )}
                <button
                  type="button"
                  aria-label={`Remove ${entry.accessibleName}`}
                  onClick={() => {
                    (searchRef.current ?? view.filterButtonRef.current)?.focus();
                    view.removeEntry(entry);
                  }}
                  className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-p1-text-2 hover:text-p1-text-1 max-md:h-11 max-md:w-11 ${FOCUS_RING}`}
                >
                  <XMarkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </FilterSection>
      )}

      <FilterSection title="Shared fields">
        <Field {...fieldProps('owner', 'Owner', filters.owner.length)}>
          <OptionList
            label="Owner"
            options={options.owner}
            isChecked={(id) => filters.owner.includes(id)}
            onPick={(id) => update((c) => ({ ...c, owner: toggleIn(c.owner, id) }))}
            empty="No people on this project yet."
          />
        </Field>
        <Field {...fieldProps('status', 'Status', filters.status.length)}>
          <OptionList
            label="Status"
            options={STATUS_FACET_ORDER.map((s) => ({
              id: s,
              name: statusDisplayName(s),
              count: view.statusCounts.get(s) ?? 0,
            }))}
            isChecked={(id) => (filters.status as string[]).includes(id)}
            onPick={(id) =>
              update((c) => {
                const next = toggleIn<string>(c.status, id);
                return { ...c, status: STATUS_FACET_ORDER.filter((s) => next.includes(s)) };
              })
            }
            empty=""
            note={(id) => capability.cannotApply('status', id)}
          />
        </Field>
        <Field {...fieldProps('label', 'Label', filters.label.length)}>
          <OptionList
            label="Label"
            options={options.label}
            isChecked={(id) => filters.label.includes(id)}
            onPick={(id) => update((c) => ({ ...c, label: toggleIn(c.label, id) }))}
            empty="No labels on this project yet."
          />
        </Field>
        <Field {...fieldProps('governance', 'Governance label', filters.governance.length)}>
          <OptionList
            label="Governance label"
            options={GOVERNANCE_CLASSES.map((g) => ({
              id: g,
              name: governanceLabel(g),
              count: view.governanceCounts.get(g) ?? 0,
            }))}
            isChecked={(id) => (filters.governance as string[]).includes(id)}
            onPick={(id) =>
              update((c) => {
                const next = toggleIn<string>(c.governance, id);
                return { ...c, governance: GOVERNANCE_CLASSES.filter((g) => next.includes(g)) };
              })
            }
            empty=""
          />
        </Field>
        <Field {...fieldProps('sprint', 'Sprint', 0, labelOf('sprint'))}>
          <OptionList
            label="Sprint"
            radioName={`${radioGroup}-sprint`}
            options={[
              any(capability.ownsSprint ? 'Board default' : 'Any sprint'),
              ...options.sprint,
            ]}
            isChecked={(id) => (filters.sprint ?? '') === id}
            onPick={(id) => setSingle('sprint', id)}
            empty=""
          />
        </Field>
        <Field {...fieldProps('epic', 'Epic', 0, labelOf('epic'))}>
          <OptionList
            label="Epic"
            radioName={`${radioGroup}-epic`}
            options={options.epic.length > 0 ? [any('Any epic'), ...options.epic] : []}
            isChecked={(id) => (filters.epic ?? '') === id}
            onPick={(id) => setSingle('epic', id)}
            empty="No epics on this project yet."
          />
        </Field>
        <FilterCheck checked={filters.overdue} onChange={() => flip('overdue')}>
          Overdue only
        </FilterCheck>
        <FilterCheck checked={filters.critical} onChange={() => flip('critical')}>
          Critical only
        </FilterCheck>
        <FilterCheck checked={filters.blocked} onChange={() => flip('blocked')}>
          Blocked only
        </FilterCheck>
        <FilterCheck checked={filters.leaf} onChange={() => flip('leaf')}>
          No phases or subtasks
        </FilterCheck>
      </FilterSection>

      {viewOnly && (
        <FilterSection title="This view only" note="not carried">
          {viewOnly}
        </FilterSection>
      )}

      <footer className="sticky bottom-0 flex items-center border-t border-p1-hairline bg-p1-surface-1 py-2">
        {phone ? (
          <Button onClick={onClose} className={`w-full ${PAGE_BUTTON}`}>
            {settled
              ? `Show ${view.matching} ${view.matching === 1 ? 'task' : 'tasks'}`
              : 'Show tasks'}
          </Button>
        ) : (
          clear
        )}
      </footer>
    </div>
  );
}
