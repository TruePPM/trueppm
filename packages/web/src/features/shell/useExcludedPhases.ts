import { useCallback, useState } from 'react';

/**
 * Which top-level rows of the chosen template to leave out of the apply (#3087).
 *
 * The choice is stored with the template it was made for and reads as empty for any
 * other one, so switching templates can never send one template's paths to another.
 */
export function useExcludedPhases(
  templateId: string | null,
): [readonly string[], (paths: readonly string[]) => void] {
  const [choice, setChoice] = useState<{ templateId: string | null; paths: readonly string[] }>({
    templateId: null,
    paths: [],
  });
  const set = useCallback(
    (paths: readonly string[]) => setChoice({ templateId, paths }),
    [templateId],
  );
  return [choice.templateId === templateId ? choice.paths : NONE, set];
}

const NONE: readonly string[] = [];
