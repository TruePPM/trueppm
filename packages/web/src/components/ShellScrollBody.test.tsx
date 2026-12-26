import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellScrollBody } from './ShellScrollBody';

function renderBody(scroll = true) {
  return render(
    <MemoryRouter initialEntries={['/a']}>
      <ShellScrollBody scroll={scroll}>
        <Link to="/a?lens=1">query</Link>
        <Link to="/a#top">hash</Link>
        <Link to="/b">path</Link>
      </ShellScrollBody>
    </MemoryRouter>,
  );
}

describe('ShellScrollBody', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the offset on a query or hash change and resets it on a new pathname', async () => {
    const user = userEvent.setup();
    renderBody();
    const body = screen.getByTestId('shell-scroll-body');
    body.scrollTop = 200;
    await user.click(screen.getByRole('link', { name: 'query' }));
    await user.click(screen.getByRole('link', { name: 'hash' }));
    expect(body.scrollTop).toBe(200);
    await user.click(screen.getByRole('link', { name: 'path' }));
    expect(body.scrollTop).toBe(0);
  });

  it('takes a Tab stop only while its content overflows', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    renderBody();
    await waitFor(() =>
      expect(screen.getByTestId('shell-scroll-body')).toHaveAttribute('tabindex', '0'),
    );
  });

  it('takes no Tab stop when nothing overflows', () => {
    renderBody();
    expect(screen.getByTestId('shell-scroll-body')).not.toHaveAttribute('tabindex');
  });

  it('neither scrolls nor takes a Tab stop when the child owns its scroller', () => {
    renderBody(false);
    const body = screen.getByTestId('shell-scroll-body');
    expect(body).toHaveClass('overflow-hidden');
    expect(body).not.toHaveAttribute('tabindex');
  });
});
