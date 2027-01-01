import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { toast } from '@/components/Toast/toast';
import { canCreateSavedView, canEditSavedView } from '@/features/board/savedViewPermissions';
import { useBoardSavedViews, type BoardSavedView } from '@/hooks/useBoardSavedViews';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import {
  HOME_LABEL,
  currentFilterParams,
  openSavedView,
  sameFilters,
  toSavedConfig,
  withSavedView,
  type SavedViewPage,
} from './savedView';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface UseSavedViewsOptions {
  projectId: string | null | undefined;
  /** Turns the hook off, for a layout without the control. */
  off?: boolean;
  home: SavedViewPage;
}

export interface SavedViews {
  home: SavedViewPage;
  /** This view's own first, then the rest, each by name. */
  views: BoardSavedView[];
  status: 'loading' | 'error' | 'ready';
  retry: () => void;
  /** Starts reading the list. Called by the control when it is first shown. */
  request: () => void;
  activeId: string | null;
  open: (view: BoardSavedView) => void;
  /** True when something is on that a view could save. */
  canSaveNow: boolean;
  canCreate: boolean;
  canDelete: (view: BoardSavedView) => boolean;
  save: (name: string) => Promise<void>;
  remove: (view: BoardSavedView) => Promise<void>;
  busy: boolean;
}

/**
 * Saved views for one project view (ADR-1795): opens `?view=<id>` links, and backs the
 * {@link SavedViewsSection} control.
 *
 * `?view=` stays in the URL only while the filters are still the ones the view holds.
 * Changing one drops it, so a link never names a view it does not show.
 */
export function useSavedViews({
  projectId: id,
  home,
  off = false,
}: UseSavedViewsOptions): SavedViews {
  const projectId = off ? null : (id ?? null);
  const [searchParams, setSearchParams] = usePageSearchParams();
  const linkedId = searchParams.get('view');
  // Nothing is fetched on a visit that neither follows a view link nor opens the control.
  const [requested, setRequested] = useState(false);
  const enabled = projectId !== null && (requested || linkedId !== null);
  const { views, isLoaded, isError, refetch, create, remove } = useBoardSavedViews(projectId, {
    enabled,
  });
  const { role, isError: roleIsError = false } = useCurrentUserRole(
    enabled ? (projectId ?? undefined) : undefined,
  );
  const { user } = useCurrentUser();

  const filters = currentFilterParams(home, searchParams);
  const apply = useCallback(
    (view: BoardSavedView) => {
      setSearchParams((prev) => withSavedView(prev, view, home), { replace: true });
    },
    [home, setSearchParams],
  );
  const sayWhatIsMissing = useCallback(
    (view: BoardSavedView) => {
      const { skipped } = openSavedView(view.saved, home);
      if (skipped.length === 0) return;
      toast.info(
        `“${view.name}” is open without what ${HOME_LABEL[home]} can't filter by: ${skipped.join(', ')}.`,
      );
    },
    [home],
  );

  // A link's view is applied only when the link carries no filter of its own. Other effects
  // also write this URL on arrival and the last write wins, so it is tried again after each
  // navigation until the filters are on screen; after that, a difference is the reader's.
  const settled = useRef<string | null>(null);
  const tried = useRef<{ id: string; at: string } | null>(null);
  const { key: at } = useLocation();
  // A link whose list cannot be read would otherwise do nothing, and say nothing: the
  // control that reports the failure is usually closed (ADR-1795 §4).
  const failedFor = useRef<string | null>(null);
  // A list cached before the link was opened cannot say that a view is gone: the view may
  // be newer than it. So a missing view is looked for once more, in a list read since.
  const arrival = useRef<{ id: string; hadList: boolean; asked: boolean } | null>(null);
  const [reread, setReread] = useState<{ for: object; ok: boolean } | null>(null);
  const linked = views.find((v) => v.id === linkedId);
  const urlFiltered = Object.keys(filters).length > 0;
  useEffect(() => {
    if (projectId === null) return;
    if (linkedId === null) {
      arrival.current = null;
      return;
    }
    if (arrival.current?.id !== linkedId) {
      arrival.current = { id: linkedId, hadList: isLoaded, asked: false };
    }
    const link = arrival.current;
    const sayUnreadable = () => {
      if (failedFor.current === linkedId) return;
      failedFor.current = linkedId;
      toast.error("Couldn't load the saved view in this link.");
    };
    if (!isLoaded) {
      if (isError) sayUnreadable();
      return;
    }
    if (!linked && link.hadList && settled.current !== linkedId && UUID.test(linkedId)) {
      const answer = reread?.for === link ? reread : null;
      if (answer === null) {
        if (link.asked) return;
        link.asked = true;
        void refetch({ cancelRefetch: false }).then((r) =>
          setReread({ for: link, ok: !r.isError }),
        );
        return;
      }
      // The reread failed. A later one that succeeds clears `isError` and settles it.
      if (!answer.ok && isError) {
        sayUnreadable();
        return;
      }
    }
    if (linked && sameFilters(filters, openSavedView(linked.saved, home).applied)) {
      settled.current = linkedId;
      return;
    }
    const first = tried.current?.id !== linkedId;
    if (!first && tried.current?.at === at) return;
    tried.current = { id: linkedId, at };
    if (linked && settled.current !== linkedId && !urlFiltered) {
      apply(linked);
      if (first) sayWhatIsMissing(linked);
      return;
    }
    // The classic Board also put its built-in presets here, under names and not ids.
    if (!linked && first && settled.current !== linkedId && UUID.test(linkedId)) {
      toast.info('The saved view in this link no longer exists.');
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('view');
        return next;
      },
      { replace: true },
    );
  }, [
    projectId,
    linkedId,
    isLoaded,
    linked,
    filters,
    home,
    apply,
    sayWhatIsMissing,
    setSearchParams,
    urlFiltered,
    at,
    isError,
    reread,
    refetch,
  ]);

  return {
    home,
    views: [...views].sort(
      (a, b) =>
        Number(b.saved.home_view === home) - Number(a.saved.home_view === home) ||
        a.name.localeCompare(b.name),
    ),
    status: isLoaded ? 'ready' : isError ? 'error' : 'loading',
    retry: () => void refetch(),
    request: useCallback(() => setRequested(true), []),
    activeId: linked?.id ?? null,
    open: (view) => {
      settled.current = view.id;
      apply(view);
      sayWhatIsMissing(view);
    },
    canSaveNow: Object.keys(filters).length > 0,
    canCreate: canCreateSavedView(role, roleIsError),
    canDelete: (view) => canEditSavedView(role, roleIsError, view.createdBy, user?.id),
    save: async (name) => {
      const view = await create.mutateAsync({
        name,
        saved: toSavedConfig(home, filters),
      });
      settled.current = view.id;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('view', view.id);
          return next;
        },
        { replace: true },
      );
    },
    remove: async (view) => {
      await remove.mutateAsync(view.id);
    },
    busy: create.isPending || remove.isPending,
  };
}
