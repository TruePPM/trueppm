/* global process */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

/**
 * Source gate for per-user date formatting (#4394). eslint rejects raw
 * `toLocaleDateString` / `toLocaleTimeString` / `Intl.DateTimeFormat` under
 * src/features with no file exemptions; `toLocaleString` is left to this scan
 * because eslint's selector cannot tell a date call from number grouping.
 */
const WEB_ROOT = process.cwd();
const FEATURES = resolve(WEB_ROOT, 'src/features');
// `new Date(...).toLocaleString(` or a `toLocaleString` given date/time options.
const DATE_TO_LOCALE_STRING =
  /new Date\((?:[^()]|\([^()]*\))*\)\s*\.toLocaleString\(|\.toLocaleString\([^)]*?\{[^}]*\b(weekday|month|day|year|hour|minute|timeZone)\b/;

describe('date-format guard', () => {
  it('no feature file formats a date through toLocaleString', () => {
    const offenders = readdirSync(FEATURES, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => DATE_TO_LOCALE_STRING.test(readFileSync(resolve(FEATURES, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the scan matches the shapes it exists to catch, and not number grouping', () => {
    expect('new Date(data.resolved_at).toLocaleString()').toMatch(DATE_TO_LOCALE_STRING);
    expect("d.toLocaleString(undefined, { month: 'short' })").toMatch(DATE_TO_LOCALE_STRING);
    expect('count.toLocaleString()').not.toMatch(DATE_TO_LOCALE_STRING);
  });

  it('eslint grants no feature file a blanket exemption', () => {
    const cfg = readFileSync(resolve(WEB_ROOT, 'eslint.config.js'), 'utf8');
    expect(cfg).toContain(
      "files: ['src/features/**/*.{ts,tsx}'],\n    ignores: ['src/**/*.test.{ts,tsx}'],\n    rules: {\n      'no-restricted-properties'",
    );
  });

  it('the guard rejects a reintroduced en-US toLocaleDateString in a feature file', async () => {
    // Lint a temporary on-disk probe, not `lintText` against an existing path:
    // type-aware parsing needs the file to exist in the TS project, and `lintText`
    // pointed at an existing feature file returned zero messages for every rule (the
    // guard looked dead on CI and locally, while a real file on disk fires it). A
    // unique name keeps parallel vitest workers from sharing the probe.
    const probe = resolve(
      WEB_ROOT,
      `src/features/auth/__dateGuardProbe_${process.pid}_${Date.now()}.ts`,
    );
    writeFileSync(probe, "export const f = (d: Date) => d.toLocaleDateString('en-US');\n");
    try {
      const eslint = new ESLint({ cwd: WEB_ROOT, cache: false });
      const [res] = await eslint.lintFiles([probe]);
      // Compare the rule ids as data so a failure prints what ESLint actually returned
      // (a parse error or an ignored-file warning reads very differently from a missing rule).
      expect(res.messages.map((m) => `${m.ruleId}: ${m.message.slice(0, 120)}`)).toEqual(
        expect.arrayContaining([expect.stringContaining('no-restricted-properties')]),
      );
    } finally {
      rmSync(probe, { force: true });
    }
    // A cold type-aware ESLint run (parser program build) costs 5+ s, which is the
    // default vitest timeout, so the timeout is explicit rather than left to race it.
  }, 60_000);
});
