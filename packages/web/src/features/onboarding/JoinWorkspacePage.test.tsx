import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinWorkspacePage, tokenFromHash } from './JoinWorkspacePage';

const post = vi.hoisted(() => vi.fn());
vi.mock('axios', async () => {
  const actual = await vi.importActual<typeof import('axios')>('axios');
  return { ...actual, default: { ...actual.default, post } };
});

function httpError(status: number) {
  return Object.assign(new Error('x'), { isAxiosError: true, response: { status, data: {} } });
}

beforeEach(() => {
  post.mockReset();
  window.location.hash = '#tok_123';
});
afterEach(() => {
  window.location.hash = '';
});

describe('JoinWorkspacePage', () => {
  it('posts the fragment token and the email, then says to check email', async () => {
    const user = userEvent.setup();
    post.mockResolvedValue({ data: { queued: true, detail: 'ok' } });
    render(<JoinWorkspacePage />);
    await user.type(screen.getByLabelText('Email'), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Send me an invite' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Check your email');
    expect(post).toHaveBeenCalledWith('/api/v1/workspace/invites/accept/link/', {
      token: 'tok_123',
      email: 'ana@x.io',
    });
  });

  it('drops the token from the address bar once read, and still redeems it', async () => {
    const user = userEvent.setup();
    post.mockResolvedValue({ data: { queued: true, detail: 'ok' } });
    window.history.replaceState(null, '', '/join?ref=mail#tok_123');
    render(<JoinWorkspacePage />);
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('tok_123');
    expect(window.location.search).toBe('?ref=mail');
    await user.type(screen.getByLabelText('Email'), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Send me an invite' }));
    expect(post).toHaveBeenCalledWith('/api/v1/workspace/invites/accept/link/', {
      token: 'tok_123',
      email: 'ana@x.io',
    });
  });

  it('a dead link shows the invalid state', async () => {
    const user = userEvent.setup();
    post.mockRejectedValue(httpError(400));
    render(<JoinWorkspacePage />);
    await user.type(screen.getByLabelText('Email'), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Send me an invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid or has expired');
  });

  it('rate limiting keeps the form and asks to wait', async () => {
    const user = userEvent.setup();
    post.mockRejectedValue(httpError(429));
    render(<JoinWorkspacePage />);
    await user.type(screen.getByLabelText('Email'), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Send me an invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Wait a minute');
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('with no token in the URL, shows the invalid state without a form', () => {
    window.location.hash = '';
    render(<JoinWorkspacePage />);
    expect(screen.getByRole('alert')).toHaveTextContent('invalid or has expired');
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument();
  });

  it('tokenFromHash strips the leading #', () => {
    expect(tokenFromHash('#abc')).toBe('abc');
    expect(tokenFromHash('')).toBe('');
  });

  it('keeps the form and the token when the server rejects only the email', async () => {
    const user = userEvent.setup();
    post.mockRejectedValueOnce(
      Object.assign(new Error('x'), {
        isAxiosError: true,
        response: { status: 400, data: { email: ['Enter a valid email address.'] } },
      }),
    );
    post.mockResolvedValueOnce({ data: { queued: true, detail: 'ok' } });
    render(<JoinWorkspacePage />);
    await user.type(screen.getByLabelText('Email'), 'a@b');
    await user.click(screen.getByRole('button', { name: 'Send me an invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('doesn’t look right');
    expect(screen.queryByText(/invalid or has expired/)).not.toBeInTheDocument();
    await user.clear(screen.getByLabelText('Email'));
    await user.type(screen.getByLabelText('Email'), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Send me an invite' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Check your email');
    expect(post).toHaveBeenLastCalledWith('/api/v1/workspace/invites/accept/link/', {
      token: 'tok_123',
      email: 'ana@x.io',
    });
  });
});
