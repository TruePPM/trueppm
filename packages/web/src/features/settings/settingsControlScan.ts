/// <reference types="node" />
/**
 * Test support: finds every form control the settings pages render, and the
 * `data-settings-field` anchor (if any) that encloses it.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const SRC = join(process.cwd(), 'src');
const ROOT = join(SRC, 'features/settings');
const PERSONAL_PAGES = [
  'MyGeneralPreferencesPage',
  'NotificationPreferencesPage',
  'ConnectedAccountsPage',
  'PersonalAccessTokensPage',
].map((name) => join(SRC, `features/me/${name}.tsx`));

const INTRINSIC = new Set(['input', 'select', 'textarea']);
const CONTROL_ROLE = /^(switch|radiogroup|checkbox|radio|combobox|slider|spinbutton)$/;
const CONTROL_COMPONENT =
  /(Toggle|RadioGroup|Checkbox|Picker|Select|Combobox|Checklist|Segmented|SegmentedControl)$|^Inheritable\w+Field$/;

export interface ScannedControl {
  /** Path relative to `features/settings`, as the registry's `source` spells it. */
  file: string;
  /** `<tag> name`, stable across line moves. */
  name: string;
  /** Literal anchor label, `{expression}` for a dynamic one, or null if unanchored. */
  anchor: string | null;
}

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );

/** The settings pages plus every component one import away from them. */
export function settingsSourceFiles(): string[] {
  const pages = [
    ...walk(ROOT).filter((f) => f.endsWith('.tsx') && !f.includes('.test.')),
    ...PERSONAL_PAGES,
  ];
  const all = new Set(pages);
  for (const page of pages) {
    for (const m of readFileSync(page, 'utf8').matchAll(/from '((?:@\/|\.)[^']+)'/g)) {
      const base = m[1].startsWith('@/') ? join(SRC, m[1].slice(2)) : resolve(dirname(page), m[1]);
      if (existsSync(`${base}.tsx`)) all.add(`${base}.tsx`);
    }
  }
  return [...all].sort();
}

export function scanSource(path: string, text: string): ScannedControl[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const file = relative(ROOT, path);
  const found: ScannedControl[] = [];

  const attrs = (open: ts.JsxOpeningLikeElement) => {
    const out: Record<string, string> = {};
    for (const p of open.attributes.properties) {
      if (!ts.isJsxAttribute(p)) continue;
      const init = p.initializer;
      out[p.name.getText(sf)] = !init
        ? 'true'
        : ts.isStringLiteral(init)
          ? init.text
          : ts.isJsxExpression(init)
            ? `{${init.expression?.getText(sf) ?? ''}}`
            : '';
    }
    return out;
  };

  const visit = (node: ts.Node, anchor: string | null) => {
    const open = ts.isJsxElement(node)
      ? node.openingElement
      : ts.isJsxSelfClosingElement(node)
        ? node
        : null;
    let here = anchor;
    if (open) {
      const tag = open.tagName.getText(sf);
      const a = attrs(open);
      // These two stamp their own anchor from a prop, so a call site is an anchor.
      const own = tag === 'FieldRow' ? a.label : tag === 'LifecycleCard' ? a.title : undefined;
      here = a['data-settings-field'] ?? own ?? anchor;
      if (own !== undefined || a['data-settings-field']) {
        found.push({ file, name: `<anchor> ${here}`, anchor: here });
      }
      const isControl =
        (INTRINSIC.has(tag) && a.type !== 'hidden') ||
        CONTROL_ROLE.test(a.role ?? '') ||
        // A pressable button holds a saved choice; a plain button is an action.
        a['aria-pressed'] !== undefined ||
        CONTROL_COMPONENT.test(tag);
      if (isControl) {
        const name =
          a['aria-label'] ??
          a.ariaLabel ??
          a.label ??
          a['aria-labelledby'] ??
          a.id ??
          // Tells one unlabelled pressable from another, so one exclusion cannot cover both.
          a['aria-pressed'] ??
          a.type ??
          '';
        found.push({ file, name: `<${tag}> ${name}`.trim(), anchor: here });
        // A radio group's own radios are part of it, not further controls.
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(sf, null);
  return found;
}

export function scanSettingsControls(): ScannedControl[] {
  return settingsSourceFiles().flatMap((p) => scanSource(p, readFileSync(p, 'utf8')));
}
