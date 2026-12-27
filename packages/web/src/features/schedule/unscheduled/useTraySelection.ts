import { useCallback, useMemo, useState } from 'react';

/** Which rows of one tray are checked. Rows that leave the tray leave the selection. */
export function useTraySelection(ids: string[], preselect = false) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(preselect ? ids : []));
  const checked = useMemo(() => ids.filter((id) => picked.has(id)), [ids, picked]);
  const toggle = useCallback(
    (id: string) =>
      setPicked((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const toggleAll = useCallback(
    () => setPicked(checked.length === ids.length ? new Set() : new Set(ids)),
    [checked.length, ids],
  );
  return { checked, isChecked: (id: string) => picked.has(id), toggle, toggleAll };
}

export type TraySelection = ReturnType<typeof useTraySelection>;
