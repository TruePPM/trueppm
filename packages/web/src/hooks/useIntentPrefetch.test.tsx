import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { INTENT_DWELL_MS, useIntentPrefetch, type Prefetch } from './useIntentPrefetch';

function Links({ first, second }: { first: Prefetch; second?: Prefetch }) {
  const intent = useIntentPrefetch();
  return (
    <>
      <a href="#a" {...intent(first)}>
        A
      </a>
      <a href="#b" {...intent(second)}>
        B
      </a>
    </>
  );
}

function setup(first: Prefetch = vi.fn(), second: Prefetch = vi.fn()) {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <Links first={first} second={second} />
    </QueryClientProvider>,
  );
  const [a, b] = [screen.getByText('A'), screen.getByText('B')];
  return { a, b, first, second, view, client };
}

const rest = () => act(() => void vi.advanceTimersByTime(INTENT_DWELL_MS));
const hover = (el: Element) => fireEvent.pointerEnter(el, { pointerType: 'mouse' });

function stubNetwork(connection: { saveData?: boolean; effectiveType?: string }, onLine = true) {
  Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(onLine);
}

beforeEach(() => {
  vi.useFakeTimers();
  useAuthStore.setState({ isAuthenticated: true, sessionExpired: false });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'connection');
});

describe('useIntentPrefetch', () => {
  it('waits for the dwell on hover and on focus', () => {
    const { a, first } = setup();
    hover(a);
    act(() => void vi.advanceTimersByTime(INTENT_DWELL_MS - 1));
    expect(first).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(first).toHaveBeenCalledTimes(1);
    fireEvent.focus(a);
    rest();
    expect(first).toHaveBeenCalledTimes(2);
  });

  it('starts at once on a press, and does not fire again when the dwell would have ended', () => {
    const { a, first } = setup();
    hover(a);
    fireEvent.pointerDown(a);
    expect(first).toHaveBeenCalledTimes(1);
    rest();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('fires only the destination the pointer rests on after a sweep', () => {
    const { a, b, first, second } = setup();
    hover(a);
    fireEvent.pointerLeave(a);
    hover(b);
    rest();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('cancels on blur and ignores a touch pointer-enter', () => {
    const { a, first } = setup();
    fireEvent.focus(a);
    fireEvent.blur(a);
    fireEvent.pointerEnter(a, { pointerType: 'touch' });
    rest();
    expect(first).not.toHaveBeenCalled();
  });

  it('drops a pending dwell on unmount', () => {
    const { a, first, view } = setup();
    hover(a);
    view.unmount();
    rest();
    expect(first).not.toHaveBeenCalled();
  });

  it('does not fire when the session ends during the dwell', () => {
    const { a, first } = setup();
    hover(a);
    useAuthStore.setState({ sessionExpired: true });
    rest();
    useAuthStore.setState({ sessionExpired: false, isAuthenticated: false });
    fireEvent.pointerDown(a);
    expect(first).not.toHaveBeenCalled();
  });

  it.each([
    ['data saver', { saveData: true }, true],
    ['2G', { effectiveType: '2g' }, true],
    ['slow 2G', { effectiveType: 'slow-2g' }, true],
    ['offline', {}, false],
  ])('skips on %s', (_name, connection, onLine) => {
    stubNetwork(connection, onLine);
    const { a, first } = setup();
    fireEvent.pointerDown(a);
    hover(a);
    rest();
    expect(first).not.toHaveBeenCalled();
  });

  it('runs on a 4G connection', () => {
    stubNetwork({ effectiveType: '4g', saveData: false });
    const { a, first } = setup();
    fireEvent.pointerDown(a);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('swallows a prefetch that throws', () => {
    const { a } = setup(() => {
      throw new Error('boom');
    });
    expect(() => fireEvent.pointerDown(a)).not.toThrow();
  });
});
