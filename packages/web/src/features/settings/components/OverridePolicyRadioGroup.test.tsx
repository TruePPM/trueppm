import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  OverridePolicyRadioGroup,
  type OverridePolicyId,
  type OverridePolicyOption,
} from './OverridePolicyRadioGroup';

const mockEdition = vi.hoisted(() => ({ edition: 'community' as 'community' | 'enterprise' }));
vi.mock('@/hooks/useEdition', () => ({
  useEdition: () => ({ edition: mockEdition.edition, isLoading: false }),
}));

const OPTIONS: readonly OverridePolicyOption[] = [
  { id: 'suggest', label: 'Suggest', hint: 'h', enterprise: false },
  { id: 'inherit', label: 'Inherit', hint: 'h', enterprise: false },
  { id: 'enforce', label: 'Enforce', hint: 'h', enterprise: true },
];

function renderGroup(value: OverridePolicyId = 'suggest') {
  return render(
    <OverridePolicyRadioGroup name="p" options={OPTIONS} value={value} onChange={() => undefined} />,
  );
}

describe('OverridePolicyRadioGroup edition gate (#4398)', () => {
  it('omits the Enterprise option in community — not disabled, absent', () => {
    mockEdition.edition = 'community';
    renderGroup();
    expect(screen.getByRole('radio', { name: /Suggest/ })).toBeEnabled();
    expect(screen.queryByRole('radio', { name: /Enforce/ })).toBeNull();
    expect(screen.queryByText(/requires TruePPM Enterprise/i)).toBeNull();
  });

  it('renders an enabled Enterprise option in the enterprise edition', () => {
    mockEdition.edition = 'enterprise';
    renderGroup();
    expect(screen.getByRole('radio', { name: /Enforce/ })).toBeEnabled();
    // An enabled option needs no "requires Enterprise" hint, and nothing points at one.
    expect(screen.queryByText(/requires TruePPM Enterprise/i)).toBeNull();
  });

  it('shows a stored ENFORCE as its effective SUGGEST in community, never an empty group', () => {
    mockEdition.edition = 'community';
    renderGroup('enforce');
    expect(screen.getByRole('radio', { name: /Suggest/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Inherit/ })).not.toBeChecked();
  });

  it('shows a stored ENFORCE as-is in the enterprise edition', () => {
    mockEdition.edition = 'enterprise';
    renderGroup('enforce');
    expect(screen.getByRole('radio', { name: /Enforce/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Suggest/ })).not.toBeChecked();
  });
});
