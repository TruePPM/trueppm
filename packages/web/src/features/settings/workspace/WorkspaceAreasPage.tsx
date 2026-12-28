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

/** The server's "type the workspace name" refusal, or null for any other error. */
function activeSprintCount(error: unknown): number | null {
  if (!(error instanceof AxiosError)) return null;
  const body = error.response?.data as { code?: string; active_sprint_count?: number } | undefined;
  return body?.code === 'confirm_required' ? (body.active_sprint_count ?? 0) : null;
}

export function WorkspaceAreasPage() {
  const { data: ws, isLoading, isError, error, refetch } = useWorkspaceSettings();
  const update = useUpdateWorkspaceSettings();
  const [sprints, setSprints] = useState<number | null>(null);
  const [typed, setTyped] = useState('');
  const [failed, setFailed] = useState(false);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The confirm form unmounts with focus inside it; send focus back to the switch
  // that opened it rather than letting it fall to <body>.
  const focusAgileSwitch = () =>
    listRef.current
      ?.querySelector<HTMLElement>(`[aria-label="${AREA_LABEL.agile} area"]`)
      ?.focus();
  // The admin just asked for this; seat them on the one thing left to do.
  useEffect(() => {
    if (sprints !== null) inputRef.current?.focus();
  }, [sprints]);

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
    try {
      await update.mutateAsync(patch);
      if (sprints !== null) focusAgileSwitch();
      setSprints(null);
      setTyped('');
    } catch (err) {
      const active = activeSprintCount(err);
      if (active === null) {
        setFailed(true);
        // The submit button was disabled while saving, which drops its focus.
        inputRef.current?.focus();
      } else setSprints(active);
    }
  };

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

        {sprints !== null && (
          <form
            className="mt-4 rounded-card border border-neutral-border p-4"
            aria-label="Confirm turning Agile off"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed === ws.name) void save({ agileEnabled: false, confirmText: typed });
            }}
          >
            <label htmlFor={inputId} className="block text-sm text-neutral-text-primary">
              {sprints === 1 ? '1 sprint is' : `${sprints} sprints are`} active. Type{' '}
              <strong>{ws.name}</strong> to turn Agile off.
            </label>
            <input
              id={inputId}
              ref={inputRef}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              className="mt-2 h-9 w-full rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
            />
            <div className="mt-3 flex gap-2">
              {/* boundary + pending, not a placeholder (rule 122): off until the name matches */}
              <button
                type="submit"
                className={BTN}
                disabled={typed !== ws.name || update.isPending}
              >
                Turn Agile off
              </button>
              <button
                type="button"
                className={BTN}
                onClick={() => {
                  focusAgileSwitch();
                  setSprints(null);
                  setTyped('');
                }}
              >
                Cancel
              </button>
            </div>
          </form>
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
