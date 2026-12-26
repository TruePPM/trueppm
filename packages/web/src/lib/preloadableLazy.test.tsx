import { lazy as reactLazy, Suspense, useEffect, type ComponentType } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lazyWithPreload } from './preloadableLazy';

/** Renders `Component` and reports whether the Suspense fallback ever committed. */
function renderWatchingFallback(Component: ComponentType) {
  const committed = vi.fn();
  function Fallback() {
    useEffect(() => {
      committed();
    }, []);
    return <p>skeleton</p>;
  }
  render(
    <Suspense fallback={<Fallback />}>
      <Component />
    </Suspense>,
  );
  return committed;
}

const Page = () => <p>page</p>;
const load = () => Promise.resolve({ default: Page });

describe('lazyWithPreload (#5543)', () => {
  afterEach(cleanup);

  it('control: React.lazy commits the fallback although the module has resolved', async () => {
    const module = load();
    await module;
    const committed = renderWatchingFallback(reactLazy(() => module));
    expect(committed).toHaveBeenCalled();
    expect(await screen.findByText('page')).toBeInTheDocument();
  });

  it('renders synchronously, with no fallback commit, once preloaded', async () => {
    const Component = lazyWithPreload(load);
    await Component.preload();
    const committed = renderWatchingFallback(Component);
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(committed).not.toHaveBeenCalled();
  });

  it('loads on the first visit when it was not preloaded', async () => {
    const committed = renderWatchingFallback(lazyWithPreload(load));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(committed).toHaveBeenCalled();
  });

  it('does not remount the page when the module arrives', async () => {
    const mounted = vi.fn();
    function Stable() {
      useEffect(() => {
        mounted();
      }, []);
      return <p>stable</p>;
    }
    const Component = lazyWithPreload(() => Promise.resolve({ default: Stable }));
    const view = render(
      <Suspense fallback={null}>
        <Component />
      </Suspense>,
    );
    await screen.findByText('stable');
    await act(() => Component.preload());
    view.rerender(
      <Suspense fallback={null}>
        <Component />
      </Suspense>,
    );
    expect(mounted).toHaveBeenCalledTimes(1);
  });

  it('caches no failure: a later visit imports again', async () => {
    const flaky = vi.fn(load).mockRejectedValueOnce(new Error('offline'));
    const Component = lazyWithPreload(flaky);
    await expect(Component.preload()).resolves.toBeUndefined();
    renderWatchingFallback(Component);
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it('a visit during a background load that fails still gets its own import', async () => {
    let fail = (_: Error) => {};
    const flaky = vi.fn(load).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const Component = lazyWithPreload(flaky);
    const background = Component.preload();
    renderWatchingFallback(Component);
    await act(async () => {
      fail(new Error('boom'));
      await background;
    });
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(flaky).toHaveBeenCalledTimes(2);
  });
});
