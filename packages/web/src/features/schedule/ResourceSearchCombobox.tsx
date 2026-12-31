import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useResourceSearch } from '@/hooks/useResourceSearch';
import { useSkillFitSearch } from '@/hooks/useSkillFitSearch';
import { SkillChip } from '@/features/roster/SkillChip';
import { KindTile } from '@/features/resources/KindTile';
import type { ResourceKind } from '@/api/types';
import type { ResourceWithSkillFit } from '@/types';

export interface ResourceSearchComboboxProps {
  onSelect: (resourceId: string, resourceName: string, resourceKind?: ResourceKind) => void;
  onDismiss: () => void;
  /**
   * When provided, the combobox fetches skill-fit annotations for this task
   * and groups results into Best fit / Partial fit / No skill match.
   */
  taskId?: string;
  /** Resources to leave out of the list, for example those already on the task. */
  excludeIds?: readonly string[];
  /** Accessible name of the input. */
  label?: string;
}

export function ResourceSearchCombobox({
  onSelect,
  onDismiss,
  taskId,
  excludeIds = [],
  label = 'Search resources',
}: ResourceSearchComboboxProps) {
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);

  // Debounce 200ms
  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(query), 200);
    return () => clearTimeout(id);
  }, [query]);

  // Preload first 20 on mount (empty query)
  const flatSearch = useResourceSearch(debouncedQuery);
  const fitSearch = useSkillFitSearch(debouncedQuery, taskId ?? '');

  const isSkillMode = Boolean(taskId);

  // Flat list of options (for non-skill mode and for keyboard index tracking).
  const offered = <T extends { id: string }>(rows: T[] = []) =>
    rows.filter((r) => !excludeIds.includes(r.id));
  const flatMatches = offered(flatSearch.data);
  const flatResults = flatMatches.slice(0, 20);
  const fitResults = {
    exact: offered(fitSearch.data?.exact),
    partial: offered(fitSearch.data?.partial),
    missing: offered(fitSearch.data?.missing),
  };

  // Build a flat ordered list for keyboard nav: exact → partial → missing.
  const skillGroups: { label: string; items: ResourceWithSkillFit[] }[] = isSkillMode
    ? [
        { label: 'Best fit', items: fitResults.exact },
        { label: 'Partial fit', items: fitResults.partial },
        { label: 'No skill match', items: fitResults.missing },
      ].filter((g) => g.items.length > 0)
    : [];

  const flatSkillItems: ResourceWithSkillFit[] = [
    ...fitResults.exact,
    ...fitResults.partial,
    ...fitResults.missing,
  ];

  const totalCount = isSkillMode ? flatSkillItems.length : flatResults.length;
  const isTruncated = isSkillMode
    ? Boolean(fitSearch.data?.isTruncated)
    : flatMatches.length > flatResults.length;

  // Auto-focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Reset active index when results change
  useEffect(() => {
    setActiveIndex(-1);
  }, [debouncedQuery]);

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIndex((prev) => Math.min(prev + 1, totalCount - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIndex((prev) => Math.max(prev - 1, 0));
        break;
      case 'Enter':
        e.preventDefault();
        if (activeIndex >= 0) {
          if (isSkillMode) {
            const r = flatSkillItems[activeIndex];
            if (r) onSelect(r.id, r.name, r.kind);
          } else {
            const r = flatResults[activeIndex];
            if (r) onSelect(r.id, r.name, r.kind);
          }
        }
        break;
      case 'Escape':
        e.preventDefault();
        // The host drawer closes on an Escape that reaches the document; this one only
        // closes the picker (rule 489).
        e.stopPropagation();
        onDismiss();
        break;
    }
  }

  const activeOptionId =
    activeIndex >= 0 && activeIndex < totalCount ? `${listboxId}-option-${activeIndex}` : undefined;

  return (
    <div className="relative">
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={totalCount > 0}
        aria-controls={listboxId}
        aria-activedescendant={activeOptionId}
        aria-label={label}
        placeholder="Search resources…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={handleKeyDown}
        className="w-full text-xs border border-neutral-border rounded-control px-2 py-1
          bg-neutral-surface text-neutral-text-primary placeholder:text-neutral-text-secondary
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
      />

      {totalCount > 0 && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Resource options"
          className="absolute left-0 right-0 top-full mt-1 z-50
            max-h-56 overflow-y-auto
            border border-neutral-border rounded-card
            bg-neutral-surface-raised"
        >
          {isSkillMode ? (
            <SkillGroupedOptions
              groups={skillGroups}
              flatItems={flatSkillItems}
              activeIndex={activeIndex}
              listboxId={listboxId}
              onSelect={onSelect}
            />
          ) : (
            flatResults.map((r, i) => (
              <li
                key={r.id}
                id={`${listboxId}-option-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                onPointerDown={(e) => {
                  e.preventDefault();
                  onSelect(r.id, r.name, r.kind);
                }}
                className={[
                  'flex items-center gap-2 px-2 py-1.5 text-xs cursor-pointer',
                  'text-neutral-text-primary',
                  i === activeIndex
                    ? 'bg-brand-primary/10 text-brand-primary'
                    : 'hover:bg-neutral-surface',
                ].join(' ')}
              >
                <KindTile kind={r.kind} size={22} />
                {r.name}
              </li>
            ))
          )}
          {isTruncated && (
            <li role="presentation" className="px-2 py-1.5 text-xs text-neutral-text-secondary">
              Showing the first {totalCount}. Type to narrow the list.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skill-grouped options
// ---------------------------------------------------------------------------

interface SkillGroupedOptionsProps {
  groups: { label: string; items: ResourceWithSkillFit[] }[];
  flatItems: ResourceWithSkillFit[];
  activeIndex: number;
  listboxId: string;
  onSelect: (id: string, name: string, kind?: ResourceKind) => void;
}

function SkillGroupedOptions({
  groups,
  flatItems,
  activeIndex,
  listboxId,
  onSelect,
}: SkillGroupedOptionsProps) {
  return (
    <>
      {groups.map((group) => (
        <li key={group.label} role="presentation">
          {/* Group header — not a listbox option. Names the role=group below via
              aria-labelledby so a screen reader announces the fit band (#3219). */}
          <div
            id={`${listboxId}-group-${group.label.replace(/\s+/g, '-').toLowerCase()}`}
            className="px-2 py-1 text-xs font-semibold tracking-widest uppercase
              text-neutral-text-disabled bg-neutral-surface-raised border-b border-neutral-border"
          >
            {group.label}
          </div>
          <ul
            role="group"
            aria-labelledby={`${listboxId}-group-${group.label.replace(/\s+/g, '-').toLowerCase()}`}
          >
            {group.items.map((r) => {
              const idx = flatItems.indexOf(r);
              const isActive = idx === activeIndex;
              return (
                <li
                  key={r.id}
                  id={`${listboxId}-option-${idx}`}
                  role="option"
                  aria-selected={isActive}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    onSelect(r.id, r.name, r.kind);
                  }}
                  className={[
                    'px-2 py-1.5 text-xs cursor-pointer flex flex-col gap-1',
                    'text-neutral-text-primary',
                    isActive ? 'bg-brand-primary/10' : 'hover:bg-neutral-surface',
                  ].join(' ')}
                >
                  <span className="flex items-center gap-2 font-medium">
                    <KindTile kind={r.kind} size={22} />
                    {r.name}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {r.skills.slice(0, 4).map((s) => (
                      <SkillChip key={s.id} name={s.skill.name} proficiency={s.proficiency} />
                    ))}
                    {r.missingSkills.slice(0, 2).map((ms) => (
                      <SkillChip key={ms.skillId} name={`Missing: ${ms.skillName}`} missing />
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </>
  );
}
