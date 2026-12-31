/**
 * Web-rule 516: a native `<select>` states its own font size, 13px or more. Chrome on macOS
 * draws the option list at the select's computed size, so nothing on `<option>` helps (#5657).
 * AST-based, so comments are ignored and class constants are followed.
 */
import ts from 'typescript';

/** Source text keyed by path relative to `src`, e.g. `features/grid/GroupBySelector.tsx`. */
export type Sources = Record<string, string>;

export interface SelectSize {
  file: string;
  line: number;
  /** Size utilities found in the select's own className. */
  sizes: string[];
  ok: boolean;
}

const SIZE = /(?:[\w-]+:)*text-(?:xs|sm|base|lg|xl|[2-9]xl|\[\d*\.?\d+(?:px|rem)\])(?![\w-])/g;

function tooSmall(size: string): boolean {
  const value = size.slice(size.lastIndexOf('text-') + 'text-'.length);
  if (value === 'xs') return true;
  const arbitrary = /^\[(\d*\.?\d+)(px|rem)\]$/.exec(value);
  if (!arbitrary) return false;
  return Number(arbitrary[1]) * (arbitrary[2] === 'rem' ? 16 : 1) < 13;
}

export function selectSizes(sources: Sources): SelectSize[] {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string) => {
    let sf = parsed.get(file);
    if (!sf) {
      sf = ts.createSourceFile(file, sources[file], ts.ScriptTarget.Latest, true);
      parsed.set(file, sf);
    }
    return sf;
  };

  function resolveImport(from: string, spec: string): string | undefined {
    let base: string;
    if (spec.startsWith('@/')) base = spec.slice(2);
    else if (spec.startsWith('.')) base = new URL(spec, `file:///${from}`).pathname.slice(1);
    else return undefined;
    return ['.ts', '.tsx', '/index.ts', '/index.tsx']
      .map((s) => base + s)
      .find((p) => p in sources);
  }

  /** A file's constants and named imports, indexed once: a walk per identifier is slow. */
  const indexed = new Map<string, Map<string, (depth: number) => string>[]>();
  function index(file: string) {
    let found = indexed.get(file);
    if (found) return found;
    const sf = parse(file);
    const names: Map<string, (depth: number) => string>[] = [];
    const add = (name: string, read: (depth: number) => string) => {
      const slot = names.find((m) => !m.has(name));
      if (slot) slot.set(name, read);
      else names.push(new Map([[name, read]]));
    };
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const value = n.initializer;
        add(n.name.text, (depth) => expand(file, value, depth));
      }
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
        const named = n.importClause?.namedBindings;
        const target = resolveImport(file, n.moduleSpecifier.text);
        if (target && named && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            add(el.name.text, (depth) =>
              constText(target, (el.propertyName ?? el.name).text, depth),
            );
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    indexed.set(file, names);
    return names;
  }

  /** Every string a same-file or imported constant can contribute. */
  function constText(file: string, name: string, depth: number): string {
    if (depth > 4) return '';
    return index(file)
      .map((m) => m.get(name)?.(depth + 1) ?? '')
      .join(' ');
  }

  function expand(file: string, node: ts.Node, depth: number): string {
    let out = '';
    const visit = (n: ts.Node) => {
      if (
        ts.isStringLiteralLike(n) ||
        ts.isTemplateHead(n) ||
        ts.isTemplateMiddleOrTemplateTail(n)
      ) {
        out += ` ${n.text}`;
      } else if (
        ts.isIdentifier(n) &&
        !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
      ) {
        out += constText(file, n.text, depth);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out;
  }

  return Object.keys(sources)
    .filter((file) => file.endsWith('.tsx') && sources[file].includes('<select'))
    .flatMap((file) => {
      const sf = parse(file);
      const found: SelectSize[] = [];
      const visit = (n: ts.Node) => {
        if (
          (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
          n.tagName.getText(sf) === 'select'
        ) {
          const attr = n.attributes.properties.find(
            (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className',
          );
          const text = attr?.initializer ? expand(file, attr.initializer, 0) : '';
          const sizes = [...new Set(text.match(SIZE) ?? [])];
          found.push({
            file,
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            sizes,
            ok: sizes.length > 0 && !sizes.some(tooSmall),
          });
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return found;
    });
}
