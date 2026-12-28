import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useFeatureFlag } from '@/lib/featureFlags';
import { directoryPersonPath } from './peoplePath';

export interface PersonLinks {
  /**
   * This person's Directory record, or `null` when the reader cannot open the
   * Directory, so the caller draws plain text rather than a dead link.
   */
  directory: (resourceId: string) => string | null;
}

/**
 * Where a person's name leads. Any signed-in user may read the Directory, so the
 * one thing that closes it is the workspace's Resources area switch (ADR-1460),
 * which `/resources` and `/people` both belong to.
 */
export function usePersonLinks(): PersonLinks {
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  const { isPathOff } = useCapabilities();
  const off = isPathOff('/people');
  return { directory: (id) => (off ? null : directoryPersonPath(id, v2)) };
}
