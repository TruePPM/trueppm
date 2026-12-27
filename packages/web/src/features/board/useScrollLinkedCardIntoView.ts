import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

/**
 * Scroll the card a `/board?task=<id>` link arrived with into view, once, as soon
 * as it is on the page. Only the id present on arrival: a card the user clicks
 * later is already where they are looking.
 */
export function useScrollLinkedCardIntoView(): void {
  const [params] = useSearchParams();
  const [linked] = useState(() => params.get('task'));
  const done = useRef(false);
  // No deps: the card appears after the task reads resolve, on some later render.
  useEffect(() => {
    if (done.current || !linked) return;
    const id = CSS.escape(linked);
    const card = document.querySelector(`[data-board-card="${id}"], [data-board2-card="${id}"]`);
    if (!card) return;
    done.current = true;
    card.scrollIntoView?.({ block: 'center', inline: 'center' });
  });
}
