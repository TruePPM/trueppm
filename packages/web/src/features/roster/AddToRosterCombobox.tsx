/**
 * Search combobox for adding a resource to the project roster.
 * Passes ?exclude_project= so already-rostered resources are hidden.
 *
 * When the search returns no results and the user has typed a name, a
 * "+ Create '{query}' as a new resource" option is shown at the bottom of
 * the dropdown (issue #155, Sarah's VoC ask). Selecting it creates the
 * Resource org-record and immediately adds it to the project roster.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast/toast';
import type { PaginatedResponse, ResourceKind } from '@/api/types';
import { KindTile } from '@/features/resources/KindTile';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';

interface ResourceOption {
  id: string;
  name: string;
  job_role: string;
  resource_kind?: ResourceKind;
}

function useRosterCandidates(query: string, excludeProjectId: string) {
  return useQuery({
    queryKey: ['resources', 'roster-candidates', excludeProjectId, query],
    queryFn: async () => {
      const res = await apiClient.get<PaginatedResponse<ResourceOption>>('/resources/', {
        params: { search: query, exclude_project: excludeProjectId },
      });
      return res.data.results;
    },
    staleTime: 30_000,
  });
}

// ---------------------------------------------------------------------------
// Inline-create hook — creates a Resource then adds it to the project roster
// ---------------------------------------------------------------------------

function useInlineCreateResource(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      // 1. Create the org-level Resource record
      const createRes = await apiClient.post<{ id: string }>('/resources/', {
        name,
        email: '',
        job_role: '',
        max_units: 1.0,
      });
      const resourceId = createRes.data.id;
      // 2. Add to project roster
      await apiClient.post('/project-resources/', {
        project: projectId,
        resource: resourceId,
      });
      return resourceId;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['org-resources'] });
      void queryClient.invalidateQueries({ queryKey: ['resource-rates'] });
      void queryClient.invalidateQueries({ queryKey: ['project-resource-pool', projectId] });
    },
  });
}

export interface AddToRosterComboboxProps {
  projectId: string;
  onSelect: (resourceId: string) => void;
  onDismiss: () => void;
}

export function AddToRosterCombobox({ projectId, onSelect, onDismiss }: AddToRosterComboboxProps) {
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const inlineCreate = useInlineCreateResource(projectId);
  // Creating a catalog row is workspace-Admin only (#3583): everyone else picks existing
  // resources. Fails closed while /auth/me loads; the server remains the enforcement point.
  const { user } = useCurrentUser();
  const canCreateResource = (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE;

  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(query), 200);
    return () => clearTimeout(id);
  }, [query]);

  const { data: results = [] } = useRosterCandidates(debouncedQuery, projectId);
  const visible = results.slice(0, 20);

  // Show inline-create option when there are no matches and the user has typed something
  const trimmedQuery = query.trim();
  const showCreateOption = canCreateResource && trimmedQuery.length > 0 && visible.length === 0;
  // Total navigable items: existing results + optional create option
  const totalOptions = visible.length + (showCreateOption ? 1 : 0);
  const createOptionIndex = visible.length; // always last

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setActiveIndex(-1);
  }, [debouncedQuery]);

  function handleCreateNew() {
    inlineCreate.mutate(trimmedQuery, {
      onSuccess: (resourceId) => onSelect(resourceId),
      // The inline-create had no error path — a failed create just did nothing,
      // leaving the user staring at the option with no idea why (#2150).
      onError: () => toast.error("Couldn't create the resource — try again."),
    });
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIndex((prev) => Math.min(prev + 1, totalOptions - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIndex((prev) => Math.max(prev - 1, 0));
        break;
      case 'Enter':
        e.preventDefault();
        if (showCreateOption && activeIndex === createOptionIndex) {
          handleCreateNew();
        } else if (activeIndex >= 0 && activeIndex < visible.length) {
          onSelect(visible[activeIndex].id);
        }
        break;
      case 'Escape':
        e.preventDefault();
        onDismiss();
        break;
    }
  }

  const activeOptionId =
    activeIndex >= 0 && activeIndex < totalOptions
      ? `${listboxId}-option-${activeIndex}`
      : undefined;

  const dropdownOpen = visible.length > 0 || showCreateOption;

  return (
    <div className="relative">
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={dropdownOpen}
        aria-controls={listboxId}
        aria-activedescendant={activeOptionId}
        aria-label="Search by name…"
        placeholder="Search by name…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={inlineCreate.isPending}
        // not a placeholder (rule 122 scope): disabled while the request is pending
        className="w-full text-sm border border-neutral-border rounded-control px-3 py-2
          bg-neutral-surface text-neutral-text-primary placeholder:text-neutral-text-secondary
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
          disabled:opacity-50"
      />

      {dropdownOpen && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Resources to add"
          className="absolute left-0 right-0 top-full mt-1 z-50
            max-h-56 overflow-y-auto
            border border-neutral-border rounded-card
            bg-neutral-surface"
        >
          {visible.map((r, i) => (
            <li
              key={r.id}
              id={`${listboxId}-option-${i}`}
              role="option"
              aria-selected={i === activeIndex}
              onPointerDown={(e) => {
                e.preventDefault();
                onSelect(r.id);
              }}
              className={[
                'px-3 py-2 text-sm cursor-pointer flex items-center gap-2',
                i === activeIndex
                  ? 'bg-brand-primary/10 text-brand-primary'
                  : 'text-neutral-text-primary hover:bg-neutral-surface-raised',
              ].join(' ')}
            >
              <KindTile kind={r.resource_kind} size={22} />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">{r.name}</span>
                {r.job_role && (
                  <span className="text-xs text-neutral-text-secondary">{r.job_role}</span>
                )}
              </span>
            </li>
          ))}

          {showCreateOption && (
            <li
              id={`${listboxId}-option-${createOptionIndex}`}
              role="option"
              aria-selected={activeIndex === createOptionIndex}
              onPointerDown={(e) => {
                e.preventDefault();
                handleCreateNew();
              }}
              className={[
                'px-3 py-2 text-sm cursor-pointer border-t border-neutral-border',
                activeIndex === createOptionIndex
                  ? 'bg-brand-primary/10 text-brand-primary'
                  : 'text-neutral-text-secondary hover:bg-neutral-surface-raised',
              ].join(' ')}
            >
              {inlineCreate.isPending
                ? 'Creating…'
                : `+ Create "${trimmedQuery}" as a new resource`}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
