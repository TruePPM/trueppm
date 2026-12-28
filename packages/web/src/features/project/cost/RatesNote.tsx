/**
 * Visible statement of which rates priced a cost figure (#5592). A resource has one
 * current rate and no history (cost-model docs, "One rate per resource, no history"),
 * so a rate change moves past totals, and the screen has to say so where the number is
 * read. Render it once per cost block, and only when that block shows a figure priced
 * at a rate: never beside a budget or expenses alone.
 */
export const CURRENT_RATES = 'Priced at current rates, including past hours.';
/** A simulated cost keeps the rates of its run until the next one (cost-model, "P50 and P80 cost"). */
export const FORECAST_RATES = 'Forecast cost uses the rates set when the forecast ran.';

export function RatesNote({
  text = CURRENT_RATES,
  className = 'text-xs text-p1-text-2',
}: {
  text?: string;
  className?: string;
}) {
  return (
    <p className={`m-0 ${className}`} data-testid="cost-rates-note">
      {text}
    </p>
  );
}
