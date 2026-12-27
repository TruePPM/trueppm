import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { TemplatePhasePicker } from './TemplatePhasePicker';
import { useExcludedPhases } from './useExcludedPhases';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get } }));

const row = (name: string, wbs_path: string, kind = 'task') => ({
  name,
  kind,
  depth: wbs_path.split('.').length - 1,
  wbs_path,
});
const PHASED = [
  row('Initiate', '1', 'phase'),
  row('Charter', '1.1'),
  row('Plan', '2', 'phase'),
  row('Scope', '2.1'),
  row('Budget', '2.1.1'),
];

function Host({ onChange }: { onChange: (paths: readonly string[]) => void }) {
  const [excluded, setExcluded] = useState<readonly string[]>([]);
  return (
    <TemplatePhasePicker
      templateId="t1"
      templateName="Method"
      excluded={excluded}
      onChange={(next) => {
        setExcluded(next);
        onChange(next);
      }}
    />
  );
}

async function openPicker() {
  const onChange = vi.fn();
  const user = userEvent.setup();
  renderWithProviders(<Host onChange={onChange} />);
  expect(get).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: /leave phases out/i }));
  return { user, onChange };
}

describe('TemplatePhasePicker (#3087)', () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({ data: { outline: PHASED } });
  });

  it('lists only top-level rows, all checked, and reports the one unchecked by path', async () => {
    const { user, onChange } = await openPicker();
    const plan = await screen.findByRole('checkbox', { name: /plan/i });
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(plan).toBeChecked();
    expect(screen.getByText('2 rows under it')).toBeInTheDocument();
    await user.click(plan);
    expect(onChange).toHaveBeenLastCalledWith(['2']);
    expect(screen.getByRole('button', { name: /1 left out/i })).toBeInTheDocument();
    await user.click(plan);
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('does not let the last phase be unchecked', async () => {
    const { user } = await openPicker();
    await user.click(await screen.findByRole('checkbox', { name: /plan/i }));
    expect(screen.getByRole('checkbox', { name: /initiate/i })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /plan/i })).toBeEnabled();
  });

  it('says so when the template has no phases', async () => {
    get.mockResolvedValue({ data: { outline: [row('One', '1'), row('Two', '2')] } });
    await openPicker();
    expect(await screen.findByText(/no separate phases/i)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('useExcludedPhases', () => {
  it("never carries one template's choice to another", () => {
    const { result, rerender } = renderHook(({ id }) => useExcludedPhases(id), {
      initialProps: { id: 't1' },
    });
    act(() => result.current[1](['2']));
    expect(result.current[0]).toEqual(['2']);
    rerender({ id: 't2' });
    expect(result.current[0]).toEqual([]);
  });
});
