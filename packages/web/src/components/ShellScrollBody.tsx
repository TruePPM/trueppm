import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';

interface ShellScrollBodyProps {
  /** False where the child owns its scroll region (program Settings, `SettingsShell`). */
  scroll?: boolean;
  children?: ReactNode;
}

/** Whether `el`'s content is taller than its box, kept current as the page loads and resizes. */
function useOverflowsY(el: HTMLElement | null): boolean {
  const [overflows, setOverflows] = useState(false);

  useEffect(() => {
    if (!el || typeof ResizeObserver !== 'function') return;
    let frame = 0;
    const resize = new ResizeObserver(schedule);
    function measure() {
      frame = 0;
      if (el) setOverflows(el.scrollHeight - el.clientHeight > 1);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    function observe() {
      if (!el) return;
      resize.disconnect();
      resize.observe(el);
      for (const child of Array.from(el.children)) resize.observe(child);
    }
    // A page swaps its root (skeleton, lazy chunk, next route) and grows rows
    // deeper down without resizing that root, so watch the subtree as well.
    const mutation = new MutationObserver(() => {
      observe();
      schedule();
    });
    mutation.observe(el, { childList: true, subtree: true });
    observe();
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [el]);

  return overflows;
}

/**
 * The one scroll region of a project or program shell (rule 496, #5545).
 *
 * The shell owns page scroll so that a page cannot lose its lower half by
 * forgetting a scroller. A page sized `h-full` resolves to exactly this box and
 * keeps its own scroller without gaining a second scrollbar.
 *
 * The box outlives child routes, so its offset is reset when the pathname
 * changes; a query or hash change stays where the reader was. It takes a Tab
 * stop only while it actually overflows, so a keyboard user can scroll a page
 * with nothing focusable in it (rule 360).
 */
export function ShellScrollBody({ scroll = true, children }: ShellScrollBodyProps) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const { pathname } = useLocation();
  const overflows = useOverflowsY(scroll ? el : null);

  // Layout effect: it runs before the incoming page's passive effects, so a page
  // that scrolls itself to an anchor on mount still wins.
  useLayoutEffect(() => {
    if (!el) return;
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }, [el, pathname]);

  return (
    <div
      ref={setEl}
      data-testid="shell-scroll-body"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll seat, so the keyboard can reach overflow (rule 360)
      tabIndex={scroll && overflows ? 0 : undefined}
      className={
        scroll
          ? 'flex-1 min-h-0 overflow-y-auto focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-primary'
          : 'flex-1 min-h-0 overflow-hidden'
      }
    >
      {children}
    </div>
  );
}
