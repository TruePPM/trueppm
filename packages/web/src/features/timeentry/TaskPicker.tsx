import { useEffect, useId, useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import { SearchIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import { useMyWorkWithOfflineSnapshot } from '@/features/pwa/useMyWorkWithOfflineSnapshot';
import { useOmniSearch } from '@/hooks/useOmniSearch';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useRecentTasks } from '@/hooks/useRecentTasks';
import type { LogTimeTask } from './timeEditStore';

/** Tasks offered before anything is typed. */
const MAX_SUGGESTED = 5;

/** The server searches from two characters. */
const SEARCH_MIN_CHARS = 2;

/** Shown before anything is typed: recent tasks, or assigned ones for a first entry. */
function useKnownTasks(): { suggested: LogTimeTask[]; known: LogTimeTask[]; loading: boolean } {
  const recent = useRecentTasks();
  // With the saved copy, so a cold offline launch still has tasks to log to.
  const work = useMyWorkWithOfflineSnapshot();
  const recentTasks = useMemo(
    () =>
      (recent.data ?? []).map((t) => ({
        id: t.task,
        name: t.name,
        ref: t.ref,
        projectId: t.project,
        projectName: t.project_name,
      })),
    [recent.data],
  );
  const assigned = useMemo(
    () =>
      (work.data?.pages ?? [])
        .flatMap((page) => page?.results ?? [])
        // A phase takes no time of its own.
        .filter((t) => !t.is_phase)
        .map((t) => ({
          id: t.id,
          name: t.name,
          ref: t.qualified_id ?? t.short_id_display ?? null,
          projectId: t.project_id,
          projectName: t.project_name,
        })),
    [work.data],
  );
  return useMemo(() => {
    const recentIds = new Set(recentTasks.map((t) => t.id));
    return {
      suggested: (recentTasks.length > 0 ? recentTasks : recent.isLoading ? [] : assigned).slice(
        0,
        MAX_SUGGESTED,
      ),
      known: [...recentTasks, ...assigned.filter((t) => !recentIds.has(t.id))],
      loading: recent.isLoading || (recentTasks.length === 0 && work.isLoading),
    };
  }, [recentTasks, assigned, recent.isLoading, work.isLoading]);
}

/**
 * Pick the task to log to (ADR-1810 §1): up to five recent tasks, then a search of every
 * project the person is in.
 */
export function TaskPicker({
  onPick,
  inputRef,
}: {
  onPick: (task: LogTimeTask) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const id = useId();
  const online = useOnlineStatus();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const { suggested, known, loading } = useKnownTasks();

  const typed = query.trim();
  const searching = online && typed.length >= SEARCH_MIN_CHARS;
  const search = useOmniSearch(typed, searching, 'task');
  const options = useMemo(() => {
    if (!typed) return suggested;
    const needle = typed.toLowerCase();
    const local = known.filter(
      (t) => t.name.toLowerCase().includes(needle) || t.ref?.toLowerCase().includes(needle),
    );
    const shown = new Set(local.map((t) => t.id));
    const found = (searching ? (search.data ?? []) : [])
      .filter((hit) => !shown.has(hit.id))
      .map((hit) => ({
        id: hit.id,
        name: hit.title,
        projectId: hit.project_id,
        projectName: hit.project_name,
      }));
    return [...local, ...found];
  }, [typed, suggested, known, searching, search.data]);

  const activeId = options[active] ? `${id}-${options[active].id}` : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  let status = '';
  if (options.length === 0) {
    if (searching && search.isError) status = 'The search didn’t work. Try again in a moment.';
    else if (searching && !search.isFetched) status = 'Searching your projects…';
    else if (!online) status = 'You’re offline, and no matching task is saved on this device.';
    else if (typed.length > 0 && typed.length < SEARCH_MIN_CHARS) {
      // The search has not run, so nothing can be said about what matches.
      status = `Type ${SEARCH_MIN_CHARS} or more characters to search your projects.`;
    } else if (typed) status = `No tasks match “${typed}” in your projects.`;
    else if (loading) status = 'Loading your recent tasks…';
    else status = 'Search to log time to any task in your projects.';
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (options.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const from = active === -1 && step === -1 ? 0 : active;
      setActive((from + step + options.length) % options.length);
    } else if (event.key === 'Enter') {
      // Never submits the form: there is no task to log to yet.
      event.preventDefault();
      if (options[active]) onPick(options[active]);
    }
  };

  return (
    <div>
      <label htmlFor={`${id}-input`} className="mb-1 block text-xs text-p1-text-2">
        Task
      </label>
      <div className="relative">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-p1-text-2"
        />
        <input
          ref={inputRef}
          id={`${id}-input`}
          type="text"
          role="combobox"
          autoComplete="off"
          placeholder="Search tasks"
          aria-autocomplete="list"
          aria-expanded={options.length > 0}
          aria-controls={`${id}-list`}
          aria-activedescendant={activeId}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            // With something typed Enter takes the first match; with nothing typed it
            // must not log to a task nobody looked at.
            setActive(event.target.value.trim() ? 0 : -1);
          }}
          onKeyDown={onKeyDown}
          className={`h-11 w-full rounded-md border border-p1-hairline-strong bg-p1-surface-1 pl-9 pr-3 text-base text-p1-text-1 placeholder:text-p1-text-2 md:text-sm ${FOCUS_RING}`}
        />
      </div>
      <ul
        id={`${id}-list`}
        role="listbox"
        aria-label={typed ? 'Matching tasks' : 'Recent tasks'}
        className={
          options.length > 0
            ? 'mt-1 max-h-56 divide-y divide-p1-hairline overflow-y-auto rounded-md border border-p1-hairline-strong'
            : 'sr-only'
        }
      >
        {options.map((task, index) => (
          // The input keeps focus and handles the keys (aria-activedescendant).
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events
          <li
            key={task.id}
            id={`${id}-${task.id}`}
            role="option"
            aria-selected={index === active}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(task)}
            className={`flex min-h-[44px] cursor-pointer items-center justify-between gap-3 px-3 py-1 text-sm hover:bg-p1-surface-2 ${index === active ? 'bg-p1-brand-tint' : ''}`}
          >
            <span className="line-clamp-2 min-w-0 break-words text-p1-text-1" title={task.name}>
              {task.name}
            </span>
            {task.projectName && (
              <span
                className="min-w-0 max-w-[45%] shrink-0 truncate text-xs text-p1-text-2"
                title={task.projectName}
              >
                {task.projectName}
              </span>
            )}
          </li>
        ))}
      </ul>
      <p role="status" className="mt-2 text-sm text-p1-text-2 empty:sr-only">
        {status}
      </p>
    </div>
  );
}
