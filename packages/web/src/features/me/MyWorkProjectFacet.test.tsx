import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MyWorkTask } from '@/hooks/useMyWork';
import { MyWorkProjectFacet, projectOptions, resolveProjectFilter } from './MyWorkProjectFacet';

const row = (project_id: string, project_name: string) =>
  ({ project_id, project_name }) as MyWorkTask;

const TWO = projectOptions([row('p2', 'Harbor'), row('p1', 'Bayside'), row('p2', 'Harbor')]);

describe('My Work project facet (#2446)', () => {
  it('lists each project once, by name', () => {
    expect(TWO).toEqual([
      { id: 'p1', name: 'Bayside' },
      { id: 'p2', name: 'Harbor' },
    ]);
  });

  it('renders nothing for zero or one project', () => {
    const { container, rerender } = render(
      <MyWorkProjectFacet options={[]} selected={null} onChange={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <MyWorkProjectFacet
        options={projectOptions([row('p1', 'Bayside'), row('p1', 'Bayside')])}
        selected={null}
        onChange={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('defaults to all and reports a pick, and all as null', () => {
    const onChange = vi.fn();
    render(<MyWorkProjectFacet options={TWO} selected={null} onChange={onChange} />);
    const select = screen.getByRole('combobox', { name: 'Filter by project' });
    expect(select).toHaveValue('');
    fireEvent.change(select, { target: { value: 'p2' } });
    expect(onChange).toHaveBeenLastCalledWith('p2');
  });

  it('ignores a URL value that names no loaded project, or when only one is left', () => {
    expect(resolveProjectFilter('p1', TWO)).toBe('p1');
    expect(resolveProjectFilter('gone', TWO)).toBeNull();
    expect(resolveProjectFilter(null, TWO)).toBeNull();
    expect(resolveProjectFilter('p1', [{ id: 'p1', name: 'Bayside' }])).toBeNull();
  });
});
