/**
 * `React.lazy` that can be loaded ahead of its first render (#5543).
 *
 * `React.lazy` suspends on its first render even when the module is already on
 * the device, which commits the Suspense fallback, and React 19 then holds a
 * just-shown fallback for 300 ms before replacing it. Once the module here has
 * loaded, the factory answers with an already-resolved thenable, so React reads
 * the component in the same render: no fallback, no hold. The component type is
 * one stable lazy for its whole life, so nothing remounts.
 *
 * Declarations carrying a `preload` group are also the list the background
 * loader (`src/lib/routePreload.ts`) works through, so that list cannot name a
 * chunk that no declaration uses.
 */
import { lazy, type LazyExoticComponent } from 'react';
import { importInBackground, withImportRetry } from '@/lib/chunkReload';

/** What must be asking before a chunk is worth loading in the background. */
export type PreloadGroup =
  | 'shell'
  | 'project'
  | 'program'
  | 'workspace-settings'
  | 'workspace-admin';

export interface PreloadOptions {
  preload?: PreloadGroup;
  /** Checked when the chunk's turn comes; false skips it (e.g. a flagged-off view). */
  when?: () => boolean;
}

// Exactly what `React.lazy` accepts, without spelling its `any` here.
type Lazyable = Awaited<ReturnType<Parameters<typeof lazy>[0]>>['default'];

export type PreloadableComponent<T extends Lazyable> = LazyExoticComponent<T> & {
  /** Loads the module without rendering it. Never rejects and never reloads the page. */
  preload: () => Promise<void>;
};

export interface PreloadEntry {
  group: PreloadGroup;
  when?: () => boolean;
  preload: () => Promise<void>;
  isLoaded: () => boolean;
}

const entries: PreloadEntry[] = [];

/** Every declaration that asked for background loading, in declaration order. */
export function preloadEntries(): readonly PreloadEntry[] {
  return entries;
}

/**
 * Declares a code-split component. Use it in place of `React.lazy` for every
 * route and route-level panel: it keeps the ADR-1249 import retry for a real
 * visit, and renders without a fallback once the module has loaded.
 *
 * @param load The dynamic import, exactly as it would be passed to `React.lazy`.
 * @param options Background-loading group; omit for public, auth and redirect routes.
 * @returns A lazy component with a `preload()` method.
 */
export function lazyWithPreload<T extends Lazyable>(
  load: () => Promise<{ default: T }>,
  options: PreloadOptions = {},
): PreloadableComponent<T> {
  let loaded: { default: T } | undefined;
  let inFlight: Promise<unknown> | undefined;

  const fetchModule = async () => {
    const module = await load();
    loaded = module;
    return module;
  };
  const visit = withImportRetry(fetchModule);

  const component = lazy<T>(() => {
    if (loaded) return resolved(loaded);
    // Share a pending background load. It never rejects; if it failed, the
    // visit goes on to its own import with the full retry and reload path.
    if (inFlight) return inFlight.then(() => loaded ?? visit());
    return visit();
  }) as PreloadableComponent<T>;

  component.preload = async () => {
    if (loaded) return;
    inFlight ??= importInBackground(fetchModule).finally(() => {
      inFlight = undefined;
    });
    await inFlight;
  };

  if (options.preload) {
    entries.push({
      group: options.preload,
      when: options.when,
      preload: component.preload,
      isLoaded: () => loaded !== undefined,
    });
  }
  return component;
}

/**
 * A thenable that settles during `then()`. `React.lazy` calls `then` and reads
 * the outcome in the same tick; a native promise would answer a microtask later,
 * after React had already suspended.
 */
function resolved<V>(value: V): Promise<V> {
  return { then: (onFulfilled: (v: V) => void) => onFulfilled(value) } as unknown as Promise<V>;
}
