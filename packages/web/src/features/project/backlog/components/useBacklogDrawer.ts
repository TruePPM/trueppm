import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import type { TaskField } from '@/hooks/useTaskField';

interface BacklogDrawer {
  /** The sheet is modal on a phone; beside the list on a desktop it is not. */
  isMobile: boolean;
  trapRef: RefObject<HTMLDivElement | null>;
  closeRef: RefObject<HTMLButtonElement | null>;
}

/**
 * What the story and epic drawers share as surfaces: modality, focus and Escape. They
 * hold no draft, so closing never asks. Each field commits itself as it unmounts.
 */
export function useBacklogDrawer({
  onClose,
  focusId,
  busy = false,
}: {
  onClose: () => void;
  /** Land here on open instead of on Close. */
  focusId?: string;
  /** Re-seat focus when this flips: a write in flight can disable the focused control. */
  busy?: boolean;
}): BacklogDrawer {
  const isMobile = useBreakpoint() === 'sm';
  const trapRef = useFocusTrap<HTMLDivElement>(isMobile, undefined, busy);
  const closeRef = useRef<HTMLButtonElement>(null);
  const firstFocus = useRef(focusId);
  useEffect(() => {
    const t = setTimeout(() => {
      const target = firstFocus.current ? document.getElementById(firstFocus.current) : null;
      (target ?? closeRef.current)?.focus();
    }, 50);
    return () => clearTimeout(t);
  }, []);

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) close.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return { isMobile, trapRef, closeRef };
}

/** Enter commits a one-line field. Escape reverts it first; the next one closes the drawer. */
export function fieldKeys(field: TaskField, { multiline = false } = {}) {
  return (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !multiline) e.currentTarget.blur();
    if (e.key === 'Escape' && field.cancel()) e.stopPropagation();
  };
}
