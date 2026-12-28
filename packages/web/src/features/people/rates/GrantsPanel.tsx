import { useState } from 'react';
import { Button } from '@/components/Button';
import { EntitySelectCombobox } from '@/components/EntitySelectCombobox';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { ModalDialog } from '@/components/page2/ModalDialog';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { useWorkspaceMembers } from '@/features/settings/hooks/useWorkspaceMembers';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { extractValidationMessage } from '@/lib/apiError';
import { isSameUser } from '@/lib/userId';
import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { GrantOnDesktopNote } from './GrantOnDesktopNote';
import {
  useGrantRateEditor,
  useRateEditorGrants,
  useRevokeRateEditor,
  type RateEditorGrantRow,
} from './useRates';

/** People › Grants (#4849): who may set rates without being a workspace admin. */
export function GrantsPanel() {
  const phone = useBreakpoint() === 'sm';
  return phone ? <GrantOnDesktopNote /> : <GrantTable />;
}

function GrantTable() {
  const grants = useRateEditorGrants(true);
  const members = useWorkspaceMembers();
  const give = useGrantRateEditor();
  const revoke = useRevokeRateEditor();
  const { formatInstantDate } = useUserDateFormat();
  const [picked, setPicked] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<RateEditorGrantRow | null>(null);

  if (grants.isLoading) return <LoadingSkeleton label="Loading grants…" variant="rows" rows={3} />;
  if (!grants.data) {
    return (
      <QueryErrorState
        variant="inline"
        message="Grants didn’t load."
        error={grants.error}
        onRetry={() => void grants.refetch()}
      />
    );
  }
  const held = grants.data;
  // The server refuses a guest or a deactivated member, and a workspace admin already
  // sets rates, so none of them is offered.
  const options = members.members
    .filter(
      (m) =>
        m.status === 'active' &&
        m.roleValue < WORKSPACE_ADMIN_ROLE &&
        !held.some((g) => isSameUser(g.user, m.id)),
    )
    .map((m) => ({ id: m.id, primaryText: m.name, secondaryText: m.email, initials: m.initials }));

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-prose text-sm text-p1-text-2">
        A Rate editor can see and set everyone’s hourly rate. They get no budgets, expenses or
        project cost. Each grant and each rate change is in the audit log.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <EntitySelectCombobox
          value={picked}
          options={options}
          onChange={(id) => {
            setPicked(id);
            give.reset();
          }}
          label="Rate editor"
          nullable={false}
          unassignLabel="No one chosen"
          isLoading={members.isLoading}
          triggerLabel={{ set: 'Change person', unset: 'Choose a person' }}
        />
        <Button
          size="lg"
          className={PAGE_BUTTON}
          disabled={picked === null || give.isPending}
          onClick={() => {
            if (picked !== null) give.mutate(Number(picked), { onSuccess: () => setPicked(null) });
          }}
        >
          {give.isPending ? 'Granting…' : 'Grant Rate editor'}
        </Button>
      </div>
      {members.isError && (
        <p role="alert" className="m-0 text-sm text-p1-critical">
          <span aria-hidden="true">✕ </span>Workspace members didn’t load, so there is nobody to
          choose. Reload to try again.
        </p>
      )}
      {give.isError && (
        <p role="alert" className="m-0 text-sm text-p1-critical">
          <span aria-hidden="true">✕ </span>
          Not granted. {extractValidationMessage(give.error, 'The server didn’t answer.')}
        </p>
      )}
      {held.length === 0 ? (
        <p className="m-0 text-sm text-p1-text-2">
          No Rate editors. Only workspace admins can set rates.
        </p>
      ) : (
        <table className="w-full border-collapse text-left text-sm">
          <caption className="sr-only">Rate editors</caption>
          <thead>
            <tr className="border-b border-p1-hairline text-xs text-p1-text-2">
              <th scope="col" className="py-2 pr-3 font-medium">
                Rate editor
              </th>
              <th scope="col" className="py-2 pr-3 font-medium">
                Covers
              </th>
              <th scope="col" className="py-2 pr-3 font-medium">
                Granted
              </th>
              <th scope="col" className="py-2 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {held.map((g) => (
              <tr key={g.id} className="border-b border-p1-hairline">
                <th scope="row" className="py-2 pr-3 font-normal text-p1-text-1">
                  {g.user_name}
                </th>
                <td className="py-2 pr-3 text-p1-text-2">Everyone in the Directory</td>
                <td className="py-2 pr-3 text-p1-text-2">
                  {formatInstantDate(g.granted_at, 'medium')}
                  {g.granted_by_name && ` by ${g.granted_by_name}`}
                </td>
                <td className="py-1 text-right">
                  <Button
                    variant="secondary"
                    size="lg"
                    className={PAGE_BUTTON}
                    aria-label={`Revoke Rate editor from ${g.user_name}`}
                    onClick={() => {
                      revoke.reset();
                      setRevoking(g);
                    }}
                  >
                    Revoke
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ModalDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        busy={revoke.isPending}
        title="Revoke Rate editor?"
        description={`${revoking?.user_name ?? ''} will no longer see or set rates. Rates they set stay as they are.`}
        footer={
          <>
            <Button
              variant="secondary"
              size="lg"
              className={PAGE_BUTTON}
              onClick={() => setRevoking(null)}
              disabled={revoke.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="lg"
              className={PAGE_BUTTON}
              disabled={revoke.isPending}
              onClick={() => {
                if (revoking) revoke.mutate(revoking.id, { onSuccess: () => setRevoking(null) });
              }}
            >
              {revoke.isPending ? 'Revoking…' : 'Revoke'}
            </Button>
          </>
        }
      >
        {revoke.isError && (
          <p role="alert" className="m-0 text-sm text-p1-critical">
            <span aria-hidden="true">✕ </span>
            Not revoked. {extractValidationMessage(revoke.error, 'The server didn’t answer.')}
          </p>
        )}
      </ModalDialog>
    </div>
  );
}
