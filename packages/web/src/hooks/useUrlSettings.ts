import { startTransition, useCallback, useMemo, useState } from 'react';
import { usePageSearchParams } from './usePageSearchParams';
import { useViewConfigUrl } from './useViewConfigUrl';

/** Keys to change: a string sets the key, `null` removes it. */
export type UrlChanges = Record<string, string | null>;

/**
 * View settings whose only store is the address bar: the query string and one writer.
 *
 * Call the writer from an event handler, once per act. Two calls in one tick both build
 * on the same starting point, so the second would drop the first.
 */
export function useUrlWriter(): [URLSearchParams, (changes: UrlChanges) => void] {
  const [searchParams, setSearchParams] = usePageSearchParams();
  const write = useCallback(
    (changes: UrlChanges) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(changes)) {
            if (value === null) next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        // The controls are bound to the URL. Without the flush a pressed button springs
        // back until the router's transition lands.
        { replace: true, flushSync: true },
      ),
    [setSearchParams],
  );
  return [searchParams, write];
}

interface StoredUrlSettingOptions<T extends string> {
  key: string;
  /** The value, or undefined when it is missing or not one this view knows. */
  parse: (raw: string | null) => T | undefined;
  /** Re-reads the stored value when it changes, e.g. the project id. */
  scope: string | null;
  load: () => T | undefined;
  save: (value: T) => void;
  /** Leaves the URL as it is, while the setting has no effect on screen. */
  paused?: boolean;
}

export interface StoredUrlSetting<T extends string> {
  /** What is in force; undefined when nobody has chosen, so the view's default applies. */
  value: T | undefined;
  /** True when the address bar names a value. */
  inUrl: boolean;
  /** Saves the reader's own choice and puts it in the URL, with any other keys it changes. */
  set: (next: T, also?: UrlChanges) => void;
}

/**
 * A setting the browser remembers that a link can also carry (#3886).
 *
 * The link outranks the remembered choice for the visit and is never saved over it. A
 * remembered choice is written to the URL, so a copied address says what its sender sees.
 * A setting nobody has chosen stays out, which keeps an untouched address clean.
 */
export function useStoredUrlSetting<T extends string>({
  key,
  parse,
  scope,
  load,
  save,
  paused = false,
}: StoredUrlSettingOptions<T>): StoredUrlSetting<T> {
  const [searchParams, write] = useUrlWriter();
  const linked = parse(searchParams.get(key));
  // `load` is a fresh closure on every render; the scope and a save are what change it.
  const [saves, setSaves] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stored = useMemo(load, [scope, saves]);
  useViewConfigUrl({ [key]: paused || linked !== undefined ? undefined : stored });
  return {
    value: linked ?? stored,
    inUrl: linked !== undefined,
    set: (next, also) => {
      save(next);
      write({ ...also, [key]: next });
      // With the router's own transition, never ahead of it: storage re-read while the old
      // address is still on screen would be mirrored into it and bring back the keys in `also`.
      startTransition(() => setSaves((n) => n + 1));
    },
  };
}
