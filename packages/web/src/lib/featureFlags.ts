import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'trueppm.featureFlags';
const URL_PARAM = 'ff';

type FlagMap = Record<string, boolean>;

/**
 * Coerce arbitrary input into the `{flag: boolean}` shape used internally.
 * Exported only for unit testing the validation branches — production code
 * should call `parseEnvDefaults()` or `readStoredFlags()`.
 */
export function coerceFlagMap(raw: unknown): FlagMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: FlagMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function parseEnvDefaults(): FlagMap {
  const raw: unknown = import.meta.env.VITE_FEATURE_FLAGS;
  if (typeof raw !== 'string' || !raw) return {};
  try {
    return coerceFlagMap(JSON.parse(raw));
  } catch {
    // Malformed VITE_FEATURE_FLAGS — treat as empty.
    return {};
  }
}

const ENV_DEFAULTS = parseEnvDefaults();

function parseFlags(raw: string | null): FlagMap {
  if (!raw) return {};
  try {
    return coerceFlagMap(JSON.parse(raw));
  } catch {
    // Corrupted localStorage entry — ignore and treat as empty.
    return {};
  }
}

function readStoredFlags(): FlagMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    return parseFlags(localStorage.getItem(STORAGE_KEY));
  } catch {
    // Storage blocked — the same as nothing stored.
    return {};
  }
}

function writeStoredFlags(flags: FlagMap): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(flags));
  held = null;
  notifySubscribers();
}

// What this tab was reading when another tab changed the flags. A flag swaps the
// whole layout, which remounts the page and drops whatever is half typed, so
// another tab's choice waits for this tab's next load or its own change.
let held: FlagMap | null = null;

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) held ??= parseFlags(e.oldValue);
  });
}

const subscribers = new Set<() => void>();

function notifySubscribers(): void {
  for (const cb of subscribers) cb();
}

function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  return () => void subscribers.delete(cb);
}

// What a flag resolves to when neither the browser nor the build says otherwise.
// `shell_v2` is on since ADR-1774; the entry goes when the v1 shell is removed.
const PRODUCT_DEFAULTS: Readonly<FlagMap> = { shell_v2: true };

/** The value with no per-browser override: the build's default, else the product's. */
function defaultValue(name: string): boolean {
  if (name in ENV_DEFAULTS) return ENV_DEFAULTS[name];
  return PRODUCT_DEFAULTS[name] ?? false;
}

function getSnapshot(name: string): boolean {
  const stored = held ?? readStoredFlags();
  if (name in stored) return stored[name];
  return defaultValue(name);
}

/**
 * Read a runtime feature flag. Resolution order:
 *   1. localStorage runtime override (per-browser, persists)
 *   2. `VITE_FEATURE_FLAGS` build-time defaults (an install-wide choice)
 *   3. `PRODUCT_DEFAULTS`
 *   4. Off
 *
 * The hook re-renders when the flag is toggled in this tab (via setFeatureFlag).
 * A change made in another tab does not apply until this tab loads again.
 */
export function useFeatureFlag(name: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot(name),
    () => defaultValue(name),
  );
}

/** Imperative override — writes to localStorage and re-renders all subscribers. */
export function setFeatureFlag(name: string, value: boolean): void {
  const current = readStoredFlags();
  writeStoredFlags({ ...current, [name]: value });
}

/** Imperative read — for non-React code paths. */
export function isFeatureFlagEnabled(name: string): boolean {
  return getSnapshot(name);
}

/**
 * Apply `?ff=flag_name` URL params on app start. Comma-separates multiple
 * (`?ff=a,b`). A named flag is set to true, and one with a leading `-`
 * (`?ff=-a`) to false, in localStorage, so the choice persists across
 * navigations and outranks every default. Strips the `ff` param after applying.
 */
export function applyFeatureFlagsFromUrl(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  const param = url.searchParams.get(URL_PARAM);
  if (!param) return;
  const names = param
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== '-');
  if (!names.length) return;
  const current = readStoredFlags();
  for (const name of names) {
    if (name.startsWith('-')) current[name.slice(1)] = false;
    else current[name] = true;
  }
  writeStoredFlags(current);
  url.searchParams.delete(URL_PARAM);
  window.history.replaceState(null, '', url.toString());
}
