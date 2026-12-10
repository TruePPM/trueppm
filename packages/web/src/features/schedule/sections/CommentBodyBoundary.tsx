import { Component, type ReactNode } from 'react';

/**
 * Falls back to the body as typed if rendering throws. Deeply nested Markdown
 * can overflow the parser's recursion, and one such comment must not take the
 * thread down for everyone who opens the task.
 */
export class CommentBodyBoundary extends Component<
  { body: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <p className="text-sm text-neutral-text-primary whitespace-pre-wrap break-words">
        {this.props.body}
      </p>
    );
  }
}
