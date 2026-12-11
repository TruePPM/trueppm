import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { setDeploymentFlagDefaults } from '@/lib/featureFlags';
import { editionQueryOptions } from '@/hooks/useEdition';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';

/**
 * Flags the hosted read-only demo turns on by default: the demo shows the
 * redesigned shell so evaluators see where the product is going.
 */
const DEMO_FLAG_DEFAULTS: Readonly<Record<string, boolean>> = {
  [SHELL_V2_FLAG]: true,
};

/**
 * Seeds the deployment flag defaults from `/edition/`'s `demo_read_only`.
 *
 * The demo runs the same published web image as every other install, so this
 * cannot be a build-time default. As with the demo's light-theme default in
 * `useThemeInit`, it is never written to localStorage: a `?ff` or
 * `setFeatureFlag` override still wins. Until `/edition/` answers, and on every
 * normal install, no deployment default applies. Call once, from `App`.
 */
export function useDemoFlagDefaults(): void {
  // App sits above the QueryClientProvider, so pass the shared client explicitly.
  const { data: edition } = useQuery(editionQueryOptions, queryClient);
  const isDemo = edition?.demo_read_only === true;

  useEffect(() => {
    setDeploymentFlagDefaults(isDemo ? DEMO_FLAG_DEFAULTS : {});
  }, [isDemo]);
}
