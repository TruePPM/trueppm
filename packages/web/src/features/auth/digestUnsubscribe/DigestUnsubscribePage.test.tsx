import { render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import axios, { AxiosError, type AxiosResponse } from 'axios';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DigestUnsubscribePage } from './DigestUnsubscribePage';

afterEach(() => vi.restoreAllMocks());

const show = (hash: string) =>
  render(
    <MemoryRouter initialEntries={[`/digest-unsubscribe${hash}`]}>
      <DigestUnsubscribePage />
    </MemoryRouter>,
  );
const failure = (status: number) =>
  new AxiosError('x', undefined, undefined, undefined, { status } as AxiosResponse);

describe('DigestUnsubscribePage', () => {
  it('sends nothing until the button is pressed, then the token once', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: {} });
    show('#token=abc:def');
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Stop the email' }));
    expect(await screen.findByRole('heading', { name: 'The email is stopped' })).toBeVisible();
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/digest-unsubscribe/', {
      token: 'abc:def',
    });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each(['', '#', '#other=1'])('a link without a token (%s) offers no button', (hash) => {
    show(hash);
    expect(screen.getByRole('heading', { name: 'This link isn’t valid' })).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a refused token says the link is not valid', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(failure(400));
    show('#token=bad');
    await userEvent.click(screen.getByRole('button', { name: 'Stop the email' }));
    expect(await screen.findByRole('heading', { name: 'This link isn’t valid' })).toBeVisible();
  });

  it.each([429, 503])('a %s keeps a way to try again', async (status) => {
    const post = vi.spyOn(axios, 'post').mockRejectedValueOnce(failure(status));
    show('#token=ok');
    await userEvent.click(screen.getByRole('button', { name: 'Stop the email' }));
    post.mockResolvedValueOnce({ data: {} });
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'The email is stopped' })).toBeVisible(),
    );
  });
});
