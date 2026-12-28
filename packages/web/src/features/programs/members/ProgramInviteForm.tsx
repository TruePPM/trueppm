import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { UserSearchResult } from '@/api/types';
import { useUserSearch } from '@/features/settings/hooks/useUserSearch';
import { RolePicker } from '@/features/settings/members/RolePicker';
import {
  deriveMemberMutationErrors,
  handleSearchOptionKeyDown,
} from '@/features/settings/members/inviteFormHelpers';
import { ROLE_MEMBER } from '@/lib/roles';
import { useAddProgramMember } from '../hooks/useProgramMemberMutations';
import { RoleTitleInput } from './ProgramRoleTitle';

interface Props {
  programId: string;
}

/**
 * Invite form for a program — mirrors the project version (ADR-0061/#144) but
 * hits the program-membership endpoint via :func:`useAddProgramMember`. Shares
 * :func:`useUserSearch` and :class:`RolePicker` with the project flow.
 */
export function ProgramInviteForm({ programId }: Props) {
  const [query, setQuery] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [selectedUser, setSelectedUser] = useState<UserSearchResult | null>(null);
  const [role, setRole] = useState(ROLE_MEMBER);
  const [roleTitle, setRoleTitle] = useState('');
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  const { data: results = [], isFetching } = useUserSearch(debouncedQ);
  const { mutate: addMember, isPending, error } = useAddProgramMember(programId);

  const { conflictError, refusalMessage } = deriveMemberMutationErrors(error);

  function selectUser(u: UserSearchResult) {
    setSelectedUser(u);
    setQuery(u.username);
    setOpen(false);
    inputRef.current?.focus();
  }

  function clearSelection() {
    setSelectedUser(null);
    setQuery('');
    setDebouncedQ('');
    setOpen(false);
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!selectedUser) return;
    const title = roleTitle.trim();
    addMember(
      { user: selectedUser.id, role, ...(title ? { role_title: title } : {}) },
      {
        onSuccess: () => {
          clearSelection();
          setRole(ROLE_MEMBER);
          setRoleTitle('');
        },
      },
    );
  }

  const showDropdown = open && debouncedQ.trim().length >= 2 && !selectedUser;

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <p className="text-xs text-neutral-text-secondary">
        Users must have an existing TruePPM account to be added to a program. They will not gain
        access to projects in this program automatically.
      </p>

      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <label htmlFor="program-invite-search" className="sr-only">
            Search by username or email
          </label>
          <input
            id="program-invite-search"
            ref={inputRef}
            type="text"
            placeholder="Username or email"
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (selectedUser) setSelectedUser(null);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => {
              setTimeout(() => setOpen(false), 150);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') clearSelection();
              if (e.key === 'ArrowDown' && listRef.current) {
                (listRef.current.querySelector('li') as HTMLElement | null)?.focus();
              }
            }}
            role="combobox"
            aria-autocomplete="list"
            aria-controls="program-invite-search-listbox"
            aria-expanded={showDropdown}
            className={[
              'h-9 w-full rounded-control border bg-neutral-surface px-3 text-sm',
              'text-neutral-text-primary placeholder:text-neutral-text-secondary',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
              selectedUser ? 'border-brand-primary' : 'border-neutral-border',
            ].join(' ')}
          />

          {showDropdown && (
            <ul
              id="program-invite-search-listbox"
              ref={listRef}
              role="listbox"
              aria-label="Search results"
              className={[
                'absolute z-20 mt-1 w-full rounded-card border border-neutral-border',
                'bg-neutral-surface divide-y divide-neutral-border',
                'max-h-52 overflow-y-auto',
              ].join(' ')}
            >
              {isFetching && (
                <li className="px-3 py-2 text-xs text-neutral-text-secondary" aria-live="polite">
                  Searching…
                </li>
              )}
              {!isFetching && results.length === 0 && (
                <li className="px-3 py-2 text-xs text-neutral-text-secondary">
                  No users found. Check the username or email.
                </li>
              )}
              {results.map((u) => (
                <li
                  key={u.id}
                  role="option"
                  aria-selected={false}
                  tabIndex={0}
                  onClick={() => selectUser(u)}
                  onKeyDown={(e) =>
                    handleSearchOptionKeyDown(e, u, {
                      onSelect: selectUser,
                      onClose: () => {
                        setOpen(false);
                        inputRef.current?.focus();
                      },
                    })
                  }
                  className={[
                    'flex items-center gap-2.5 px-3 py-2 cursor-pointer transition-colors',
                    'hover:bg-neutral-surface-raised',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-inset focus-visible:bg-neutral-surface-raised',
                  ].join(' ')}
                >
                  <span
                    aria-hidden="true"
                    className="w-7 h-7 shrink-0 rounded-full bg-brand-primary/10 text-brand-primary
                      text-xs font-semibold flex items-center justify-center"
                  >
                    {u.initials}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-medium text-neutral-text-primary truncate">
                      {u.display_name}
                    </span>
                    <span className="block text-xs text-neutral-text-secondary truncate">
                      @{u.username}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="shrink-0">
          <label htmlFor="program-invite-role" className="sr-only">
            Role
          </label>
          <RolePicker
            id="program-invite-role"
            value={role}
            onChange={setRole}
            disabled={isPending}
            scope="program"
          />
        </div>

        <button
          type="submit"
          disabled={!selectedUser || isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
          className={[
            'h-9 shrink-0 rounded-control border border-brand-primary bg-brand-primary px-4 text-sm font-medium text-neutral-text-inverse',
            'hover:bg-brand-primary/90 transition-colors',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
            'disabled:opacity-50 disabled:cursor-not-allowed',
          ].join(' ')}
        >
          {isPending ? 'Adding…' : 'Add'}
        </button>
      </div>

      <div>
        <label
          htmlFor="program-invite-role-title"
          className="mb-1 block text-xs font-medium text-neutral-text-secondary"
        >
          Role label (optional)
        </label>
        <RoleTitleInput
          id="program-invite-role-title"
          value={roleTitle}
          onChange={(e) => setRoleTitle(e.target.value)}
          disabled={isPending}
          placeholder="e.g. Product Owner"
          aria-describedby="program-invite-role-title-hint"
          className="h-9 w-full sm:max-w-xs"
        />
        <p id="program-invite-role-title-hint" className="mt-1 text-xs text-neutral-text-secondary">
          Visible to all program members. It does not change what they can do.
        </p>
      </div>

      {conflictError && (
        <p role="alert" className="text-xs text-semantic-critical">
          This user is already a member of the program.
        </p>
      )}
      {refusalMessage && !conflictError && (
        <p role="alert" className="text-xs text-semantic-critical">
          {refusalMessage}
        </p>
      )}
      {error && !conflictError && !refusalMessage && (
        <p role="alert" className="text-xs text-semantic-critical">
          Failed to add member &mdash; please try again.
        </p>
      )}
    </form>
  );
}
