import { DataTable, type DataTableColumn } from '@/components/page2/DataTable';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { SectionHeading } from '@/components/page2/PageTitle';
import { TYPE } from '@/components/page2/typeScale';
import { formatHours, formatMoney } from '@/lib/formatMoney';
import { RatesNote } from './RatesNote';
import type { CostByRole, ProjectCost } from './useProjectCost';

/**
 * Cost to date: labor by role, what expenses add, and how many logged hours have a rate.
 *
 * While anyone has no rate the amounts are left out, because a sum over part of the team
 * would read as the project's cost. The hours line stays: hours are not money, and it is
 * what says how much of the work is still unpriced.
 */
export function CostToDate({ cost }: { cost: ProjectCost }) {
  const { currency, definitions } = cost;
  const nothingLogged = Number(cost.logged_hours) === 0;
  const columns: DataTableColumn<CostByRole>[] = [
    { key: 'role', header: 'Role', cell: (r) => r.job_role || 'No role set' },
    { key: 'people', header: 'People', numeric: true, cell: (r) => String(r.people_count) },
    { key: 'hours', header: 'Hours', numeric: true, cell: (r) => formatHours(r.hours) },
    { key: 'amount', header: 'Amount', numeric: true, cell: (r) => formatMoney(r.cost, currency) },
  ];
  const totals = [
    { term: 'Labor', value: cost.actual, definition: definitions.actual },
    {
      term: 'Expenses to date',
      value: cost.expenses_to_date,
      definition: definitions.expenses_to_date,
    },
    { term: 'Actual cost', value: cost.actual_cost, definition: definitions.actual_cost },
  ];
  return (
    <section
      aria-labelledby="ov2-cost-h"
      className="flex flex-col gap-3"
      data-testid="overview2-cost-to-date"
    >
      <SectionHeading id="ov2-cost-h">Cost to date</SectionHeading>
      {cost.cost_computable && (
        <>
          {Number(cost.priced_hours) > 0 && <RatesNote />}
          {cost.by_role.length > 0 && (
            <DataTable
              caption="Labor cost to date by role"
              columns={columns}
              rows={cost.by_role}
              rowKey={(r) => r.job_role}
            />
          )}
          <dl className="m-0 flex flex-wrap gap-x-6 gap-y-2" data-testid="overview2-cost-totals">
            {totals.map((t) => (
              <div key={t.term}>
                <dt className="text-xs text-p1-text-2">
                  <DefinitionTip term={t.term} definition={t.definition} />
                </dt>
                <dd className={`m-0 ${TYPE.section} font-mono tabular-nums text-p1-text-1`}>
                  {formatMoney(t.value, currency)}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {nothingLogged ? (
        <p className="m-0 text-sm text-p1-text-2">No hours are logged on this project yet.</p>
      ) : (
        <div className="text-sm text-p1-text-2" data-testid="overview2-priced-hours">
          <span className="text-p1-text-1">
            {formatHours(cost.priced_hours)} of {formatHours(cost.logged_hours)} logged hours have a
            rate.
          </span>{' '}
          <DefinitionTip term="Rates" definition={definitions.cost_computable} asOf={cost.as_of} />
        </div>
      )}
    </section>
  );
}
