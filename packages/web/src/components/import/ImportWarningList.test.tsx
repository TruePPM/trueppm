import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ImportWarningList } from './ImportWarningList';

describe('ImportWarningList', () => {
  it('renders nothing for an empty list', () => {
    const { container } = render(<ImportWarningList warnings={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders each notice in a labelled region, not a live region', () => {
    render(<ImportWarningList warnings={['Baselines were dropped', 'Ana was not matched']} />);
    const region = screen.getByRole('region', { name: 'Import notices' });
    expect(region).toHaveTextContent('Baselines were dropped');
    expect(region).toHaveTextContent('Ana was not matched');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(region).not.toHaveAttribute('aria-live');
  });

  it('honors a custom label', () => {
    render(<ImportWarningList warnings={['x']} label="Program import notices" />);
    expect(screen.getByRole('region', { name: 'Program import notices' })).toBeInTheDocument();
  });
});
