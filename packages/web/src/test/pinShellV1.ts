import { beforeEach } from 'vitest';

/**
 * Run a file (or `describe`) against the frozen v1 shell, for tests that assert its
 * pages on purpose. Shell v2 is the default (ADR-1774), so without this they would
 * render the v2 page. Call it above any hook that clears or sets flags. Every caller
 * is deleted with v1.
 */
export function pinShellV1(): void {
  beforeEach(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: false }));
  });
}
