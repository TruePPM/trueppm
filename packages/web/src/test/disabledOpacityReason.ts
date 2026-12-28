/**
 * Web-rule 122 gives an inert PLACEHOLDER an opacity-1 grey. A control that is off for a
 * passing reason (a pending request, no permission, a boundary) may dim instead, and must
 * say which it is in a `rule 122 scope` comment (#5391).
 */

/** How far above a class line its reason may sit: a multi-branch `className` is long. */
const REACH = 20;

/** A JSX opening tag in element position (not a `useState<string>` generic). */
const OPENING_TAG = /(?:^|\(|&&|\?|:|>|return)\s*<[A-Za-z]/;
/** An element that ended: `</x>`, `</>` or a self-closing `/>`. */
const CLOSED_ELEMENT = /<\/[\w.]*>|\/>/;
/** JSX passed as a prop (`icon={<X />}`) is part of the element being read, not a sibling. */
const PROP_ELEMENT = /=\{\s*<[^{}]*(?:\{[^{}]*\}[^{}]*)*(?:\/>|<\/[\w.]*>)\s*\}/g;
/** A constant holding class names: `const X =` followed by a string, array or line break. */
const CLASS_CONST = /^\s*(?:export )?const \w+\s*=\s*(?:$|['"`[])/;

/** Blank out comments, keeping line numbers, so prose naming a tag is not read as one. */
function codeOnly(src: string): string[] {
  return src
    .replace(/(\{|^[ \t]*)\/\*[\s\S]*?\*\//gm, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .split('\n');
}

/**
 * Whether the class line at `index` has its own reason: in the element (or constant) that
 * holds it, or in the comment directly above. The look-back ends at a sibling or parent
 * element, so a neighboring control's comment cannot answer for this one.
 */
function hasReason(lines: string[], code: string[], index: number): boolean {
  let owned = false;
  for (let i = index; i >= Math.max(0, index - REACH); i -= 1) {
    const line = code[i].replace(PROP_ELEMENT, '={}');
    // Past the owner, only comments and the plumbing around them (`{cond && (`) remain.
    if (owned && (CLOSED_ELEMENT.test(line) || OPENING_TAG.test(line) || /;\s*$/.test(line))) {
      return false;
    }
    if (!owned && i < index && CLOSED_ELEMENT.test(line)) return false;
    if (lines[i].includes('rule 122 scope')) return true;
    if (OPENING_TAG.test(line) || CLASS_CONST.test(line)) owned = true;
  }
  return false;
}

/** Every `disabled:opacity-N` line in a source file, with whether it states its reason. */
export function disabledOpacityLines(src: string): { line: number; stated: boolean }[] {
  const lines = src.split('\n');
  const code = codeOnly(src);
  return lines.flatMap((line, i) =>
    /disabled:opacity-\d/.test(line) ? [{ line: i + 1, stated: hasReason(lines, code, i) }] : [],
  );
}
