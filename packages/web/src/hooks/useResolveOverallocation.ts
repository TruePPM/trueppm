/**
 * useResolveOverallocation — manages the open/close state of the
 * ResourceOverallocationDrawer and tracks which cell triggered it.
 *
 * Returns:
 *   - target: the OverallocationTarget currently shown in the drawer (or null)
 *   - isOpen: whether the drawer is visible
 *   - openDrawer: call when an overallocated cell is activated
 *   - closeDrawer: call when the drawer is dismissed
 *   - ariaMessage: a human-readable string for aria-live announcement on open
 */

import { useState, useCallback } from 'react';
import { dayCapacityHours } from '@/features/resource/resourceUtils';
import { loadAmount } from '@/features/resources/resourceKind';
import type { OverallocationTarget } from '@/features/resource/ResourceOverallocationDrawer';

interface UseResolveOverallocationReturn {
  target: OverallocationTarget | null;
  isOpen: boolean;
  openDrawer: (t: OverallocationTarget) => void;
  closeDrawer: () => void;
  ariaMessage: string;
}

export function useResolveOverallocation(): UseResolveOverallocationReturn {
  const [target, setTarget] = useState<OverallocationTarget | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [ariaMessage, setAriaMessage] = useState('');

  const openDrawer = useCallback((t: OverallocationTarget) => {
    const capacity = dayCapacityHours(t.entry, t.hoursPerDay, t.maxUnits);
    const pct = Math.round(t.entry.load_pct);
    const over = loadAmount(Math.max(0, t.entry.hours - capacity), t.hoursPerDay, t.resourceKind);
    // The drawer's own header branch: hours assigned on a day with no capacity have no
    // percentage, and "0%" would contradict the overallocation being announced.
    const load =
      capacity > 0
        ? `is at ${pct}% on ${t.iso} — ${over} over capacity`
        : `has no capacity on ${t.iso} — ${over} assigned`;
    setAriaMessage(`Overallocation: ${t.resourceName} ${load}. Drawer open.`);
    setTarget(t);
    setIsOpen(true);
  }, []);

  const closeDrawer = useCallback(() => {
    setIsOpen(false);
    // Keep target mounted during close animation (200ms), then clear
    setTimeout(() => setTarget(null), 250);
  }, []);

  return { target, isOpen, openDrawer, closeDrawer, ariaMessage };
}
