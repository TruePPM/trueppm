import { describe, expect, it } from 'vitest';
import { formatHours, formatMoney, formatMoneyWhole } from './formatMoney';

describe('formatMoney', () => {
  it('formats in the workspace currency', () => {
    expect(formatMoney('118.00', 'USD')).toBe('$118.00');
    expect(formatMoney('-1500.5', 'USD')).toBe('-$1,500.50');
  });

  it('falls back to the code when Intl refuses the currency', () => {
    expect(formatMoney('10', 'U$')).toBe('10.00 U$');
  });
});

describe('formatMoneyWhole', () => {
  it('drops the cents of a headline amount', () => {
    expect(formatMoneyWhole('412350.49', 'USD')).toBe('$412,350');
    expect(formatMoneyWhole('0.00', 'USD')).toBe('$0');
  });

  it('keeps the cents of an amount under one unit, so it never reads as zero', () => {
    expect(formatMoneyWhole('0.40', 'USD')).toBe('$0.40');
  });

  it('falls back to the code when Intl refuses the currency', () => {
    expect(formatMoneyWhole('10.20', 'U$')).toBe('10 U$');
  });
});

describe('formatHours', () => {
  it('drops a zero fraction and groups thousands', () => {
    expect(formatHours('312.00')).toBe('312');
    expect(formatHours('1207.50')).toBe('1,207.5');
  });
});
