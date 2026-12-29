import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type InputHTMLAttributes,
} from 'react';
import type { ProgramMembership } from '@/api/types';
import { useUpdateProgramMemberTitle } from '../hooks/useProgramMemberMutations';

/** Suggestions only; any value saves (#565). */
const ROLE_TITLE_SUGGESTIONS = [
  'Product Owner',
  'Program Manager',
  'Scrum Master',
  'Tech Lead',
  'Architect',
];

/** The server's `ProgramMembership.role_title` column width. */
const ROLE_TITLE_MAX_LENGTH = 50;

/** Free-text role label input with the common titles offered as suggestions. */
export function RoleTitleInput({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const listId = useId();
  return (
    <>
      <input
        {...props}
        type="text"
        list={listId}
        autoComplete="off"
        maxLength={ROLE_TITLE_MAX_LENGTH}
        className={[
          'rounded-control border border-neutral-border bg-neutral-surface px-3 text-sm',
          'text-neutral-text-primary placeholder:text-neutral-text-secondary',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
          className,
        ].join(' ')}
      />
      <datalist id={listId}>
        {ROLE_TITLE_SUGGESTIONS.map((title) => (
          <option key={title} value={title} />
        ))}
      </datalist>
    </>
  );
}

const TEXT_BUTTON = [
  'min-h-[44px] min-w-[44px] rounded-control px-2 text-xs font-medium',
  'text-neutral-text-secondary hover:text-neutral-text-primary',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
  'disabled:cursor-not-allowed',
].join(' ');

function RoleTitleForm({
  membership,
  onClose,
}: {
  membership: ProgramMembership;
  onClose: () => void;
}) {
  const [value, setValue] = useState(membership.role_title ?? '');
  const { mutate, isPending, isError } = useUpdateProgramMemberTitle(membership.program);
  const inputRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.querySelector('input')?.focus();
  }, []);

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    mutate({ membershipId: membership.id, role_title: value.trim() }, { onSuccess: onClose });
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col items-start gap-1">
      <div ref={inputRef}>
        <RoleTitleInput
          aria-label={`Role label for ${membership.user_detail.username}`}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
          }}
          className="h-9 w-44"
        />
      </div>
      <div className="flex gap-1">
        {/* not a placeholder (rule 122 scope): disabled while the request is pending */}
        <button type="submit" disabled={isPending} className={TEXT_BUTTON}>
          {isPending ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={onClose} className={TEXT_BUTTON}>
          Cancel
        </button>
      </div>
      {isError && (
        <p role="alert" className="text-xs text-semantic-critical">
          Couldn&apos;t save the role label. Try again.
        </p>
      )}
    </form>
  );
}

/**
 * A program member's freeform role label, beside the access role (#565). The label
 * grants nothing. Every member can read it; `canEdit` (Program Manager and above on
 * an open program) adds the inline editor. UX only: the API enforces the same floor.
 */
export function ProgramRoleTitle({
  membership,
  canEdit,
}: {
  membership: ProgramMembership;
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const title = membership.role_title;

  // The trigger is unmounted while the form is open, so focus returns after it remounts.
  useEffect(() => {
    if (!editing && restoreFocus.current) {
      restoreFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [editing]);

  if (editing && canEdit) {
    return (
      <RoleTitleForm
        membership={membership}
        onClose={() => {
          restoreFocus.current = true;
          setEditing(false);
        }}
      />
    );
  }

  if (!title && !canEdit) return null;

  return (
    <div className="flex min-w-0 items-center gap-1">
      {title && (
        <span className="max-w-[14rem] truncate text-xs text-neutral-text-primary" title={title}>
          <span className="sr-only">Role label: </span>
          {title}
        </span>
      )}
      {canEdit && (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setEditing(true)}
          aria-label={`${title ? 'Edit' : 'Add'} role label for ${membership.user_detail.username}`}
          className={TEXT_BUTTON}
        >
          {title ? 'Edit' : 'Add label'}
        </button>
      )}
    </div>
  );
}
