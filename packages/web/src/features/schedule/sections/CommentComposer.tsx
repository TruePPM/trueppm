/**
 * CommentComposer — write new task comments with @mention autocomplete (#311).
 *
 * Phase 2a scope: textarea + 10 000-char counter + autocomplete + submit.
 *
 * Deferred to phase 2b: `[📎 Attach]` button that uploads to the task and
 * auto-inserts `[[attachment:uuid]]` at the cursor. Deferred to phase 2c:
 * IndexedDB offline queue + offline banner. Edit-window countdown for
 * own-comments is also phase 2b.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent } from 'react';
import { Button } from '@/components/Button';
import { MarkdownSyntaxHint } from '@/components/markdown/RestrictedMarkdown';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProject } from '@/hooks/useProject';
import { useProjectMembers } from '@/hooks/useProjectMembers';
import { useCreateComment } from '@/hooks/useTaskComments';
import { useDemoMode } from '@/hooks/useDemoMode';
import { DEMO_DISABLED_NOTE } from '@/lib/demoReadOnly';
import { useMentionGroups } from '@/features/settings/hooks/useMentionGroups';
import {
  buildMentionSuggestions,
  MentionAutocomplete,
  type MentionGroupOption,
  type MentionSuggestion,
} from './MentionAutocomplete';
import { useReportComposerDirty } from '../ComposerDirtyContext';

/** ADR-0075 locked constraint #3 — comment body max length. */
const MAX_BODY_CHARS = 10_000;
/** Warn-at threshold — turns the counter at-risk colour. */
const WARN_BODY_CHARS = 9_000;

/** Find the active `@`-token in `body[0..caret]`. Returns null if no token. */
function findActiveMentionToken(
  body: string,
  caret: number,
): { start: number; query: string } | null {
  // Scan backwards from caret looking for the most recent `@` not preceded by
  // a backslash (escape) and with no whitespace between `@` and caret.
  let i = caret - 1;
  while (i >= 0) {
    const ch = body[i];
    if (ch === '@') return tokenStartingAt(body, i, caret);
    // Anything that cannot appear inside a username/groupkey ends the scan.
    // Whitespace is covered by this test too — it is outside the class.
    if (!/[A-Za-z0-9_.-]/.test(ch)) return null;
    i--;
  }
  return null;
}

/**
 * Resolve an `@` found at `i` into a token, or reject it.
 *
 * An `@` only opens a mention at the very start of the body or after
 * whitespace — `foo@bar` is an email, not a mention — and `\@` is an explicit
 * escape.
 */
function tokenStartingAt(
  body: string,
  i: number,
  caret: number,
): { start: number; query: string } | null {
  const prev = i > 0 ? body[i - 1] : '';
  if (prev === '\\') return null;
  if (i === 0 || /\s/.test(prev)) return { start: i, query: body.slice(i + 1, caret) };
  return null;
}

/**
 * Arrow/Enter navigation inside an open suggestion list. Returns true when the
 * key was consumed, so the caller can stop before its own bindings.
 *
 * Only reached while a token is active and there is something to navigate —
 * with no popover open these keys must keep their native textarea behavior.
 */
function handleSuggestionNav(
  e: KeyboardEvent<HTMLTextAreaElement>,
  suggestions: MentionSuggestion[],
  highlightIndex: number,
  setHighlightIndex: (next: (i: number) => number) => void,
  onChoose: (suggestion: MentionSuggestion) => void,
): boolean {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    setHighlightIndex((i) => Math.min(i + 1, suggestions.length - 1));
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    setHighlightIndex((i) => Math.max(i - 1, 0));
    return true;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const chosen = suggestions[highlightIndex];
    if (chosen && !chosen.disabled) onChoose(chosen);
    return true;
  }
  return false;
}

function resolveCharCounterColor(charCount: number): string {
  if (charCount >= MAX_BODY_CHARS) return 'text-semantic-critical';
  if (charCount >= WARN_BODY_CHARS) return 'text-semantic-at-risk';
  return 'text-neutral-text-secondary';
}

function resolveCharCounterSuffix(charCount: number): string {
  if (charCount >= MAX_BODY_CHARS) return ' — limit reached';
  if (charCount >= WARN_BODY_CHARS) return ' — getting long';
  return '';
}

