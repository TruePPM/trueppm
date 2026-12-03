import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TimesheetStateTrack } from './TimesheetStateTrack';

describe('TimesheetStateTrack', () => {
  it('shows Draft, Submitted and Approved, with the current step as a glyph-and-word chip', () => {
    render(<TimesheetStateTrack status="submitted" />);
    const chip = screen.getByTestId('timesheet-status-chip');
    expect(chip).toHaveTextContent('Submitted');
    expect(chip).toHaveTextContent('●');
    expect(screen.getByLabelText('Timesheet state')).toHaveTextContent(/Draft/);
    expect(screen.getByLabelText('Timesheet state')).toHaveTextContent(/Approved/);
  });

  it('names the third step Returned, and returned is a neutral outline, not red', () => {
    render(<TimesheetStateTrack status="returned" />);
    const chip = screen.getByTestId('timesheet-status-chip');
    expect(chip).toHaveTextContent('Returned');
    expect(chip).toHaveAttribute('data-tone', 'neutral');
    expect(chip.className).not.toMatch(/critical/);
  });

  it('reads an unsubmitted week as the neutral "Not submitted"', () => {
    render(<TimesheetStateTrack status="draft" />);
    expect(screen.getByTestId('timesheet-status-chip')).toHaveTextContent('Not submitted');
    expect(screen.getByTestId('timesheet-status-chip')).toHaveAttribute('data-tone', 'neutral');
  });
});
