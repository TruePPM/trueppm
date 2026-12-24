/**
 * Format a server amount (a decimal string) in the workspace currency.
 *
 * Formatting only: the API owns every amount, and a surface never adds, subtracts or
 * multiplies one. An unknown currency code falls back to "<amount> <code>" because the
 * workspace setting accepts any three letters and `Intl` throws on some of them.
 */
export function formatMoney(value: string, currency: string): string {
  const amount = Number(value);
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** Format a server hour count (a decimal string): "312", "7.5". */
export function formatHours(value: string): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(Number(value));
}

/**
 * An amount without cents, for a headline figure or a chip: "$412,350".
 *
 * An amount under one whole unit keeps its cents, so a real $0.40 never reads as "$0".
 */
export function formatMoneyWhole(value: string, currency: string): string {
  const amount = Number(value);
  if (amount !== 0 && Math.abs(amount) < 1) return formatMoney(value, currency);
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(amount);
  } catch {
    return `${amount.toFixed(0)} ${currency}`;
  }
}
