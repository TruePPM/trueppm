/**
 * Workspace → Areas (ADR-1460, #4888): one switch per area.
 *
 * Each switch saves on its own, because turning Agile off can be refused until
 * the admin types the workspace name. A switch hides an area; it never changes a
 * permission, and the page says so where the decision is made.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { AxiosError } from 'axios';
import type { WorkspaceCapabilityKey } from '@/api/types';
import { QueryErrorState } from '@/components/QueryErrorState';
import { AREA_KEYS, AREA_LABEL } from '@/lib/capabilities';
import { SettingsPageTitle, FieldRow } from '../SettingsShell';
import { Toggle } from '../components/Toggle';
import { useWorkspaceSettings } from '../hooks/useWorkspaceSettings';
import {
  useUpdateWorkspaceSettings,
  type WorkspaceSettingsPatch,
} from '../hooks/useUpdateWorkspaceSettings';

const HINT: Record<WorkspaceCapabilityKey, string> = {
  agile: 'Product backlog, Sprints and Board.',
  resources: 'Team, People and resource views.',
  time_cost: 'Timesheet and time logging.',
  agents:
    'The Agents area. Turning it off also makes the server refuse every MCP token, including personal read tokens.',
};

const PATCH_FIELD = {
  agile: 'agileEnabled',
  resources: 'resourcesEnabled',
  time_cost: 'timeCostEnabled',
  agents: 'mcpEnabled',
} as const;

// not a placeholder (rule 122 scope): disabled until the workspace name is typed, or while the
// request is pending
const BTN =
  'inline-flex h-9 items-center justify-center rounded-control border border-neutral-border px-3 text-sm font-medium text-neutral-text-primary hover:bg-neutral-surface-raised focus:outline-none focus:ring-2 focus:ring-brand-primary disabled:opacity-50';

/** A switch-off the server will not apply until it is confirmed. */
interface Pending {
  patch: WorkspaceSettingsPatch;
  area: WorkspaceCapabilityKey;
  /** Active sprint count when the workspace name must be typed, else null. */
  sprints: number | null;
  countsAsOf?: string;
  counts: string;
}

const COUNT_LABEL: Record<string, string> = {
  sprints: 'sprints',
  backlog_items: 'backlog items',
  resources: 'resources',
  assignments: 'assignments',
  time_entries: 'time entries',
};

/** The server's confirm-first refusal, or null for any other error. */
function refusalOf(error: unknown, patch: WorkspaceSettingsPatch): Pending | null {
  if (!(error instanceof AxiosError)) return null;
  const body = error.response?.data as
    | {
        code?: string;
        active_sprint_count?: number;
        counts_as_of?: string;
        counts?: Record<string, Record<string, number>>;
      }
    | undefined;
  if (body?.code !== 'confirm_required' && body?.code !== 'counts_required') return null;
  const area = AREA_KEYS.find((key) => patch[PATCH_FIELD[key]] === false) ?? 'agile';
  return {
    patch,
    area,
    sprints: body.code === 'confirm_required' ? (body.active_sprint_count ?? 0) : null,
    countsAsOf: body.counts_as_of,
    counts: Object.values(body.counts ?? {})
      .flatMap((group) => Object.entries(group))
      .filter(([, n]) => n > 0)
      .map(([name, n]) => `${COUNT_LABEL[name] ?? name}: ${n}`)
      .join(', '),
  };
}

interface NotifiedPerson {
  name: string;
  roles: ('product_owner' | 'scrum_master')[];
}

const ROLE_LABEL = { product_owner: 'Product Owner', scrum_master: 'Scrum Master' };

