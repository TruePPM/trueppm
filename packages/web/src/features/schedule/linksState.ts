import { createContext } from 'react';

/**
 * Whether the Schedule's dependency list is known yet (#3382). The bars paint before
 * the walk finishes, so anything derived from links must not read an empty list as
 * "none" unless this is `ready`. Defaults to `ready` for surfaces that only mount
 * once the links have loaded.
 */
export type LinksState = 'ready' | 'loading' | 'error';

export const LinksStateContext = createContext<LinksState>('ready');

/** Id of the sentence a slim row points `aria-describedby` at. */
export const SLIM_ROW_HINT_ID = 'schedule-slim-row-hint';

/** Said when a gesture arrives before the data it needs. */
export const TASKS_LOADING_REFUSAL = 'Still loading task details. Try again in a moment.';

export function linksRefusal(state: Exclude<LinksState, 'ready'>): string {
  return state === 'error'
    ? 'Dependencies couldn\u2019t load. Retry to work with links.'
    : 'Dependencies are still loading. Try again in a moment.';
}

/** Why the PDF cannot be drawn yet, or null when it can. `short` fits a menu label. */
export function exportBlockFor(
  state: LinksState,
  slim: boolean,
): { reason: string; short: string } | null {
  if (state !== 'ready') {
    const short = state === 'error' ? "dependencies couldn't load" : 'dependencies loading';
    return { reason: linksRefusal(state), short };
  }
  return slim ? { reason: TASKS_LOADING_REFUSAL, short: 'task details loading' } : null;
}

export function resolveLinksState(status: 'loading' | 'error' | undefined): {
  linksState: LinksState;
  linksReady: boolean;
} {
  return { linksState: status ?? 'ready', linksReady: status === undefined };
}

/** The hover or pin origin, or none while the chain cannot be known. */
export function chainIf(linksReady: boolean, taskId: string | null): string | null {
  return linksReady ? taskId : null;
}
