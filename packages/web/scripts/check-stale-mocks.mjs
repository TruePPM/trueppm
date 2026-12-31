#!/usr/bin/env node
/**
 * Compares `vi.mock` / `jest.mock` factories with the exports a branch changed.
 *
 * A factory that still provides a renamed export, or lacks a new one, does not
 * fail the suite on its own: the component under test silently gets the old
 * surface (#4401). This is an aid for the `regression-check` skill, not a CI gate.
 *
 * Reports three things for each mocked module whose exports differ from the
 * merge base: a factory key that is no longer exported, a new export a
 * non-partial factory does not provide, and a mock whose target is gone.
 * A factory with a spread is partial: only its removed keys are reported.
 *
 * Syntax-only. It does not see a changed signature behind an unchanged name, a
 * factory built by a helper (counted as unanalyzable), or Python `patch()`.
 *
 * Usage: node packages/web/scripts/check-stale-mocks.mjs [--base <ref>]
 * Exit: 0 no findings, 1 findings, 2 error.
 */
/* global process, console */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');

const parse = (path, text) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** Candidate repo-relative files an import specifier may name; [] for packages. */
export function candidates(fromFile, spec) {
  let base;
  if (spec.startsWith('.')) base = posix.join(posix.dirname(fromFile), spec);
  else if (spec.startsWith('@/')) base = `packages/web/src/${spec.slice(2)}`;
  else return [];
  const exts = ['.ts', '.tsx', '.js', '.jsx'];
  return [base, ...exts.map((e) => base + e), ...exts.map((e) => `${base}/index${e}`)].filter((p) =>
    /\.[tj]sx?$/.test(p),
  );
}

/** Value (not type-only) export names of `path`, following `export * from`. */
export function exportsOf(path, read, seen = new Set()) {
  const names = new Set();
  const text = read(path);
  if (text === null || seen.has(path)) return names;
  seen.add(path);
  const modifiers = (node) => (ts.canHaveModifiers(node) && ts.getModifiers(node)) || [];
  const has = (node, kind) => modifiers(node).some((m) => m.kind === kind);
  const addBinding = (name) => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else name.elements.forEach((el) => el.name && addBinding(el.name));
  };
  for (const node of parse(path, text).statements) {
    if (ts.isExportAssignment(node)) {
      names.add('default');
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) continue;
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        clause.elements.filter((e) => !e.isTypeOnly).forEach((e) => names.add(e.name.text));
      } else if (clause) {
        names.add(clause.name.text);
      } else if (node.moduleSpecifier) {
        const target = candidates(path, node.moduleSpecifier.text).find((p) => read(p) !== null);
        if (target) exportsOf(target, read, seen).forEach((n) => n !== 'default' && names.add(n));
      }
    } else if (has(node, ts.SyntaxKind.ExportKeyword)) {
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) continue;
      if (has(node, ts.SyntaxKind.DeclareKeyword)) continue;
      if (has(node, ts.SyntaxKind.DefaultKeyword)) names.add('default');
      else if (ts.isVariableStatement(node))
        node.declarationList.declarations.forEach((d) => addBinding(d.name));
      else if (node.name) names.add(node.name.text);
    }
  }
  return names;
}

function returnedObject(fn) {
  let body = fn.body;
  if (ts.isBlock(body)) body = body.statements.find(ts.isReturnStatement)?.expression;
  while (body && (ts.isParenthesizedExpression(body) || ts.isAsExpression(body)))
    body = body.expression;
  return body && ts.isObjectLiteralExpression(body) ? body : null;
}

/** Every `vi.mock` / `vi.doMock` / `jest.mock` call that passes a factory. */
export function mockCalls(path, text) {
  const calls = [];
  const source = parse(path, text);
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      /^(vi|jest)\.(mock|doMock)$/.test(node.expression.getText(source))
    ) {
      const [specArg, factory] = node.arguments;
      // `vi.mock(import('./x'), ...)` names the module through an import() call.
      const spec = specArg && ts.isCallExpression(specArg) ? specArg.arguments[0] : specArg;
      if (spec && ts.isStringLiteralLike(spec)) {
        const fn =
          factory && (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))
            ? factory
            : null;
        const object = fn ? returnedObject(fn) : null;
        calls.push({
          spec: spec.text,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          hasFactory: Boolean(factory) && !ts.isObjectLiteralExpression(factory),
          keys: object
            ? object.properties
                .filter((p) => p.name && !ts.isComputedPropertyName(p.name))
                .map((p) => p.name.text)
            : null,
          partial: Boolean(object?.properties.some(ts.isSpreadAssignment)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/**
 * @param testFiles repo-relative paths that contain mock calls
 * @param readHead / readBase `(path) => string | null` for each side of the diff
 */
export function findStaleMocks(testFiles, readHead, readBase) {
  const findings = [];
  let unanalyzable = 0;
  for (const file of testFiles) {
    for (const call of mockCalls(file, readHead(file) ?? '')) {
      const paths = candidates(file, call.spec);
      const before = paths.find((p) => readBase(p) !== null);
      const after = paths.find((p) => readHead(p) !== null);
      const where = `${file}:${call.line} mocks '${call.spec}'`;
      if (!after) {
        if (before) findings.push(`${where}: the module no longer exists (was ${before})`);
        continue;
      }
      if (!before) continue;
      const old = exportsOf(before, readBase);
      const now = exportsOf(after, readHead);
      const removed = [...old].filter((n) => !now.has(n));
      const added = [...now].filter((n) => !old.has(n));
      if (!call.hasFactory || (!removed.length && !added.length)) continue;
      if (!call.keys) {
        unanalyzable += 1;
        continue;
      }
      for (const name of removed.filter((n) => call.keys.includes(n)))
        findings.push(`${where}: factory still provides '${name}', which is no longer exported`);
      if (call.partial) continue;
      for (const name of added.filter((n) => !call.keys.includes(n)))
        findings.push(`${where}: factory lacks the new export '${name}'`);
    }
  }
  return { findings, unanalyzable };
}

function main(argv) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const flag = argv.indexOf('--base');
  const base = git('merge-base', flag >= 0 ? argv[flag + 1] : 'origin/main', 'HEAD').trim();
  // Working tree against the merge base, so uncommitted edits count too.
  const changed = new Set(git('diff', '--name-only', '--no-renames', base).split('\n'));
  git('ls-files', '--others', '--exclude-standard')
    .split('\n')
    .forEach((p) => changed.add(p));
  const readHead = (p) =>
    existsSync(join(root, p)) && /\.[tj]sx?$/.test(p) ? readFileSync(join(root, p), 'utf8') : null;
  const readBase = (p) => {
    if (!changed.has(p)) return readHead(p);
    try {
      return git('show', `${base}:${p}`);
    } catch {
      return null; // added on this branch
    }
  };
  const testFiles = git(
    'grep',
    '-lE',
    '--untracked',
    '(vi|jest)\\.(mock|doMock)\\(',
    '--',
    'packages/*.ts',
    'packages/*.tsx',
  )
    .split('\n')
    .filter(Boolean);
  const { findings, unanalyzable } = findStaleMocks(testFiles, readHead, readBase);
  findings.forEach((f) => console.log(f));
  console.log(
    `stale-mocks: ${findings.length} finding(s); ${testFiles.length} file(s) with mocks scanned; ` +
      `${unanalyzable} mock(s) of a changed module had a factory this check cannot read`,
  );
  return findings.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`stale-mocks: ${error.message}`);
    process.exitCode = 2;
  }
}
