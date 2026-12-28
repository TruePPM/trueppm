import { useCallback, useState } from 'react';
import { FieldHelp } from '@/components/FieldHelp';
import { QueryErrorState } from '@/components/QueryErrorState';
import { CostGapLine } from '@/features/project/cost/CostGapLine';
import { RatesNote } from '@/features/project/cost/RatesNote';
import { useProjectCost } from '@/features/project/cost/useProjectCost';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useFeatureFlag } from '@/lib/featureFlags';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { useUpdateProject } from '@/hooks/useProjectMutations';
import { formatMoney } from '@/lib/formatMoney';
import { ROLE_ADMIN } from '@/lib/roles';
import { Toggle } from '../components/Toggle';
import { useDirtyForm } from '../hooks/useDirtyForm';
import { FieldRow, SettingsPageTitle } from '../SettingsShell';

/** Mirrors the server field: up to 14 whole digits and 2 decimals, never negative. */
const AMOUNT = /^\d{1,14}(\.\d{1,2})?$/;
const BAD_AMOUNT = 'Enter an amount without commas, such as 250000 or 250000.50.';

const READ_ONLY = 'text-[13px] text-neutral-text-primary';

/** The server's "250000.00" as a person would type it: "250000". */
function asTyped(amount: string | null): string {
  return amount === null ? '' : amount.replace(/\.0+$/, '');
}

/**
 * Project > Budget (ADR-1324): one number for the whole project, with no phasing.
 *
 * Everything here comes from the cost read, which answers project Admin and Owner only.
 * A workspace admin reaches this page without a role on the project, so the gate is the
 * project role and not the rail: they get the reason instead of a refused request.
 */
