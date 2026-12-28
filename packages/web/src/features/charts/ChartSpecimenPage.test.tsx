import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { HEALTH_BAND_LABEL } from '../../lib/healthBand';
import * as charts from './index';
import { ChartSpecimenPage } from './ChartSpecimenPage';

describe('ChartSpecimenPage', () => {
  it('renders every specimen section with its chart', () => {
    render(<ChartSpecimenPage />);
    expect(screen.getByRole('heading', { name: 'Chart specimens' })).toBeInTheDocument();
    for (const id of ['specimen-scurve', 'specimen-burn', 'specimen-zones', 'specimen-heat']) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
  });

  it('says on the page that its data is sample data (#2238)', () => {
    render(<ChartSpecimenPage />);
    expect(screen.getByText(/^Sample data\./)).toBeInTheDocument();
  });

  it('labels the risk zones with the one health-band vocabulary', () => {
    render(<ChartSpecimenPage />);
    const zones = within(screen.getByTestId('specimen-zones'));
    const { not_computable: noBand, ...zoneLabels } = HEALTH_BAND_LABEL;
    for (const label of Object.values(zoneLabels)) {
      expect(zones.getAllByText(label).length).toBeGreaterThan(0);
    }
    // "Not computable" is the absence of a band, so it is never a zone (ADR-1464).
    expect(zones.queryByText(noBand)).not.toBeInTheDocument();
    expect(zones.queryByText('Watch')).not.toBeInTheDocument();
  });
});

describe('charts barrel', () => {
  it('exports the shared chart layer', () => {
    for (const name of [
      'SCurveChart',
      'StepBurnChart',
      'RiskZoneBand',
      'HeatCellBox',
      'HeatLegend',
      'heatCell',
      'assignLabelRows',
    ]) {
      expect(charts).toHaveProperty(name);
    }
  });
});
