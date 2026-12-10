import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RestrictedMarkdown } from '@/components/markdown/RestrictedMarkdown';
import { CommentBodyBoundary } from './CommentBodyBoundary';
import { escapeMentions, remarkComment } from './commentMarkdown';

function html(body: string): HTMLElement {
  const { container } = render(
    <RestrictedMarkdown
      value={escapeMentions(body)}
      remarkPlugins={[remarkComment]}
      components={{
        span: ({ node, children }) => {
          const p = node?.properties ?? {};
          if (typeof p.dataAttachment === 'string') return <i data-testid="att">chip</i>;
          return <mark>{children}</mark>;
        },
      }}
    />,
  );
  return container;
}

const REF = '[[attachment:00000000-0000-4000-8000-000000000001]]';

describe('comment Markdown (#5259)', () => {
  it('renders the Description subset', () => {
    const c = html('**bold** *it* `code`\n\n- one\n- two\n\n1. first');
    expect(c.querySelector('strong')?.textContent).toBe('bold');
    expect(c.querySelector('em')?.textContent).toBe('it');
    expect(c.querySelector('code')?.textContent).toBe('code');
    expect(c.querySelectorAll('ul li')).toHaveLength(2);
    expect(c.querySelectorAll('ol li')).toHaveLength(1);
  });

  // Comments written as plain text must not lose characters.
  it.each([
    '# 3 on the punch list',
    '> 5 days late',
    'use <div class="x"> here',
    'see [the doc](https://example.com)',
    '![img](https://example.com/a.png)',
    '<https://example.com>',
    'a &amp; b',
    '---',
    'file_name_with_underscores',
    String.raw`C:\_tmp\.cfg \* \#`,
  ])('keeps %s as typed', (body) => {
    expect(html(body).textContent).toBe(body);
  });

  it.each(['a\nb', 'a  \nb', 'a\\\nb'])('renders one line break for %j', (body) => {
    const c = html(body);
    expect(c.querySelectorAll('br')).toHaveLength(1);
    expect(c.textContent).toBe('a\nb');
  });

  it('keeps the lines of a pasted triple-backtick block apart', () => {
    const c = html('```\nnpm ci\nnpm test\n```');
    expect([...c.querySelectorAll('code')].map((n) => n.textContent)).toEqual([
      'npm ci',
      'npm test',
    ]);
    expect(c.querySelectorAll('br')).toHaveLength(1);
  });

  it('creates no link, image or raw element', () => {
    const c = html('[x](javascript:alert(1)) <script>alert(1)</script> <img src=x onerror=a>');
    expect(c.querySelector('a, img, script')).toBeNull();
  });

  it('marks mentions and attachment refs inside bold and list items', () => {
    const c = html(`**@ana** and\n- ping @backend-team\n- see ${REF}`);
    expect([...c.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      '@ana',
      '@backend-team',
    ]);
    expect(c.querySelector('li [data-testid="att"]')).not.toBeNull();
  });

  it('leaves an escaped mention and a mention in code literal', () => {
    const c = html('\\@ana `@bob \\@cy`');
    expect(c.querySelector('mark')).toBeNull();
    expect(c.textContent).toBe('@ana @bob \\@cy');
  });

  it('falls back to the typed text when rendering overflows the stack', () => {
    // Thrown by hand: whether deep nesting really overflows depends on the
    // runtime's stack size, which differs between machines and CI.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function Overflow(): never {
      throw new RangeError('Maximum call stack size exceeded');
    }
    const { container } = render(
      <CommentBodyBoundary body="- - - x">
        <Overflow />
      </CommentBodyBoundary>,
    );
    expect(container.textContent).toBe('- - - x');
    vi.restoreAllMocks();
  });
});
