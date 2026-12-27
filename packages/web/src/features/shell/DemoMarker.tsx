import { useCallback, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { DEMO_INSTALL_HREF } from '@/lib/demoInstall';
import { parseDemoResetLine } from './demoResetSchedule';

const FOCUS =
  'rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';
const TEXT_LINK = `font-semibold text-brand-primary underline underline-offset-2 hover:no-underline ${FOCUS}`;

/** The two top bars sit on different surfaces, so the resting colors differ. */
const TONE = {
  surface: {
    marker: 'border-neutral-text-secondary/60 text-neutral-text-secondary',
    link: 'text-brand-primary',
  },
  chrome: {
    marker: 'border-chrome-text-secondary/60 text-chrome-text-secondary',
    link: 'text-chrome-text-primary',
  },
} as const;

/**
 * The read-only demo's only standing disclosure (#4502, Pass 6 frames 2A/2B): a
 * top-bar marker that opens an explainer, plus a "Try it" link from 640px up.
 * It takes no chrome row, so row 3 is always the view's own toolbar.
 *
 * A **withdrawal** (rule 379): loading, a failed `/edition/` read and a normal
 * install all render nothing.
 */
export function DemoMarker({ tone = 'surface' }: { tone?: keyof typeof TONE }) {
  const demo = useDemoMode();
  const phone = useBreakpoint() === 'sm';
  const [open, setOpen] = useState(false);
  const markerRef = useRef<HTMLButtonElement>(null);
  // Safari does not focus a button on click, so the opener is restored by hand.
  const close = useCallback(() => {
    setOpen(false);
    markerRef.current?.focus();
  }, []);
  const titleId = useId();

  if (demo.isLoading || !demo.isDemoReadOnly) return null;

  const resetLine = parseDemoResetLine(demo.resetSchedule);
  const colors = TONE[tone];

  return (
    <>
      <button
        ref={markerRef}
        type="button"
        aria-label="Read-only demo, about this demo"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="demo-marker"
        onClick={() => setOpen(true)}
        // 28px pill, 44px target through the sized `before:` box (rules 5, 330).
        className={`relative inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-dashed px-2.5 text-xs font-medium before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-full before:min-w-[44px] before:-translate-x-1/2 before:-translate-y-1/2 before:content-[''] focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 ${colors.marker}`}
      >
        <span aria-hidden="true">◌</span>
        {phone ? 'Demo' : 'Read-only demo'}
      </button>
      {/* Phone keeps Try it in the sheet only: the header has no room (Q2.4). */}
      <a
        href={DEMO_INSTALL_HREF}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="demo-try-link"
        className={`relative hidden shrink-0 whitespace-nowrap text-xs font-semibold underline underline-offset-2 before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-full before:min-w-[44px] before:-translate-x-1/2 before:-translate-y-1/2 before:content-[''] hover:no-underline min-[640px]:inline ${FOCUS} ${colors.link}`}
      >
        Try it
      </a>
      {open &&
        (phone ? (
          <BottomSheet isOpen onClose={close} titleId={titleId}>
            <Explainer titleId={titleId} resetLine={resetLine} onClose={close} sheet />
          </BottomSheet>
        ) : (
          createPortal(
            <ExplainerDialog titleId={titleId} resetLine={resetLine} onClose={close} />,
            document.body,
          )
        ))}
    </>
  );
}

interface ExplainerProps {
  titleId: string;
  resetLine: string | null;
  onClose: () => void;
}

function ExplainerDialog(props: ExplainerProps) {
  const trapRef = useFocusTrap<HTMLDivElement>(true, props.onClose);
  return (
    <>
      <div
        aria-hidden="true"
        className="fixed inset-0 z-50 bg-neutral-overlay motion-safe:animate-scrim-fade"
        onPointerDown={props.onClose}
        data-testid="demo-explainer-scrim"
      />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={props.titleId}
        tabIndex={-1}
        className="fixed right-3 top-14 z-50 max-h-[calc(100vh-4rem)] w-[min(24rem,calc(100vw-1.5rem))] overflow-y-auto rounded-card border border-neutral-border bg-neutral-surface shadow-pop focus:outline-none"
      >
        <Explainer {...props} />
      </div>
    </>
  );
}

function Explainer({
  titleId,
  resetLine,
  onClose,
  sheet = false,
}: ExplainerProps & { sheet?: boolean }) {
  return (
    <div className="flex flex-col gap-3 p-4 text-sm text-neutral-text-primary">
      <div className="flex items-start justify-between gap-2">
        <h2 id={titleId} className="text-base font-semibold">
          This is a read-only demo
        </h2>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className={`-mr-2 -mt-2 inline-flex h-11 w-11 shrink-0 items-center justify-center text-lg text-neutral-text-secondary ${FOCUS}`}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <p>
        You can open, filter and explore everything. Changes are refused by the server, not just
        hidden.
      </p>
      {resetLine && <p>{resetLine}</p>}
      <p>
        TruePPM is self-hosted. Your own install keeps your data on your servers, and the MCP server
        ships with it.
      </p>
      {/* Edition disclosure (#3968): a question answered, never an upsell. */}
      <p className="flex flex-wrap items-center gap-x-1.5">
        <span>Community edition</span>
        <span aria-hidden="true">·</span>
        <a
          href="https://docs.trueppm.com/overview/#open-core-model"
          target="_blank"
          rel="noopener noreferrer"
          className={`inline-flex min-h-11 items-center ${TEXT_LINK}`}
        >
          What&apos;s included
        </a>
        <span aria-hidden="true">·</span>
        <Link
          to="/demo/admin-preview"
          data-testid="demo-admin-preview-link"
          onClick={onClose}
          className={`inline-flex min-h-11 items-center ${TEXT_LINK}`}
        >
          Admin screens
        </Link>
      </p>
      <a
        href={DEMO_INSTALL_HREF}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="demo-install-link"
        className={`inline-flex min-h-11 items-center justify-center rounded-control bg-brand-primary px-4 font-semibold text-neutral-text-inverse hover:opacity-90 ${FOCUS}`}
      >
        Try it · one-command install
      </a>
      <p className="text-xs text-neutral-text-secondary">
        Opens the installation guide. Apache 2.0, no sign-up.
      </p>
      {sheet && (
        <button
          type="button"
          onClick={onClose}
          className={`inline-flex min-h-11 items-center justify-center font-semibold text-neutral-text-secondary ${FOCUS}`}
        >
          Keep exploring
        </button>
      )}
    </div>
  );
}
