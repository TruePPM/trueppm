import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { DemoMarker } from './DemoMarker';
import { DEMO_INSTALL_HREF } from '@/lib/demoInstall';

const demo = { isLoading: false, isDemoReadOnly: true, resetSchedule: null as string | null };
let breakpoint = 'lg';
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => demo }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => breakpoint }));

const renderMarker = () => render(<DemoMarker />, { wrapper: MemoryRouter });
const marker = () => screen.getByRole('button', { name: 'Read-only demo, about this demo' });

describe('DemoMarker (#4502)', () => {
  beforeEach(() => {
    Object.assign(demo, { isLoading: false, isDemoReadOnly: true, resetSchedule: null });
    breakpoint = 'lg';
  });

  it.each([
    ['the read is unsettled', { isLoading: true }],
    ['this is not the demo, or the read failed', { isDemoReadOnly: false }],
  ])('renders nothing while %s', (_label, state) => {
    Object.assign(demo, state);
    const { container } = renderMarker();
    expect(container).toBeEmptyDOMElement();
  });

  it('says "Read-only demo" on desktop and "Demo" on a phone, with one accessible name', () => {
    const { unmount } = renderMarker();
    expect(marker()).toHaveTextContent('Read-only demo');
    unmount();
    breakpoint = 'sm';
    renderMarker();
    expect(marker()).toHaveTextContent(/^◌Demo$/);
  });

  it('opens a labeled dialog with everything the demo bar carried, and Esc returns focus', async () => {
    demo.resetSchedule = '0 3 * * *';
    renderMarker();
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(marker());

    const dialog = screen.getByRole('dialog', { name: 'This is a read-only demo' });
    expect(dialog).toHaveTextContent('Changes are refused by the server, not just hidden.');
    expect(dialog).toHaveTextContent(/resets daily at 03:00 UTC/);
    expect(dialog).toHaveTextContent('Community edition');
    expect(screen.getByRole('link', { name: "What's included" })).toHaveAttribute(
      'href',
      'https://docs.trueppm.com/overview/#open-core-model',
    );
    expect(screen.getByRole('link', { name: 'Admin screens' })).toHaveAttribute(
      'href',
      '/demo/admin-preview',
    );
    expect(screen.getByRole('link', { name: 'Try it · one-command install' })).toHaveAttribute(
      'href',
      DEMO_INSTALL_HREF,
    );
    expect(screen.queryByRole('button', { name: 'Keep exploring' })).toBeNull();

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(marker()).toHaveFocus();
  });

  it('omits the reset line when the server sends no schedule', async () => {
    renderMarker();
    await userEvent.click(marker());
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/reset/i);
  });

  it('carries a plain "Try it" link beside the marker, to the installation guide', () => {
    renderMarker();
    expect(screen.getByRole('link', { name: 'Try it' })).toHaveAttribute('href', DEMO_INSTALL_HREF);
  });

  it('is a sheet on a phone, and "Keep exploring" closes it back to the marker', async () => {
    breakpoint = 'sm';
    renderMarker();
    await userEvent.click(marker());
    expect(screen.getByTestId('bottom-sheet-scrim')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Admin screens' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep exploring' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(marker()).toHaveFocus();
  });
});
