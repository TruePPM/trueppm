import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithProvidersAndRouter as render } from '@/test/utils';
import { DemoTipsHint } from './DemoTipsHint';
import { useDemoTipsStore } from '@/stores/demoTipsStore';

const ctx = vi.hoisted(() => ({
  projectId: 'p-mt' as string | undefined,
  navigate: vi.fn(),
  pathname: '/projects/p-mt/overview',
  methodology: 'HYBRID' as string,
  loaded: true,
}));

vi.mock('react-router', async (orig) => ({
  ...(await orig<typeof import('react-router')>()),
  useNavigate: () => ctx.navigate,
  useLocation: () => ({ pathname: ctx.pathname }),
}));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => ctx.projectId }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({
    data: ctx.loaded
      ? {
          id: 'p-mt',
          name: 'Migration Tooling',
          program_detail: { id: 'g1' },
          effective_methodology: ctx.methodology,
        }
      : undefined,
  }),
}));
vi.mock('@/hooks/useProgramProjects', () => ({
  useProgramProjects: () => ({
    data: [
      { id: 'p-mt', name: 'Migration Tooling' },
      { id: 'p-pc', name: 'Platform Core' },
    ],
  }),
}));

describe('DemoTipsHint landing on the Dashboard (#4505)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    ctx.navigate.mockReset();
    ctx.projectId = 'p-mt';
    ctx.pathname = '/projects/p-mt/overview';
    ctx.methodology = 'HYBRID';
    ctx.loaded = true;
    useDemoTipsStore.setState({
      state: 'step1',
      target: null,
      authorRequest: 0,
      authorHandoff: false,
    });
  });

  it('"Try it" off the Schedule navigates there and flags the hand-off', () => {
    render(<DemoTipsHint />);
    fireEvent.click(screen.getByTestId('demo-tips-try'));
    expect(ctx.navigate).toHaveBeenCalledWith('/projects/p-mt/schedule');
    expect(useDemoTipsStore.getState().authorRequest).toBe(1);
    expect(useDemoTipsStore.getState().authorHandoff).toBe(true);
  });

  it('"Try it" on the Schedule stays in place with no hand-off', () => {
    ctx.pathname = '/projects/p-mt/schedule';
    render(<DemoTipsHint />);
    fireEvent.click(screen.getByTestId('demo-tips-try'));
    expect(ctx.navigate).not.toHaveBeenCalled();
    expect(useDemoTipsStore.getState().authorHandoff).toBe(false);
  });

  it.each(['step1', 'step2', 'dismissed'] as const)(
    'renders nothing on an agile project (%s)',
    (step) => {
      ctx.methodology = 'AGILE';
      useDemoTipsStore.setState({ state: step });
      const { container } = render(<DemoTipsHint />);
      expect(container.querySelector('button, a, [role="note"]')).toBeNull();
    },
  );

  it('offers "Try it" on a waterfall project', () => {
    ctx.methodology = 'WATERFALL';
    render(<DemoTipsHint />);
    expect(screen.getByTestId('demo-tips-try')).toBeInTheDocument();
  });

  it('offers nothing until the project is known', () => {
    ctx.loaded = false;
    render(<DemoTipsHint />);
    expect(screen.queryByTestId('demo-tips-try')).toBeNull();
  });

  it('consumeAuthorHandoff is one-shot', () => {
    useDemoTipsStore.getState().requestAuthor({ handoff: true });
    expect(useDemoTipsStore.getState().consumeAuthorHandoff()).toBe(true);
    expect(useDemoTipsStore.getState().consumeAuthorHandoff()).toBe(false);
  });

  it('step 2 offers the Platform Core sprints stop as a real link', () => {
    useDemoTipsStore.setState({ state: 'step2' });
    render(<DemoTipsHint />);
    const link = screen.getByTestId('demo-tips-sprints');
    expect(link).toHaveAttribute('href', '/projects/p-pc/sprints');
    expect(screen.queryByTestId('demo-tips-try')).toBeNull();
  });
});
