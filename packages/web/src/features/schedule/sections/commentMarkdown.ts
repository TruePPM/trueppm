/**
 * Remark plugin for comment bodies (#5259). Comments were plain text before
 * Markdown, so everything outside the Description's subset is switched off in the
 * parser (not unwrapped afterwards): `# 3`, `> 5`, `<tag>` and `[text](url)`
 * stay on screen exactly as typed, and single newlines stay line breaks.
 *
 * It also marks up `@mentions` and `[[attachment:uuid]]` inside the parsed text,
 * so they keep working inside bold and list items, and stay literal in `code`.
 */

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, string> };
}

const DISABLED_CONSTRUCTS = [
  'autolink',
  'blockQuote',
  // A backslash in an old plain-text comment (a Windows path) stays on screen.
  'characterEscape',
  'characterReference',
  'codeFenced',
  'codeIndented',
  'definition',
  'headingAtx',
  'htmlFlow',
  'htmlText',
  'labelStartImage',
  'labelStartLink',
  'setextUnderline',
  'thematicBreak',
];

/** Stands in for `\@`, which the parser would otherwise reduce to a live `@`. */
const ESCAPED_AT = '';

const TOKEN_RE = /\[\[attachment:([0-9a-f-]{36})\]\]|(^|\s)@([A-Za-z0-9_.-]+)|\n/g;

/** Apply before parsing; `remarkComment` undoes it. */
export function escapeMentions(body: string): string {
  return body.replaceAll('\\@', ESCAPED_AT);
}

const text = (value: string): MdNode => ({
  type: 'text',
  value: value.replaceAll(ESCAPED_AT, '@'),
});

// `emphasis` is only a carrier: `data.hName` makes it render as a span.
const marker = (hProperties: Record<string, string>, label: string): MdNode => ({
  type: 'emphasis',
  data: { hName: 'span', hProperties },
  children: label ? [text(label)] : [],
});

function splitText(value: string): MdNode[] {
  const out: MdNode[] = [];
  let last = 0;
  for (const match of value.matchAll(TOKEN_RE)) {
    const [full, attachment, lead, mention] = match;
    const start = match.index + (lead?.length ?? 0);
    if (start > last) out.push(text(value.slice(last, start)));
    if (attachment) out.push(marker({ dataAttachment: attachment }, ''));
    else if (mention) out.push(marker({ dataMention: mention }, `@${mention}`));
    else out.push({ type: 'break' });
    last = match.index + full.length;
  }
  if (last < value.length) out.push(text(value.slice(last)));
  return out;
}

/**
 * A triple-backtick block parses as inline code (fences are disabled), which
 * would fold its lines into one: give each line its own code span and a break.
 */
function splitCode(node: MdNode): MdNode[] {
  const value = (node.value ?? '').replaceAll(ESCAPED_AT, '\\@');
  return value.split('\n').flatMap((line, i) => {
    const code = line ? [{ ...node, value: line }] : [];
    return i === 0 ? code : [{ type: 'break' }, ...code];
  });
}

function transform(node: MdNode): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text') return splitText(child.value ?? '');
    if (child.type === 'inlineCode') return splitCode(child);
    // A hard break (trailing spaces or a backslash) has consumed its newline.
    if (child.type === 'break') return [child];
    transform(child);
    return [child];
  });
}

export function remarkComment(this: { data: () => object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  (data.micromarkExtensions ??= []).push({ disable: { null: DISABLED_CONSTRUCTS } });
  return (tree: object) => transform(tree as MdNode);
}
