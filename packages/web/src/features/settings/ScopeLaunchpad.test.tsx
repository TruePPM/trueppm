import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScopeLaunchpad } from './ScopeLaunchpad';

const navigate = vi.fn();
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => navigate,
}));

const mutate = vi.fn();
vi.mock('@/hooks/useProgramSeedIo', () => ({
  useLoadSampleProgram: () => ({ mutate, isPending: false }),
}));

const onOpenDialog = vi.fn();

function renderSegment(scope: 'program' | 'project') {
  render(
    <MemoryRouter>
      <ScopeLaunchpad
        scope={scope}
        label="Segment"
        triggerClassName=""
        onOpenDialog={onOpenDialog}
      />
    </MemoryRouter>,
  );
  return screen.getByRole('button', { name: 'Segment: create, import, or use demo data' });
}

describe('ScopeLaunchpad (#2256)', () => {
  beforeEach(() => {
    navigate.mockReset();
    mutate.mockReset();
    onOpenDialog.mockReset();
  });

  it('opens a menu without navigating', async () => {
    const trigger = renderSegment('program');
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    await userEvent.click(trigger);
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      'Create a program',
      'Import a project',
      'Use demo data',
    ]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    ['Create a project', 'project'],
    ['Import a project', 'import'],
  ])('%s opens the shared dialog', async (item, dialog) => {
    await userEvent.click(renderSegment('project'));
    await userEvent.click(screen.getByRole('menuitem', { name: item }));
    expect(onOpenDialog).toHaveBeenCalledWith(dialog);
  });

  it.each([
    ['program', '/programs/g1/settings'],
    ['project', '/projects/p1/settings'],
  ] as const)('demo data lands on the %s settings', async (scope, to) => {
    mutate.mockImplementation((_, opts: { onSuccess: (r: unknown) => void }) =>
      opts.onSuccess({ program: { id: 'g1' }, landing_project_id: 'p1' }),
    );
    await userEvent.click(renderSegment(scope));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Use demo data' }));
    expect(navigate).toHaveBeenCalledWith(to);
  });
});
