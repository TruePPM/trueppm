/**
 * Rule-231 / rule-480 gate (#4398): an element that is `disabled` and also carries
 * `EnterpriseBadge` or literal "Enterprise" copy — in its own JSX subtree or in an
 * immediate sibling — is a disabled upsell control on an OSS surface. It fails unless
 * the file is an explicit seam. Without this gate, "the review sweep only runs on
 * diffs" is how ~10 such controls accumulated in workspace settings.
 */
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

/** Files allowed to pair a disabled control with Enterprise copy. One reason each. */
const SEAM_ALLOWLIST: Record<string, string> = {
  'src/features/settings/workspace/WorkspaceRolesPage.tsx':
    'rule 121 / 231(b) seam: the Roles & permissions matrix is where governance is reached for',
};

const SRC = join(process.cwd(), 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx$/.test(name) && !/\.test\.tsx$/.test(name)) out.push(p);
  }
  return out;
}

const ENTERPRISE = /EnterpriseBadge|Enterprise/;

function isElement(n: ts.Node): n is ts.JsxElement | ts.JsxSelfClosingElement {
  return ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n);
}

function hasDisabledAttr(n: ts.JsxElement | ts.JsxSelfClosingElement): boolean {
  const open = ts.isJsxElement(n) ? n.openingElement : n;
  return open.attributes.properties.some((a) => {
    if (!ts.isJsxAttribute(a) || a.name.getText() !== 'disabled') return false;
    const init = a.initializer;
    // `disabled={false}` is an enabled control, not a violation.
    return !(
      init &&
      ts.isJsxExpression(init) &&
      init.expression?.kind === ts.SyntaxKind.FalseKeyword
    );
  });
}

export function findDisabledUpsells(source: string, fileName = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node) => {
    if (isElement(node) && hasDisabledAttr(node)) {
      const scope: ts.Node[] = [node];
      const parent = node.parent;
      if (ts.isJsxElement(parent) || ts.isJsxFragment(parent)) {
        const kids = parent.children.filter(isElement);
        const i = kids.indexOf(node);
        if (i > 0) scope.push(kids[i - 1]);
        if (i >= 0 && i < kids.length - 1) scope.push(kids[i + 1]);
      }
      if (scope.some((s) => ENTERPRISE.test(s.getText(sf)))) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(`${fileName}:${line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe('no disabled Enterprise upsell controls outside seams (rules 231/480, #4398)', () => {
  it('detects a disabled control carrying EnterpriseBadge (not vacuous)', () => {
    expect(
      findDisabledUpsells('const A = () => <div><button disabled>Sync</button><EnterpriseBadge /></div>;'),
    ).toHaveLength(1);
    expect(
      findDisabledUpsells('const A = () => <button disabled>Sync (Enterprise only)</button>;'),
    ).toHaveLength(1);
    expect(
      findDisabledUpsells('const A = () => <div><button disabled={false}>Sync</button><EnterpriseBadge /></div>;'),
    ).toHaveLength(0);
    expect(findDisabledUpsells('const A = () => <button disabled>Save</button>;')).toHaveLength(0);
  });

  it('has none in src/**/*.tsx outside the seam allowlist', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(process.cwd(), file);
      if (rel in SEAM_ALLOWLIST) continue;
      offenders.push(...findDisabledUpsells(readFileSync(file, 'utf8'), rel));
    }
    expect(offenders).toEqual([]);
  });
});
