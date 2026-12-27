import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * Ref for a surface that can be removed without its reader asking: by a
 * collaborator's edit, a refetch, or a focus-state change. If focus is inside at
 * that moment it goes to `handOff` instead of falling to `<body>` (#3134 `T11`,
 * web rule 368). Focus that is elsewhere is never moved.
 *
 * It is a ref callback with a cleanup, not an effect, so it follows the element
 * itself: React detaches the ref while the node is still in the document, both
 * when the owning component unmounts and when the component returns `null`.
 * The callback must stay stable, or every re-render would detach it and move
 * focus out of a surface that is staying; `handOff` is therefore read through a
 * ref rather than listed as a dependency.
 */
export function useFocusHandoff(handOff: () => void): (node: HTMLElement | null) => void {
  const handOffRef = useRef(handOff);
  useLayoutEffect(() => {
    handOffRef.current = handOff;
  });
  return useCallback((node: HTMLElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement)) handOffRef.current();
    };
  }, []);
}
