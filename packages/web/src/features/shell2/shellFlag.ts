/**
 * The client flag that picks the shell: on (the default, ADR-1774) is shell v2, off
 * is the frozen v1 shell, kept for one release. `?ff=-shell_v2`, or the account menu's
 * switch, turns it off for this browser; `?ff=shell_v2` turns it back on. Lives in its own module so a page outside
 * the shell (the login page) can read it without pulling both shells into its chunk.
 */
export const SHELL_V2_FLAG = 'shell_v2';
