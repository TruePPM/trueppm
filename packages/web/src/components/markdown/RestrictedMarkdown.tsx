import type { ComponentProps } from 'react';
import Markdown from 'react-markdown';

/**
 * Markdown subset shared by the task Description (issue 1048) and task comments
 * (#5259): paragraphs, bold, italic, bullet/numbered lists, inline code and line
 * breaks. Anything outside this whitelist is unwrapped to its text content, and
 * the narrow allow-list is the XSS floor. `skipHtml` drops any raw HTML nodes
 * (react-markdown never executes raw HTML without rehype-raw, which is
 * deliberately not enabled).
 */
const ALLOWED_MARKDOWN_ELEMENTS = ['p', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'br'];

// Style the rendered nodes with arbitrary child variants rather than
// react-markdown's `components` override. Tailwind's JIT compiles each `[&_x]:`.
const RENDERED_MARKDOWN_CLASSES = [
  'text-sm leading-relaxed text-neutral-text-primary break-words',
  '[&_p]:mb-2 [&_p:last-child]:mb-0',
  '[&_ul]:mb-2 [&_ul:last-child]:mb-0 [&_ul]:list-disc [&_ul]:pl-5',
  '[&_ol]:mb-2 [&_ol:last-child]:mb-0 [&_ol]:list-decimal [&_ol]:pl-5',
  '[&_li]:my-0.5',
  '[&_strong]:font-semibold',
  '[&_code]:rounded [&_code]:bg-neutral-surface-sunken [&_code]:px-1 [&_code]:py-0.5',
  '[&_code]:tppm-mono [&_code]:text-[0.85em]',
].join(' ');

type MarkdownProps = ComponentProps<typeof Markdown>;

export function RestrictedMarkdown({
  value,
  remarkPlugins,
  components,
}: {
  value: string;
  remarkPlugins?: MarkdownProps['remarkPlugins'];
  /** Supplying `components.span` also admits `span`, which only a plugin can emit. */
  components?: MarkdownProps['components'];
}) {
  return (
    <div className={RENDERED_MARKDOWN_CLASSES}>
      <Markdown
        allowedElements={
          components?.span ? [...ALLOWED_MARKDOWN_ELEMENTS, 'span'] : ALLOWED_MARKDOWN_ELEMENTS
        }
        unwrapDisallowed
        skipHtml
        remarkPlugins={remarkPlugins}
        components={components}
      >
        {value}
      </Markdown>
    </div>
  );
}

/** The syntax hint shown under every Markdown textarea. */
export function MarkdownSyntaxHint() {
  return (
    <p className="mt-1 text-xs text-neutral-text-secondary">
      Markdown supported: <span className="tppm-mono">**bold**</span>,{' '}
      <span className="tppm-mono">- lists</span>, <span className="tppm-mono">1. numbered</span>,{' '}
      <span className="tppm-mono">`code`</span>
    </p>
  );
}
