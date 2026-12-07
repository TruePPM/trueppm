/**
 * Returns the first non-empty environment variable among `names`, or throws
 * naming every variable it looked for.
 *
 * Credentials for the live-stack specs (e2e/integration, e2e/bench) come only
 * from the environment: a literal fallback is a hard-coded password in the
 * tree. Call this at module load in a spec that cannot run without the value,
 * so a missing variable fails the file immediately with a clear message.
 * Only the integration and bench Playwright configs load those directories;
 * the mocked `web:e2e` suite never imports this from a spec it runs.
 */
export function requireEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== '') return value;
  }
  throw new Error(`Missing required environment variable: set ${names.join(' or ')}.`);
}
