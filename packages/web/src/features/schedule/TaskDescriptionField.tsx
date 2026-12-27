import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { MarkdownSyntaxHint, RestrictedMarkdown } from '@/components/markdown/RestrictedMarkdown';
import { FieldWriteStatus, fieldWriteClass } from '@/components/FieldWrite';
import type { FieldWrite } from '@/stores/fieldWriteStore';

export interface TaskDescriptionFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Leaving the field: the host commits here. Blurring also returns it to read mode. */
  onBlur: () => void;
  /** Escape: drop what was typed. Returns whether there was anything to drop. */
  onCancel?: () => boolean;
  /** Outcome of the field's last write. */
  write?: FieldWrite;
  changedElsewhere: boolean;
  /**
   * 1046: Viewers see the description read-only rather than an editable field
   * whose PATCH 403s on blur.
   */
  readOnly?: boolean;
  /**
   * Parent-owned scroll cache (issue 1048). The Details panel unmounts on tab
   * switch, so a ref local to this component would not survive; the parent keeps
   * one ref alive for the drawer session and the textarea restores its
   * `scrollTop` from it when edit mode re-mounts.
   */
  scrollTopRef?: RefObject<number>;
}

/**
 * Description field with a Markdown read/edit swap (issue 1048) that commits when the
 * user leaves it.
 *
 * Read mode renders the current draft as formatted Markdown (bold, lists,
 * inline code) via a narrow react-markdown allow-list — safe React nodes, no
 * `dangerouslySetInnerHTML`. Clicking (or Enter/Space on) the rendered block
 * swaps in a plain textarea holding the raw Markdown source; blurring the
 * textarea calls `onBlur`, where the host commits, and returns to read mode.
 *
 * Viewers (`readOnly`) get the rendered view with no click-to-edit affordance,
 * so the absence of an editable control is unambiguous rather than a field that
 * would 403 on save.
 */
export function TaskDescriptionField({
  value,
  onChange,
  onBlur,
  onCancel,
  write,
  changedElsewhere,
  readOnly = false,
  scrollTopRef,
}: TaskDescriptionFieldProps) {
  const [editing, setEditing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hasContent = value.trim().length > 0;

  // On entering edit mode, focus the textarea and restore the last scroll
  // position (issue 1048). useLayoutEffect so the caret/scroll are set before
  // paint — the user never sees a flash at the top.
  useLayoutEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    if (scrollTopRef) el.scrollTop = scrollTopRef.current;
    // Place the caret at the end so typing continues the description rather than
    // landing at an arbitrary point.
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [editing, scrollTopRef]);

  const label = (
    <div className="flex items-center gap-1.5 mb-2">
      <span className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary">
        Description
      </span>
    </div>
  );

  // Read-only (Viewer): rendered Markdown or a muted empty state, never editable.
  if (readOnly) {
    return (
      <div>
        {label}
        {hasContent ? (
          <RestrictedMarkdown value={value} />
        ) : (
          <p className="text-sm italic text-neutral-text-secondary">No description</p>
        )}
      </div>
    );
  }

  if (editing) {
    return (
      <div>
        {label}
        <textarea
          ref={textareaRef}
          aria-label="Description"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => {
            if (scrollTopRef) scrollTopRef.current = e.currentTarget.scrollTop;
          }}
          onBlur={() => {
            onBlur();
            setEditing(false);
          }}
          onKeyDown={(e) => {
            // Escape reverts this field first; the host closes on the next one.
            if (e.key === 'Escape' && onCancel?.()) e.stopPropagation();
          }}
          aria-invalid={write?.status === 'failed' || undefined}
          rows={5}
          placeholder="Add a description…  **bold**, - lists, `code`"
          className={[
            'w-full rounded-control border border-neutral-border px-3 py-2.5 bg-neutral-surface',
            'text-sm leading-relaxed text-neutral-text-primary placeholder:text-neutral-text-secondary',
            fieldWriteClass(write),
            'resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
          ].join(' ')}
        />
        <MarkdownSyntaxHint />
        <FieldWriteStatus write={write} className="mt-1" />
        {changedElsewhere && (
          <p role="status" className="mt-1.5 text-xs text-semantic-at-risk">
            Someone else changed this while you were typing. If the two edits clash, yours is kept
            here to retry or revert.
          </p>
        )}
      </div>
    );
  }

  // Read mode (editable): a focusable block that swaps to the textarea on click
  // or Enter/Space. role="button" (not a real <button>) because the rendered
  // Markdown contains block content — <ul>/<p> inside a <button> is invalid
  // HTML — while a role="button" div may host it and still expose the click
  // affordance to assistive tech and the drawer's focus trap.
  const enterEdit = () => setEditing(true);
  return (
    <div>
      {label}
      <div
        role="button"
        tabIndex={0}
        aria-label="Description"
        // No `title` (#2454, rule 287): a Tooltip trigger would clone its own
        // onFocus over this element's `enterEdit`, silently disabling the
        // focus-swaps-to-edit behavior below — the same composition conflict
        // as OutlineRow's drag handle. `role="button"` already announces the
        // interaction to AT, and focus enters edit mode immediately, before
        // any hover tooltip could show.
        onClick={enterEdit}
        onFocus={enterEdit}
        onKeyDown={(e) => {
          // Enter on a link inside the rendered description follows the link.
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            enterEdit();
          }
        }}
        className={[
          'w-full rounded-control border border-transparent px-3 py-2.5 -mx-3 cursor-text',
          'hover:bg-neutral-surface-sunken hover:border-neutral-border',
          fieldWriteClass(write),
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
        ].join(' ')}
      >
        {hasContent ? (
          <RestrictedMarkdown value={value} />
        ) : (
          <p className="text-sm text-neutral-text-secondary">Add a description…</p>
        )}
      </div>
      <FieldWriteStatus write={write} className="mt-1" />
      {changedElsewhere && (
        <p role="status" className="mt-1.5 text-xs text-semantic-at-risk">
          Someone else changed this while you were typing. If the two edits clash, yours is kept
          here to retry or revert.
        </p>
      )}
    </div>
  );
}