export function WorkspaceAreasPage() {
  const { data: ws, isLoading, isError, error, refetch } = useWorkspaceSettings();
  const update = useUpdateWorkspaceSettings();
  const [pending, setPending] = useState<Pending | null>(null);
  const [notified, setNotified] = useState<NotifiedPerson[]>([]);
  const [typed, setTyped] = useState('');
  const [failed, setFailed] = useState(false);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The confirm form unmounts with focus inside it; send focus back to the switch
  // that opened it rather than letting it fall to <body>.
  const focusSwitch = (area: WorkspaceCapabilityKey) =>
    listRef.current?.querySelector<HTMLElement>(`[aria-label="${AREA_LABEL[area]} area"]`)?.focus();
  const submitRef = useRef<HTMLButtonElement>(null);
  // The admin just asked for this; seat them on the one thing left to do.
  useEffect(() => {
    if (pending === null) return;
    if (pending.sprints !== null) inputRef.current?.focus();
    else submitRef.current?.focus();
  }, [pending]);

  if (isError) {
    return (
      <div>
        <SettingsPageTitle title="Areas" />
        <div className="px-6 py-8">
          <QueryErrorState
            variant="inline"
            message="Couldn't load workspace areas."
            error={error}
            onRetry={() => void refetch()}
          />
        </div>
      </div>
    );
  }
  if (isLoading || !ws) {
    return (
      <div className="px-6 py-8">
        <div className="h-16 rounded-card bg-neutral-surface-raised motion-safe:animate-pulse" />
      </div>
    );
  }

  const save = async (patch: WorkspaceSettingsPatch) => {
    setFailed(false);
    setNotified([]);
    try {
      const result = (await update.mutateAsync(patch)) as { notified?: NotifiedPerson[] };
      if (pending !== null) focusSwitch(pending.area);
      setPending(null);
      setTyped('');
      setNotified(result?.notified ?? []);
    } catch (err) {
      const refused = refusalOf(err, patch);
      if (refused === null) {
        setFailed(true);
        // The submit button was disabled while saving, which drops its focus.
        inputRef.current?.focus();
      } else setPending(refused);
    }
  };
  const nameMissing = pending !== null && pending.sprints !== null && typed !== ws.name;

  return (
    <div>
      <SettingsPageTitle
        title="Areas"
        subtitle="Turn whole areas off for everyone. Data is kept. Hiding an area does not change what anyone is allowed to do."
      />
      <div ref={listRef} className="px-6 pb-8 max-w-[720px]">
        {AREA_KEYS.map((key) => {
          const on = ws.capabilities.find((c) => c.key === key)?.enabled ?? true;
          return (
            <FieldRow key={key} label={AREA_LABEL[key]} hint={HINT[key]}>
              <Toggle
                on={on}
                onChange={(next) => void save({ [PATCH_FIELD[key]]: next })}
                onLabel="On"
                offLabel="Off"
                ariaLabel={`${AREA_LABEL[key]} area`}
                busy={update.isPending}
              />
            </FieldRow>
          );
        })}

        {pending !== null && (
          <form
            className="mt-4 rounded-card border border-neutral-border p-4"
            aria-label={`Confirm turning ${AREA_LABEL[pending.area]} off`}
            onSubmit={(e) => {
              e.preventDefault();
              if (nameMissing) return;
              void save({
                ...pending.patch,
                ...(pending.sprints !== null && { confirmText: typed }),
                ...(pending.countsAsOf && { countsAsOf: pending.countsAsOf }),
              });
            }}
          >
            {pending.counts && (
              <p className="mb-2 text-sm text-neutral-text-primary">
                This hides data, and keeps it. {pending.counts}.
              </p>
            )}
            {pending.sprints !== null && (
              <>
                <label htmlFor={inputId} className="block text-sm text-neutral-text-primary">
                  {pending.sprints === 1 ? '1 sprint is' : `${pending.sprints} sprints are`} active.
                  Type <strong>{ws.name}</strong> to turn Agile off.
                </label>
                <input
                  id={inputId}
                  ref={inputRef}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  autoComplete="off"
                  className="mt-2 h-9 w-full rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </>
            )}
            <div className="mt-3 flex gap-2">
              {/* boundary + pending, not a placeholder (rule 122): off until the name matches */}
              <button
                ref={submitRef}
                type="submit"
                className={BTN}
                disabled={nameMissing || update.isPending}
              >
                Turn {AREA_LABEL[pending.area]} off
              </button>
              <button
                type="button"
                className={BTN}
                onClick={() => {
                  focusSwitch(pending.area);
                  setPending(null);
                  setTyped('');
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
        {notified.length > 0 && (
          <p role="status" className="mt-3 text-sm text-neutral-text-secondary">
            Notified:{' '}
            {notified
              .map((p) => `${p.name} (${p.roles.map((r) => ROLE_LABEL[r]).join(', ')})`)
              .join('; ')}
            .
          </p>
        )}
        {failed && (
          <p role="alert" className="mt-3 text-sm text-semantic-critical">
            The change couldn&apos;t be saved. Try again.
          </p>
        )}
      </div>
    </div>
  );
}
