import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isAxiosError } from 'axios';
import { Button } from '@/components/Button';
import { XMarkIcon } from '@/components/Icons';
import { toast } from '@/components/Toast/toast';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { FOCUS_RING } from '@/components/page2/classes';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import type { BoardSavedView } from '@/hooks/useBoardSavedViews';
import { useFeatureFlag } from '@/lib/featureFlags';
import { HOME_LABEL, describeSavedView, openSavedView } from './savedView';
import type { SavedViews } from './useSavedViews';

const MAX_NAME_LENGTH = 64;

/** The server's sentence for a refused name ("already exists"), or a plain fallback. */
function saveError(err: unknown): string {
  if (isAxiosError<{ name?: unknown }>(err)) {
    const name = err.response?.data?.name;
    const text: unknown = Array.isArray(name) ? name[0] : name;
    if (typeof text === 'string') return text;
  }
  return "Couldn't save this view. Try again.";
}

function ViewRow({
  views,
  view,
  onOpened,
  onRemoved,
}: {
  views: SavedViews;
  view: BoardSavedView;
  onOpened: () => void;
  onRemoved: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);
  const active = views.activeId === view.id;
  const homeView = view.saved.home_view ?? 'board';
  const summary = describeSavedView(view.saved);
  const { skipped } = openSavedView(view.saved, views.home);
  const cancel = () => {
    setConfirming(false);
    requestAnimationFrame(() => deleteRef.current?.focus());
  };

  if (confirming) {
    return (
      // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
      <li
        role="group"
        aria-label={`Delete ${view.name}`}
        // Escape leaves the question first, and the panel on a second press (web rule 489).
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }}
        className="flex flex-wrap items-center gap-2 px-2 py-2 text-sm text-p1-text-1"
      >
        <span className="min-w-0 flex-1 basis-40">Delete “{view.name}” for everyone?</span>
        <Button
          ref={confirmRef}
          variant="danger"
          size="sm"
          disabled={views.busy}
          onClick={() =>
            void views.remove(view).then(onRemoved, () => {
              toast.error(`Couldn't delete “${view.name}”. Try again.`);
            })
          }
        >
          Delete
        </Button>
        <Button variant="secondary" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-1">
      <button
        type="button"
        aria-current={active ? 'true' : undefined}
        onClick={() => {
          views.open(view);
          onOpened();
        }}
        className={`min-h-11 min-w-0 flex-1 rounded-md px-2 py-1 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 ${active ? 'bg-p1-brand-tint' : ''} ${FOCUS_RING}`}
      >
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate font-semibold">{view.name}</span>
          {homeView !== views.home && (
            <span className="shrink-0 text-xs text-p1-text-2">{HOME_LABEL[homeView]}</span>
          )}
          {active && <span className="ml-auto shrink-0 text-xs text-p1-text-2">✓ Open</span>}
        </span>
        {summary && <span className="block truncate text-xs text-p1-text-2">{summary}</span>}
        {skipped.length > 0 && (
          <span className="block text-xs text-p1-text-2">
            ⊘ Not on {HOME_LABEL[views.home]}: {skipped.join(', ')}
          </span>
        )}
      </button>
      {views.canDelete(view) && (
        <button
          ref={deleteRef}
          type="button"
          aria-label={`Delete saved view ${view.name}`}
          onClick={() => setConfirming(true)}
          className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-p1-text-2 hover:text-p1-text-1 max-md:h-11 max-md:w-11 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 ${FOCUS_RING}`}
        >
          <XMarkIcon aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      )}
    </li>
  );
}

/**
 * The project's saved views, and saving the filters on screen as one (ADR-1795). Sits at the
 * top of the Filter panel, and in the Product backlog's own popover.
 */
export function SavedViewsSection({
  views,
  onOpened,
  takeFocus = false,
}: {
  views: SavedViews;
  /** A view was opened; the surface around the list closes. */
  onOpened: () => void;
  /** Focus the heading on mount, for a popover that holds nothing else. */
  takeFocus?: boolean;
}) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const { request, status } = views;
  useEffect(() => request(), [request]);
  // The popover is portaled to the end of the page, so Tab would not reach it from its button.
  useEffect(() => {
    if (takeFocus) headingRef.current?.focus({ preventScroll: true });
  }, [takeFocus]);
  useEffect(() => {
    if (naming) nameRef.current?.focus();
  }, [naming]);

  const stopNaming = () => {
    setNaming(false);
    setName('');
    setError('');
    requestAnimationFrame(() => saveRef.current?.focus());
  };
  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed || views.busy) return;
    setError('');
    views.save(trimmed).then(
      () => {
        toast.info(`Saved “${trimmed}” for everyone on this project.`);
        stopNaming();
      },
      (err: unknown) => setError(saveError(err)),
    );
  };

  return (
    <section aria-labelledby={headingId} className="border-t border-p1-hairline py-2">
      <h3
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className={`m-0 rounded px-2 py-1 text-xs font-semibold text-p1-text-2 ${FOCUS_RING}`}
      >
        Saved views<span className="font-normal"> · shared with the project</span>
      </h3>
      {status === 'loading' && (
        <p role="status" className="m-0 px-2 py-1 text-sm text-p1-text-2">
          Loading saved views…
        </p>
      )}
      {status === 'error' && (
        <p role="alert" className="m-0 px-2 py-1 text-sm text-p1-risk-text">
          Couldn&apos;t load saved views.{' '}
          <button
            type="button"
            onClick={views.retry}
            className={`h-9 rounded-md px-1 font-semibold underline max-md:h-11 ${FOCUS_RING}`}
          >
            Retry
          </button>
        </p>
      )}
      {status === 'ready' && views.views.length === 0 && (
        <p className="m-0 px-2 py-1 text-sm text-p1-text-2">
          No saved views yet.
          {views.canCreate && ' Set a filter, then save it here to come back to it.'}
        </p>
      )}
      {views.views.length > 0 && (
        <ul className="m-0 max-h-56 list-none overflow-y-auto p-0">
          {views.views.map((view) => (
            <ViewRow
              key={view.id}
              views={views}
              view={view}
              onOpened={onOpened}
              onRemoved={() => headingRef.current?.focus()}
            />
          ))}
        </ul>
      )}
      {status === 'ready' && views.canCreate && views.canSaveNow && !naming && (
        <button
          ref={saveRef}
          type="button"
          onClick={() => setNaming(true)}
          className={`h-9 rounded-md px-2 text-sm font-semibold text-p1-text-1 underline max-md:h-11 ${FOCUS_RING}`}
        >
          Save as a view
        </button>
      )}
      {naming && (
        <form
          className="flex flex-wrap items-center gap-2 px-2 py-1"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            ref={nameRef}
            aria-label="View name"
            aria-invalid={error !== ''}
            aria-describedby={error ? `${headingId}-error` : undefined}
            placeholder="View name"
            maxLength={MAX_NAME_LENGTH}
            value={name}
            onChange={(e) => setName(e.target.value)}
            // Escape leaves the form first, and the panel on a second press (web rule 489).
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              stopNaming();
            }}
            className={`h-9 min-w-0 flex-1 basis-40 rounded-md border border-p1-hairline bg-p1-surface-1 px-2.5 text-sm text-p1-text-1 placeholder:text-p1-text-2 max-md:h-11 ${FOCUS_RING}`}
          />
          <Button type="submit" size="sm" disabled={!name.trim() || views.busy}>
            {views.busy ? 'Saving…' : 'Save'}
          </Button>
          <Button variant="secondary" size="sm" onClick={stopNaming}>
            Cancel
          </Button>
          {error && (
            <p
              id={`${headingId}-error`}
              role="alert"
              className="m-0 basis-full text-sm text-p1-risk-text"
            >
              {error}
            </p>
          )}
        </form>
      )}
    </section>
  );
}

/** The same list behind a button, for a page without the shared Filter panel. */
export function SavedViewsButton({ views }: { views: SavedViews }) {
  const phone = useBreakpoint() === 'sm';
  const font = useFeatureFlag(SHELL_V2_FLAG) ? 'font-display' : '';
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({ open: open && !phone, width: 360, estimatedHeight: 320, onDismiss: () => setOpen(false) });
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const active = views.views.find((v) => v.id === views.activeId);
  const body = (
    <div className="px-2">
      <h2 id={titleId} className="sr-only">
        Saved views
      </h2>
      <SavedViewsSection views={views} onOpened={close} takeFocus={!phone} />
    </div>
  );
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-9 max-w-60 shrink-0 items-center rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 max-md:h-11 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`}
      >
        <span className="truncate">{active ? `View: ${active.name}` : 'Saved views'}</span>
      </button>
      {phone ? (
        <BottomSheet isOpen={open} onClose={close} titleId={titleId}>
          {body}
        </BottomSheet>
      ) : (
        open &&
        popoverStyle &&
        createPortal(
          // Escape bubbles here from whatever holds focus inside the panel.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div
            ref={popoverRef}
            role="dialog"
            aria-labelledby={titleId}
            style={popoverStyle}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.stopPropagation();
              close();
            }}
            className={`z-50 overflow-y-auto rounded-lg border border-p1-hairline-strong bg-p1-surface-1 shadow-pop ${font}`}
          >
            {body}
          </div>,
          document.body,
        )
      )}
    </>
  );
}