interface Props {
  projectId: string;
  taskId: string;
  /** Optional parent comment id for a one-level reply. */
  parentId?: string | null;
  /** Called after a successful submit so the parent can collapse a reply box. */
  onSubmitted?: () => void;
  /** Called when the user clicks Cancel. */
  onCancel?: () => void;
}

export function CommentComposer({ projectId, taskId, parentId, onSubmitted, onCancel }: Props) {
  const [body, setBody] = useState('');
  const [highlightIndex, setHighlightIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const createComment = useCreateComment();
  const { role: currentRole } = useCurrentUserRole(projectId);
  const { members } = useProjectMembers(projectId);
  // Surface @program-* auto-groups only when this project belongs to a program
  // (#514). `program` is the program UUID or null for a standalone project.
  const { data: project } = useProject(projectId);
  const hasProgram = !!project?.program;
  // User-defined project mention groups (#2254) — the server already resolves
  // `@name` against these; surface them in the autocomplete so they're
  // discoverable at the point of use. Names are single-token by construction.
  const { data: mentionGroupsData } = useMentionGroups(projectId);
  const mentionGroups = useMemo<MentionGroupOption[]>(
    () => (mentionGroupsData ?? []).map((g) => ({ name: g.name, memberCount: g.member_count })),
    [mentionGroupsData],
  );

  // Recompute the @-token + suggestions on every keystroke. Cheap; member
  // list is cached for 5 min so this doesn't hit the API.
  const [caret, setCaret] = useState(0);
  const activeToken = useMemo(() => findActiveMentionToken(body, caret), [body, caret]);
  const suggestions = useMemo<MentionSuggestion[]>(() => {
    if (!activeToken) return [];
    return buildMentionSuggestions(
      activeToken.query,
      members,
      currentRole,
      hasProgram,
      mentionGroups,
    );
  }, [activeToken, members, currentRole, hasProgram, mentionGroups]);

  const charCount = body.length;
  const charCounterColor = resolveCharCounterColor(charCount);
  // Non-color signal (WCAG 1.4.1): the counter color swap alone doesn't reach
  // colorblind users, so a text suffix carries the same warning at each threshold.
  const charCounterSuffix = resolveCharCounterSuffix(charCount);

  // ADR-1197 D3: in the read-only demo the composer is disabled UP FRONT rather than
  // refused after the visitor has typed a comment. A control that accepts input it can
  // never keep is the "the product is broken" impression D3 exists to prevent — and
  // unlike a permission refusal, there is no role that would make this one succeed.
  const { isDemoReadOnly } = useDemoMode();

  const canSubmit =
    body.trim().length > 0 &&
    charCount <= MAX_BODY_CHARS &&
    !createComment.isPending &&
    !isDemoReadOnly;

  // Register unstaged text with the drawer so its unsaved-changes guard covers a
  // half-written comment/reply — an Escape or task-swap must not destroy it
  // silently (#2153).
  useReportComposerDirty(body.trim().length > 0);

  const insertSuggestion = useCallback(
    (s: MentionSuggestion) => {
      if (!activeToken) return;
      const before = body.slice(0, activeToken.start);
      const after = body.slice(caret);
      const replaced = `${before}@${s.value} ${after}`;
      setBody(replaced);
      // Move caret to right after the inserted mention + trailing space
      const nextCaret = before.length + 1 + s.value.length + 1;
      setCaret(nextCaret);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCaret, nextCaret);
        }
      });
      setHighlightIndex(0);
    },
    [activeToken, body, caret],
  );

  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    setBody(e.target.value);
    setCaret(e.target.selectionStart ?? 0);
    setHighlightIndex(0);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Esc dismisses the popover whenever it's open — regardless of suggestion
    // count. Previously this branch was gated by `suggestions.length > 0`, so
    // a stuck "No matches" popover was undismissible without typing a space.
    // Stop it here so the same keystroke doesn't also bubble to the drawer's
    // document-level unsaved-changes guard and start closing the drawer (#2153).
    if (activeToken && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setCaret(-1);
      return;
    }
    // With no popover open, Escape inside a non-empty composer is swallowed so it
    // never bubbles to the drawer's Escape-to-close guard and destroys the
    // half-written text (#2153). An empty composer lets Escape through (closing
    // an empty drawer is harmless and expected).
    if (e.key === 'Escape' && body.trim().length > 0) {
      e.stopPropagation();
      return;
    }
    // Arrow / Enter navigation — only when there are suggestions to navigate.
    if (
      activeToken &&
      suggestions.length > 0 &&
      handleSuggestionNav(e, suggestions, highlightIndex, setHighlightIndex, insertSuggestion)
    ) {
      return;
    }
    // Cmd/Ctrl+Enter submits
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canSubmit) {
      e.preventDefault();
      void handleSubmit();
    }
  }

  function handleSubmit() {
    if (!canSubmit) return;
    createComment.mutate(
      { projectId, taskId, body, parentId: parentId ?? null },
      {
        onSuccess: () => {
          setBody('');
          setCaret(0);
          onSubmitted?.();
        },
      },
    );
  }

  return (
    <div
      role="group"
      className="flex flex-col gap-2 p-3 rounded-card border border-neutral-border bg-neutral-surface-raised relative"
      aria-label={parentId ? 'Reply composer' : 'Comment composer'}
    >
      <label className="sr-only" htmlFor={`comment-body-${taskId}-${parentId ?? 'top'}`}>
        Comment body
      </label>
      <textarea
        ref={textareaRef}
        id={`comment-body-${taskId}-${parentId ?? 'top'}`}
        value={body}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
        rows={parentId ? 2 : 3}
        placeholder="Add a comment. @ to mention someone or a group."
        disabled={createComment.isPending || isDemoReadOnly}
        title={isDemoReadOnly ? DEMO_DISABLED_NOTE : undefined}
        aria-describedby={`comment-counter-${taskId}-${parentId ?? 'top'}`}
        // WAI-ARIA combobox pattern: while the @-autocomplete popover is open,
        // expose listbox id + active option id so AT users hear the highlighted
        // option as they arrow through. Attrs are dropped when the popover
        // closes so screen readers don't read stale state.
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={!!activeToken}
        aria-controls={activeToken ? `mention-listbox-${taskId}-${parentId ?? 'top'}` : undefined}
        aria-activedescendant={
          activeToken && suggestions.length > 0
            ? `mention-listbox-${taskId}-${parentId ?? 'top'}-opt-${highlightIndex}`
            : undefined
        }
        // not a placeholder (rule 122 scope): disabled while the request is pending, or without permission to edit
        className="text-sm bg-neutral-surface border border-neutral-border rounded-control p-2
          text-neutral-text-primary placeholder:text-neutral-text-secondary
          focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none
          disabled:opacity-50 resize-y min-h-[60px]"
        maxLength={MAX_BODY_CHARS}
      />
      <MarkdownSyntaxHint />
      {activeToken && (
        <MentionAutocomplete
          query={activeToken.query}
          members={members}
          currentRole={currentRole}
          hasProgram={hasProgram}
          mentionGroups={mentionGroups}
          highlightIndex={highlightIndex}
          listboxId={`mention-listbox-${taskId}-${parentId ?? 'top'}`}
          onSelect={insertSuggestion}
        />
      )}
      {isDemoReadOnly && (
        <p className="text-xs text-neutral-text-secondary">{DEMO_DISABLED_NOTE}</p>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <span
          id={`comment-counter-${taskId}-${parentId ?? 'top'}`}
          aria-live="polite"
          className={`text-xs tppm-mono ${charCounterColor}`}
        >
          {charCount.toLocaleString()}/{MAX_BODY_CHARS.toLocaleString()}
          {charCounterSuffix}
        </span>
        {createComment.isError && (
          <span className="text-xs text-semantic-critical" role="alert">
            Couldn&apos;t post. Try again.
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={createComment.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="text-xs border border-neutral-border rounded-control px-3 h-7 font-medium
                text-neutral-text-secondary hover:bg-neutral-surface
                focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none
                disabled:opacity-50"
            >
              Cancel
            </button>
          )}
          <Button
            variant="primary"
            size="sm"
            onClick={handleSubmit}
            disabled={!canSubmit}
            title={isDemoReadOnly ? DEMO_DISABLED_NOTE : undefined}
          >
            {createComment.isPending ? 'Posting…' : parentId ? 'Reply' : 'Post'}
          </Button>
        </div>
      </div>
    </div>
  );
}
