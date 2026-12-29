import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { StatusChip, type StatusTone } from '@/components/page2/StatusChip';
import { TYPE } from '@/components/page2/typeScale';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { formatMoneyWhole } from '@/lib/formatMoney';
import { CURRENT_RATES, FORECAST_RATES, RatesNote } from './RatesNote';
import type { ProjectCost } from './useProjectCost';

/** The chip beside the P80 cost: the server's signed distance from the budget, in words. */
export function budgetChip(cost: ProjectCost): { tone: StatusTone; label: string } | null {
  const gap = cost.p80_cost_vs_budget;
  if (!gap.available || gap.value == null) return null;
  const amount = formatMoneyWhole(gap.value.replace('-', ''), cost.currency);
  if (Number(gap.value) > 0) return { tone: 'risk', label: `+${amount} past budget` };
  if (Number(gap.value) < 0) return { tone: 'ok', label: `${amount} under budget` };
  return { tone: 'ok', label: 'on budget' };
}

const STALE_COST = 'Out of date. Rerun the forecast to update this cost';

function CostPeer({
  label,
  value,
  definition,
  phone,
}: {
  label: string;
  value: string;
  definition?: string;
  phone: boolean;
}) {
  const sizeClass = phone ? `${TYPE.mono} font-semibold` : `${TYPE.section} font-mono tabular-nums`;
  return (
    <div className="min-w-0 sm:min-w-[88px]" data-testid="overview2-cost-peer">
      <div className="text-xs text-p1-text-2">
        <DefinitionTip term={label} definition={definition} />
      </div>
      <div className={`${sizeClass} text-p1-text-1`}>{value}</div>
    </div>
  );
}

/**
 * The cost half of the lead pair: P80 cost at the weight of the P80 date, how far it is
 * from the budget, and three peers. Render it only when `leadCostGap` is null; a cost
 * that can't be computed is one line, never this block with a dash in it.
 */
export function CostLead({ cost, phone }: { cost: ProjectCost; phone: boolean }) {
  const { formatInstantTime: clock } = useUserDateFormat();
  const { p80_cost: p80, p50_cost: p50, currency, definitions } = cost;
  if (p80.value == null) return null;
  const chip = budgetChip(cost);
  const figure = formatMoneyWhole(p80.value, currency);
  const asOfSuffix = p80.as_of ? `, as of ${clock(p80.as_of)}` : '';
  const spoken = [`P80 cost, ${figure}${asOfSuffix}`, ...(p80.stale ? [STALE_COST] : [])].join(
    '. ',
  );
  return (
    <div
      data-testid="overview2-cost-lead"
      className={
        phone ? 'mt-4 border-t border-p1-hairline pt-3' : 'min-w-0 border-l border-p1-hairline pl-6'
      }
    >
      <h2 className="text-xs text-p1-text-2">
        <DefinitionTip
          term="P80 cost"
          definition={definitions.p80_cost}
          asOf={p80.as_of ?? undefined}
        />
      </h2>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-2">
        <p className={`${TYPE.lead} text-p1-text-1`} data-testid="overview2-cost-figure">
          <span className="sr-only">{spoken}</span>
          <span aria-hidden="true">{figure}</span>
        </p>
        {chip && (
          <StatusChip tone={chip.tone} label={chip.label} data-testid="overview2-budget-chip" />
        )}
      </div>
      {p80.stale && (
        <p
          aria-hidden="true"
          className="mt-2 text-xs text-p1-risk-text"
          data-testid="overview2-cost-stale"
        >
          ◆ {STALE_COST}
        </p>
      )}
      <div
        className={phone ? 'mt-3 grid grid-cols-3 gap-x-2' : 'mt-3 flex flex-wrap gap-x-6 gap-y-2'}
      >
        {p50.available && p50.value != null && (
          <CostPeer
            label="P50 cost"
            value={formatMoneyWhole(p50.value, currency)}
            definition={definitions.p50_cost}
            phone={phone}
          />
        )}
        <CostPeer
          label="Budget"
          value={cost.budget === null ? 'Not set' : formatMoneyWhole(cost.budget, currency)}
          definition={definitions.budget}
          phone={phone}
        />
        <CostPeer
          label="Actual"
          value={formatMoneyWhole(cost.actual_cost, currency)}
          definition={definitions.actual_cost}
          phone={phone}
        />
      </div>
      {/* Actual is labor at today's rates; P80 and P50 keep their run's rates. */}
      <RatesNote
        text={Number(cost.priced_hours) > 0 ? `${CURRENT_RATES} ${FORECAST_RATES}` : FORECAST_RATES}
        className="mt-2 max-w-prose text-xs text-p1-text-2"
      />
    </div>
  );
}
