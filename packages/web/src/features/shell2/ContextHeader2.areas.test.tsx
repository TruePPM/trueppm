import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { ContextHeader2 } from './ContextHeader2';

const areas = vi.hoisted(() => ({ off: new Set<string>() }));
vi.mock('@/features/capabilities/useCapabilities', async () => {
  const { areaForPath } = await import('@/lib/capabilities');
  return {
    useCapabilities: () => ({
      capabilities: [],
      off: areas.off,
      isPathOff: (path: string) => areas.off.has(areaForPath(path) ?? ''),
      workspaceName: 'Northwind',
      isLoading: false,
    }),
  };
});
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => undefined }));
vi.mock('@/hooks/useProgramId', () => ({ useProgramId: () => 'pm-1' }));
vi.mock('@/hooks/useProgram', () => ({
  useProgram: () => ({ data: { id: 'pm-1', name: 'Platform', code: 'PM', my_role: 300 } }),
}));
vi.mock('@/hooks/useIntentPrefetch', () => ({ useIntentPrefetch: () => () => ({}) }));

describe('program header with an area off (ADR-1460)', () => {
  it('drops the People view, and keeps it while the area is on', () => {
    areas.off = new Set();
    const on = renderWithRouter(<ContextHeader2 />, { initialEntries: ['/programs/PM/overview'] });
    expect(screen.getByRole('link', { name: /People/ })).toBeInTheDocument();
    on.unmount();
    areas.off = new Set(['resources']);
    renderWithRouter(<ContextHeader2 />, { initialEntries: ['/programs/PM/overview'] });
    expect(screen.queryByRole('link', { name: /People/ })).not.toBeInTheDocument();
  });
});
