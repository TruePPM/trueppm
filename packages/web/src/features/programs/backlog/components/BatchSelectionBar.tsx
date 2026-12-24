/**
 * "N selected · Pull N to project" strip shown above the list while rows are
 * checked (#1993). Shared by the desktop list and the mobile shell.
 */

import { useEffect, useRef } from 'react';
import { Button } from '@/components/Button';
import { BATCH_PULL_MAX } from '../hooks/useBatchPull';
import { BTN_GHOST } from './styles';

interface BatchSelectionBarProps {
  count: number;
  /** While the confirm pane or sheet is open; closing it returns focus here. */
  confirmOpen: boolean;
  /** The create form holds the pane, so a confirm opened now would not show. */
  creating?: boolean;
  onPull: () => void;
  onClear: () => void;
}

export function BatchSelectionBar({
  count,
  confirmOpen,
  creating = false,
  onPull,
  onClear,
}: BatchSelectionBarProps) {
  const pullRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(confirmOpen);
  useEffect(() => {
    if (wasOpen.current && !confirmOpen) pullRef.current?.focus();
    wasOpen.current = confirmOpen;
  }, [confirmOpen]);

  if (count === 0) return null;
  const tooMany = count > BATCH_PULL_MAX;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-neutral-border bg-brand-primary-light px-3.5 py-1.5">
      <span role="status" className="flex-1 text-xs font-medium text-neutral-text-primary">
        {count} selected
        {tooMany && ` — one pull takes up to ${BATCH_PULL_MAX}`}
        {creating && ' — finish the new item first'}
      </span>
      <button type="button" className={`${BTN_GHOST} max-md:min-h-11`} onClick={onClear}>
        Clear selection
      </button>
      <Button
        ref={pullRef}
        className="max-md:min-h-11"
        variant="primary"
        onClick={onPull}
        disabled={tooMany || creating}
      >
        Pull {count} to project
      </Button>
    </div>
  );
}