export function ProjectBudgetPage() {
  const projectId = useProjectId();
  const {
    role,
    isLoading: roleLoading,
    isError: roleError,
    refetch: retryRole,
  } = useCurrentUserRole(projectId);
  const canEdit = role !== null && role >= ROLE_ADMIN;
  const costQuery = useProjectCost(canEdit && projectId ? projectId : null);
  const cost = canEdit ? costQuery.data : undefined;
  const { mutateAsync } = useUpdateProject(projectId);
  const { refetch } = costQuery;
  // Only the shell v2 Overview shows these figures.
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);

  // null = untouched, so a budget someone else saves still shows up here.
  const [draft, setDraft] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  const saved = asTyped(cost?.budget ?? null);
  const text = draft ?? saved;
  const { data: project, refetch: refetchProject } = useProject(canEdit ? projectId : undefined);
  const savedShares = project?.show_cost_on_share_links === true;
  const [sharesDraft, setSharesDraft] = useState<boolean | null>(null);
  const shares = sharesDraft ?? savedShares;
  const invalid = text.trim() !== '' && !AMOUNT.test(text.trim());

  const handleSave = useCallback(async () => {
    const value = text.trim();
    if (value !== '' && !AMOUNT.test(value)) {
      setRejected(true);
      throw new Error(BAD_AMOUNT);
    }
    // Only what changed: a budget edit must never restate a setting that publishes cost.
    await mutateAsync({
      ...(value !== saved ? { budget: value === '' ? null : value } : {}),
      ...(shares !== savedShares ? { show_cost_on_share_links: shares } : {}),
    });
    // Wait for the server's own answers, so the old values never flash back.
    await Promise.all([refetch(), refetchProject()]);
    setDraft(null);
    setSharesDraft(null);
  }, [text, saved, shares, savedShares, mutateAsync, refetch, refetchProject]);

  const handleReset = useCallback(() => {
    setDraft(null);
    setSharesDraft(null);
    setRejected(false);
  }, []);

  useDirtyForm({
    values: { budget: text, shares },
    initialValues: { budget: saved, shares: savedShares },
    onSave: handleSave,
    onReset: handleReset,
    apiReady: cost !== undefined,
  });

  return (
    <div>
      <SettingsPageTitle
        title="Budget"
        subtitle={
          shellV2
            ? 'One number for the whole project. The Overview compares it with actual cost and the P80 cost.'
            : 'One number for the whole project. With the shell v2 preview on, the Overview compares it with actual cost and the P80 cost.'
        }
      />
      <div className="px-6 pb-8 max-w-[720px]">
        {/* A failed role read is unknown, not a refusal: offer a retry instead. */}
        {roleError && role === null && (
          <QueryErrorState variant="inline" message="Budget didn’t load" onRetry={retryRole} />
        )}
        {!canEdit && !roleLoading && !roleError && (
          <p className={READ_ONLY}>
            Only this project’s Project Managers and Project Admins can see or set its budget. Ask
            one of them to add you as a Project Manager.
          </p>
        )}
        {canEdit && costQuery.isError && (
          <QueryErrorState
            variant="inline"
            message="Budget didn’t load"
            onRetry={() => void costQuery.refetch()}
          />
        )}
        {canEdit && costQuery.isLoading && (
          <p role="status" className="text-[13px] text-neutral-text-secondary">
            Loading budget…
          </p>
        )}
        {cost && projectId && (
          <>
            <FieldRow
              label="Budget"
              hint={`The total planned cost, in ${cost.currency}. Leave it empty for no budget.`}
              help={
                <FieldHelp
                  label="Budget"
                  body="The total planned cost of the project (budget at completion), not the money left. It is one number: it is not split by month or by task."
                  docHref="features/cost-model/#set-a-budget"
                />
              }
              error={rejected && invalid ? BAD_AMOUNT : undefined}
            >
              {(ids) => (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    aria-label={`Budget in ${cost.currency}`}
                    aria-describedby={ids.describedBy}
                    aria-invalid={(rejected && invalid) || undefined}
                    value={text}
                    onChange={(e) => setDraft(e.target.value)}
                    className="h-8 w-[180px] px-2.5 rounded-control border border-input-border bg-neutral-surface-raised text-right font-mono text-[13px] tabular-nums text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary aria-invalid:border-semantic-critical"
                  />
                  <span aria-hidden="true" className="text-[13px] text-neutral-text-secondary">
                    {cost.currency}
                  </span>
                </div>
              )}
            </FieldRow>
            <FieldRow
              label="Actual cost"
              hint="Labor plus expenses to date. Computed, not entered."
            >
              {cost.cost_computable ? (
                <>
                  <p
                    className="font-mono text-[13px] tabular-nums text-neutral-text-primary"
                    data-testid="budget-actual"
                  >
                    {formatMoney(cost.actual_cost, cost.currency)}
                  </p>
                  {Number(cost.priced_hours) > 0 && (
                    <RatesNote className="text-xs text-neutral-text-secondary" />
                  )}
                </>
              ) : (
                <CostGapLine
                  projectId={projectId}
                  label="Actual cost"
                  reason="missing_rates"
                  cost={cost}
                />
              )}
            </FieldRow>
            <FieldRow
              label="Currency"
              hint="Set once for the whole workspace. Amounts are not converted."
            >
              <p className={READ_ONLY} data-testid="budget-currency">
                {cost.currency}
              </p>
            </FieldRow>
            <FieldRow label="Who sees cost">
              <p className={READ_ONLY}>
                {savedShares
                  ? 'This project’s Project Managers and Project Admins, and anyone holding a status-update link that shows cost.'
                  : 'This project’s Project Managers and Project Admins. Nobody else sees its budget or its cost.'}
              </p>
            </FieldRow>
            <FieldRow
              label="Show cost on share links"
              hint="New status-update links show the budget and rounded cost totals to anyone who has the link. Links you already made don’t change. Turning this off removes cost from every link at once."
              help={
                <FieldHelp
                  label="Show cost on share links"
                  body="The page shows the budget, the actual cost and the P80 cost, taken when you make the link. It never shows a person or a rate. Cost is left out when it can’t be computed, when fewer than three people have priced time, or when one or two people account for most of it. P80 cost can be left out on its own, for the same reasons in the work still to do. These limits make a person’s rate hard to work out, not impossible. Board and schedule links never show cost."
                  docHref="features/cost-model/#show-cost-on-share-links"
                />
              }
            >
              {(ids) => (
                <Toggle
                  on={shares}
                  onChange={setSharesDraft}
                  onLabel="On"
                  offLabel="Off"
                  ariaLabel="Show cost on share links"
                  describedBy={ids.describedBy}
                  disabled={project === undefined}
                />
              )}
            </FieldRow>
          </>
        )}
      </div>
    </div>
  );
}
