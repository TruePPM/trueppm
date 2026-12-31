import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { isAxiosError } from 'axios';
import { apiClient } from '@/api/client';
import { DownloadIcon } from '@/components/Icons';
import { toast } from '@/components/Toast';
import { filenameFromDisposition } from '@/features/settings/hooks/useBugReportExport';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useDownloadAnnouncer } from '@/hooks/useDownloadAnnouncer';
import { saveBlob } from '@/lib/saveBlob';

type PageSize = 'letter' | 'a4';

const SIZES: { size: PageSize; label: string }[] = [
  { size: 'letter', label: 'Project summary (Letter)' },
  { size: 'a4', label: 'Project summary (A4)' },
];

/** Trigger, panel and item classes for the shell the menu sits in. */
const LOOK = {
  chrome: {
    trigger:
      'hidden lg:inline-flex shrink-0 items-center gap-1 h-8 px-2.5 rounded-control border border-chrome-border/15 text-sm font-medium text-chrome-text-primary hover:bg-neutral-text-primary/5 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface aria-disabled:cursor-progress',
    panel: 'rounded-card border border-neutral-border bg-neutral-surface p-1',
    item: 'rounded-control text-neutral-text-primary hover:bg-neutral-surface-raised focus:ring-brand-primary',
    note: 'text-neutral-text-secondary',
  },
  shell2: {
    trigger:
      "relative hidden h-8 shrink-0 items-center gap-1 rounded-md border border-p1-hairline-strong px-2.5 text-xs font-medium text-p1-text-1 hover:bg-p1-surface-2 before:absolute before:left-0 before:top-1/2 before:h-11 before:w-full before:-translate-y-1/2 before:content-[''] focus:outline-none focus:ring-2 focus:ring-p1-focus aria-disabled:cursor-progress md:inline-flex",
    panel: 'rounded-lg border border-p1-hairline-strong bg-p1-surface-1 p-1 shadow-pop',
    item: 'rounded-md text-p1-text-1 hover:bg-p1-surface-2 focus:ring-p1-focus',
    note: 'text-p1-text-2',
  },
} as const;

function errorText(err: unknown): string {
  return isAxiosError(err) && err.response?.status === 409
    ? 'The latest status update no longer matches its record, so it isn’t exported.'
    : 'The project summary didn’t download. Try again.';
}

/**
 * The project header's Export menu: a one-page summary PDF on Letter or A4 (#1200).
 *
 * The server chooses the content (the latest posted update, or the live plan when there
 * is none) and exporting never posts an update. Shown to project members only, the
 * audience the endpoint answers. Hidden on a phone; the previous layout's one top bar has
 * room for it only from `lg`, below which it would squeeze the location switcher and the
 * health chip.
 */
export function ProjectExportMenu({
  projectId,
  look,
}: {
  projectId: string;
  look: keyof typeof LOOK;
}) {
  const { role } = useCurrentUserRole(projectId);
  const { announce, region } = useDownloadAnnouncer();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const menuId = useId();
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open,
    width: 260,
    estimatedHeight: 150,
    align: 'right',
    onDismiss: () => setOpen(false),
  });

  // Seated on the commit that mounts the menu, so a key pressed straight after Enter
  // reaches the first item. preventScroll: the panel is not positioned yet.
  useLayoutEffect(() => {
    if (open) items.current[0]?.focus({ preventScroll: true });
  }, [open]);

  if (role === null) return null;
  const classes = LOOK[look];

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const run = async (size: PageSize) => {
    close();
    setBusy(true);
    announce('Preparing the project summary.');
    try {
      const res = await apiClient.get<Blob>(`/projects/${projectId}/summary/pdf/`, {
        params: { size },
        responseType: 'blob',
      });
      saveBlob(
        res.data,
        filenameFromDisposition(res.headers?.['content-disposition']) ??
          `project-summary-${size}.pdf`,
      );
      announce('Project summary downloaded.');
    } catch (err) {
      announce('');
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent) => {
    // The panel is portaled but still a React child of the header, so its keys would
    // otherwise reach the header's own handlers.
    e.stopPropagation();
    const at = items.current.findIndex((el) => el === document.activeElement);
    const last = SIZES.length - 1;
    const next: Record<string, number> = {
      ArrowDown: at === last ? 0 : at + 1,
      ArrowUp: at <= 0 ? last : at - 1,
      Home: 0,
      End: last,
    };
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      close();
    } else if (e.key in next) {
      e.preventDefault();
      items.current[next[e.key]]?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-disabled={busy || undefined}
        className={classes.trigger}
        data-testid="project-export"
        onClick={() => {
          if (!busy) setOpen((o) => !o);
        }}
      >
        <DownloadIcon className="h-4 w-4" aria-hidden="true" />
        {busy ? 'Exporting…' : 'Export'}
      </button>
      {region}
      {open &&
        popoverStyle &&
        createPortal(
          <div
            ref={popoverRef}
            style={popoverStyle}
            className={`z-50 overflow-y-auto ${classes.panel}`}
          >
            <div
              id={menuId}
              role="menu" // dropdown-scroll-ok: the panel around it has popoverStyle's max height and overflow-y-auto
              tabIndex={-1}
              aria-label="Export"
              aria-describedby={`${menuId}-note`}
              onKeyDown={onMenuKeyDown}
            >
              {SIZES.map(({ size, label }, i) => (
                <button
                  key={size}
                  ref={(el) => {
                    items.current[i] = el;
                  }}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => void run(size)}
                  className={`flex min-h-11 w-full items-center px-2.5 text-left text-sm focus:outline-none focus:ring-2 focus:ring-inset ${classes.item}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p id={`${menuId}-note`} className={`px-2.5 pb-1.5 pt-1 text-xs ${classes.note}`}>
              One page: the latest status update, or the live plan if none is posted.
            </p>
          </div>,
          document.body,
        )}
    </>
  );
}
