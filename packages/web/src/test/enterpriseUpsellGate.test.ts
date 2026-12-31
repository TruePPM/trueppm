/**
 * Rule-231 / rule-480 gate (#4398): an element that is `disabled` and also carries
 * `EnterpriseBadge` or literal "Enterprise" copy — in its own JSX subtree, in its enclosing
 * `<label>` (up to 3 levels), or in a sibling within +-2 positions (element siblings and
 * `{cond && <X/>}` / `{c ? <X/> : null}` expression children) — is a disabled upsell control on an OSS surface. It fails unless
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

const ENTERPRISE = /Enterprise/;

function isElement(n: ts.Node): n is ts.JsxElement | ts.JsxSelfClosingElement {
  return ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n);
}

function tagName(n: ts.JsxElement | ts.JsxSelfClosingElement): string {
  return (ts.isJsxElement(n) ? n.openingElement : n).tagName.getText();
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

/**
 * The words a user can see in a subtree: JSX text, string literals (attribute values and
 * `{'…'}` children) and JSX element names (`EnterpriseBadge`). Comments are trivia in the
 * TypeScript AST, so walking nodes never visits them; `getText()` would include them, which
 * is how an earlier version of this gate matched only on explanatory comments (#4398).
 */
function visibleWords(root: ts.Node): string {
  const out: string[] = [];
  const walkNode = (n: ts.Node) => {
    if (ts.isJsxText(n)) out.push(n.text);
    else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (isElement(n)) out.push(tagName(n));
    ts.forEachChild(n, walkNode);
  };
  walkNode(root);
  return out.join(' ');
}

/**
 * The control a disabled element belongs to: the nearest enclosing `<label>` within three
 * JSX levels (a disabled radio/checkbox sits inside its label), else the element itself.
 */
function controlOf(node: ts.JsxElement | ts.JsxSelfClosingElement): ts.JsxElement | ts.JsxSelfClosingElement {
  let cur: ts.Node = node;
  for (let depth = 0; depth < 3; depth++) {
    const parent: ts.Node = cur.parent;
    if (!ts.isJsxElement(parent)) break;
    if (tagName(parent) === 'label') return parent;
    cur = parent;
  }
  return node;
}

export function findDisabledUpsells(source: string, fileName = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits = new Set<string>();
  const visit = (node: ts.Node) => {
    if (isElement(node) && hasDisabledAttr(node)) {
      // Scope: the control (its label, if it has one) plus the two element siblings on
      // each side inside its wrapper — the removed inline-ENFORCE shape was
      // `<span><label><input disabled/>…</label><EnterpriseBadge/><span>…Enterprise…</span></span>`.
      const control = controlOf(node);
      const scope: ts.Node[] = [control];
      // Climb out of `{cond && (<control/>)}` / ternary wrappers to the child slot of the wrapper.
      let slot: ts.Node = control;
      while (
        slot.parent &&
        (ts.isParenthesizedExpression(slot.parent) ||
          ts.isBinaryExpression(slot.parent) ||
          ts.isConditionalExpression(slot.parent) ||
          ts.isJsxExpression(slot.parent))
      ) {
        slot = slot.parent;
      }
      const parent = slot.parent;
      if (parent && (ts.isJsxElement(parent) || ts.isJsxFragment(parent))) {
        const kids = parent.children.filter((c): c is ts.JsxChild => isElement(c) || ts.isJsxExpression(c));
        const i = kids.indexOf(slot as ts.JsxChild);
        for (let j = Math.max(0, i - 2); j <= Math.min(kids.length - 1, i + 2); j++) {
          if (j !== i) scope.push(kids[j]);
        }
      }
      if (scope.some((s) => ENTERPRISE.test(visibleWords(s)))) {
        const { line } = sf.getLineAndCharacterOfPosition(control.getStart(sf));
        hits.add(`${fileName}:${line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...hits];
}

/** Removed inline-ENFORCE shape (origin/main WorkspaceGeneralPage, pre-#4398), comments stripped. */
const INLINE_ENFORCE_FIXTURE = `const A = () => (
  <fieldset>
    <label className="flex"><input type="radio" name="p" checked={a} onChange={f} />May override</label>
    <span className="inline-flex items-center gap-1.5">
      <label className="flex cursor-not-allowed">
        <input type="radio" name="p" checked={b} disabled readOnly aria-describedby="p-enforce-enterprise-hint" />
        Enforce workspace-wide
      </label>
      <EnterpriseBadge />
      <span id="p-enforce-enterprise-hint" className="sr-only">Enforce workspace-wide requires TruePPM Enterprise.</span>
    </span>
  </fieldset>
);`;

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

  it('detects the removed inline-ENFORCE shape with no comment anywhere', () => {
    expect(INLINE_ENFORCE_FIXTURE).not.toMatch(/\/[*/]/);
    expect(findDisabledUpsells(INLINE_ENFORCE_FIXTURE)).toHaveLength(1);
    // Badge alone, or sr-only copy alone, is still enough.
    expect(
      findDisabledUpsells(
        'const A = () => <span><label><input type="radio" disabled />Enforce</label><EnterpriseBadge /></span>;',
      ),
    ).toHaveLength(1);
    expect(
      findDisabledUpsells(
        'const A = () => <span><label><input type="radio" disabled />Enforce</label><span className="sr-only">Requires Enterprise.</span></span>;',
      ),
    ).toHaveLength(1);
  });

  it('detects a conditional badge sibling and a ternary badge sibling', () => {
    expect(
      findDisabledUpsells(
        'const A = () => <span><label><input type="radio" disabled />Enforce</label>{cond && <EnterpriseBadge />}</span>;',
      ),
    ).toHaveLength(1);
    expect(
      findDisabledUpsells(
        'const A = () => <span><label><input type="radio" disabled />Enforce</label>{x ? <EnterpriseBadge /> : null}</span>;',
      ),
    ).toHaveLength(1);
    expect(
      findDisabledUpsells(
        'const A = () => <span><label><input type="radio" disabled />Enforce</label>{x ? <b>ok</b> : null}</span>;',
      ),
    ).toHaveLength(0);
  });

  it('ignores a comment that mentions Enterprise', () => {
    expect(
      findDisabledUpsells(`const A = () => (
        <span>
          {/* Enterprise registers ENFORCE through its own surface; EnterpriseBadge is not used here. */}
          <label>
            <input
              type="radio"
              disabled
              // EnterpriseBadge / Enterprise copy deliberately absent (rule 231).
            />
            Locked by your administrator
          </label>
        </span>
      );`),
    ).toHaveLength(0);
  });

  // A whole-tree scan outgrows vitest's 5 s default on a slow CI runner (3.8 s
  // passing, then timed out, #5643). The limit bounds the tree walk, not an assertion.
  it('has none in src/**/*.tsx outside the seam allowlist', { timeout: 30_000 }, () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(process.cwd(), file);
      if (rel in SEAM_ALLOWLIST) continue;
      const source = readFileSync(file, 'utf8');
      // A hit needs both a `disabled` attribute and visible "Enterprise" text, so
      // a file lacking either word cannot match and is not worth parsing.
      if (!source.includes('disabled') || !ENTERPRISE.test(source)) continue;
      offenders.push(...findDisabledUpsells(source, rel));
    }
    expect(offenders).toEqual([]);
  });
});
