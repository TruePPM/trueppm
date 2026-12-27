/**
 * The card row for estimation poker (ADR-0179, issue 863) — a single-select
 * radiogroup with roving tabindex (rule 167) and arrow-key navigation. The deck follows
 * the project's estimation scale (ADR-0510); the recorded vote is always the mapped
 * integer. The trailing "?" card is the unsure vote (value `null`).
 */

import { useRef } from 'react';
import type { EstimationScale } from '@/api/types';
import { scalePoints } from '@/lib/storyPoints';

interface Card {
  value: number | null;
  label: string;
  ariaLabel: string;
}

function deck(scale: EstimationScale): Card[] {
  return [
    ...scalePoints(scale).map((p) => ({
      value: p.value,
      label: p.label,
      ariaLabel: scale === 'tshirt' ? `${p.label}, ${p.value} points` : `${p.value} points`,
    })),
    { value: null, label: '?', ariaLabel: 'Unsure' },
  ];
}

export function PokerCardRow({
  scale,
  value,
  onSelect,
  disabled = false,
  groupLabel = 'Your estimate',
}: {
  scale: EstimationScale;
  /** The selected card; `undefined` = nothing selected yet. `null` = the "?" card. */
  value: number | null | undefined;
  onSelect: (card: number | null) => void;
  disabled?: boolean;
  groupLabel?: string;
}) {
  const cards = deck(scale);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  // The roving-tabindex anchor: the selected card, or the first card when none is selected.
  const selectedIndex = cards.findIndex((c) => c.value === value);
  const anchor = selectedIndex === -1 ? 0 : selectedIndex;

  // Arrow keys move focus ONLY — they never commit a vote (web-rule 167). A vote
  // is a server write (EstimationPokerCard wires onSelect to vote.mutate), so
  // routing arrow navigation through onSelect would record a throwaway vote per
  // keypress as a keyboard user scans the row. Commit happens on activation
  // (click / Enter / Space), which the native <button>'s onClick already handles.
  function move(delta: number, from: number) {
    const next = (from + delta + cards.length) % cards.length;
    refs.current[next]?.focus();
  }

  return (
    <div role="radiogroup" aria-label={groupLabel} className="flex flex-wrap gap-1.5">
      {cards.map((card, i) => {
        const selected = card.value === value;
        return (
          <button
            key={card.label}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={card.ariaLabel}
            disabled={disabled}
            tabIndex={i === anchor ? 0 : -1}
            onClick={() => onSelect(card.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                move(1, i);
              } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                move(-1, i);
              }
            }}
            // not a placeholder (rule 122 scope): disabled by the round state or a pending vote (boundary/pending)
            className={`min-w-11 h-12 rounded border tppm-mono text-base font-medium
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
              disabled:opacity-50 disabled:cursor-not-allowed ${
                selected
                  ? 'bg-brand-primary text-neutral-text-inverse border-brand-primary'
                  : 'border-neutral-border text-neutral-text-primary hover:bg-neutral-surface'
              }`}
          >
            {card.label}
          </button>
        );
      })}
    </div>
  );
}
