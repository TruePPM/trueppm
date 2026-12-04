import { useEffect, useState } from 'react';
import { Navigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { Button } from '@/components/Button';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useWorkspaceSettings } from '@/features/settings/hooks/useWorkspaceSettings';
import { useUpdateWorkspaceSettings } from '@/features/settings/hooks/useUpdateWorkspaceSettings';
import type { OnboardingStage } from '@/api/types';
import { CompactProgress, SetupRail } from './SetupRail';
import { WorkspaceProfileStep, type WorkspaceProfileDraft } from './WorkspaceProfileStep';
import {
  InviteTeamStep,
  filledInviteRows,
  newInviteRow,
  type InviteRowDraft,
} from './InviteTeamStep';
import { useBulkInvite } from './useInviteTeam';
import { useUpdateOnboarding, useWorkspaceOnboarding } from './useWorkspaceOnboarding';
import { ONBOARDING_STAGES, nextStage, previousStage, stageIndex } from './onboardingStages';

/**
 * The ONE way out of this page: every exit, including the footer and header
 * buttons, only writes the new state and lets this render. A button that also
 * navigated would run after the `/auth/me/` refetch, land back on `/` after
 * `RootRedirect` had already moved on, and strand the admin there.
 *
 * Leave setup for `/` without a redirect loop. `/auth/me/` is cached for five
 * minutes, so when setup was finished or dismissed elsewhere (or the admin lost
 * the role) the cached `onboarding_required: true` would bounce `/` straight
 * back here. Clear the flag in the cache first, then navigate.
 */
function LeaveSetup() {
  const queryClient = useQueryClient();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    queryClient.setQueryData<Record<string, unknown> | undefined>(['current-user'], (old) =>
      old ? { ...old, onboarding_required: false } : old,
    );
    setReady(true);
  }, [queryClient]);
  return ready ? <Navigate to="/" replace /> : null;
}

const FOOTER_BUTTON = 'min-h-[44px] min-w-[44px] px-5 text-sm';

/**
 * First-run onboarding: a full-page route outside the app shell. The server holds
 * the stage, so this page renders whatever stage `GET /workspace/onboarding/`
 * reports and a reload resumes on the same stage.
 */
export function OnboardingPage() {
  const onboarding = useWorkspaceOnboarding();
  const settings = useWorkspaceSettings();
  const saveSettings = useUpdateWorkspaceSettings();
  const update = useUpdateOnboarding();
  const [draft, setDraft] = useState<WorkspaceProfileDraft | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [inviteRows, setInviteRows] = useState<InviteRowDraft[]>(() => [newInviteRow()]);
  const bulkInvite = useBulkInvite();

  // Seed the draft ONCE from the saved values; a refetch must not clobber typing.
  useEffect(() => {
    if (draft === null && settings.data) {
      setDraft({ name: settings.data.name, methodology: settings.data.methodology });
    }
  }, [draft, settings.data]);

  if (onboarding.isError) {
    // 403 = not a workspace admin; the page is not theirs, so send them home.
    if (isAxiosError(onboarding.error) && onboarding.error.response?.status === 403) {
      return <LeaveSetup />;
    }
    return (
      <QueryErrorState message="Couldn't load setup." onRetry={() => void onboarding.refetch()} />
    );
  }
  if (onboarding.isPending)
    return <LoadingSkeleton label="Loading setup…" variant="shell" rows={4} />;
  // Only a `pending` workspace is in setup; dismissed/completed go to the app.
  if (onboarding.data.state !== 'pending') return <LeaveSetup />;

  const stage = onboarding.data.stage;
  const index = stageIndex(stage);
  const meta = ONBOARDING_STAGES[index];
  const isLast = nextStage(stage) === null;
  const back = previousStage(stage);
  const busy = update.isPending || saveSettings.isPending || bulkInvite.isPending;

  const profileReady = stage !== 'workspace' || (draft !== null && draft.name.trim() !== '');

  async function moveTo(target: OnboardingStage) {
    await update.mutateAsync({ stage: target });
  }

  async function onContinue() {
    setFailed(null);
    if (stage === 'invite') {
      const rows = filledInviteRows(inviteRows);
      if (rows.length > 0) {
        try {
          // Idempotent per address, so a retry after a failed completion mails nobody twice.
          await bulkInvite.mutateAsync(rows);
        } catch (err: unknown) {
          setFailed(
            isAxiosError(err) && err.response?.status === 403
              ? 'You can only invite people to a role below your own. Change the role and try again.'
              : 'We couldn’t send those invites. Check the addresses and try again.',
          );
          return;
        }
      }
    }
    try {
      if (stage === 'workspace' && draft) {
        await saveSettings.mutateAsync({ name: draft.name.trim(), methodology: draft.methodology });
      }
      const next = nextStage(stage);
      if (next) {
        await moveTo(next);
      } else {
        await update.mutateAsync({ state: 'completed' });
      }
    } catch {
      setFailed('We couldn’t save that. Your answers are still here — try again.');
    }
  }

  /** "Skip for now": finish setup without sending anything typed into the rows. */
  async function onSkip() {
    setFailed(null);
    try {
      await update.mutateAsync({ state: 'completed' });
    } catch {
      setFailed('We couldn’t save that. Try again.');
    }
  }

  async function onBack() {
    if (!back) return;
    setFailed(null);
    try {
      await moveTo(back);
    } catch {
      setFailed('We couldn’t go back. Try again.');
    }
  }

  async function onSetUpLater() {
    setFailed(null);
    try {
      await update.mutateAsync({ state: 'dismissed' });
    } catch {
      setFailed('We couldn’t save that. Try again.');
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-neutral-surface lg:flex-row">
      <CompactProgress stage={stage} />
      <SetupRail stage={stage} />
      <main className="flex min-w-0 flex-1 flex-col px-6 py-8 lg:px-16">
        <div className="flex justify-end">
          <Button
            variant="ghost"
            className={FOOTER_BUTTON}
            onClick={() => void onSetUpLater()}
            disabled={busy}
          >
            Set up later
          </Button>
        </div>
        <div className="mx-auto w-full max-w-xl flex-1 pt-6">
          <h1 className="font-display text-2xl font-bold text-neutral-text-primary">
            {meta?.title}
          </h1>
          <p className="mt-1 text-sm text-neutral-text-secondary">{meta?.sub}</p>
          <div className="mt-8">
            {stage === 'workspace' &&
              (draft ? (
                <WorkspaceProfileStep draft={draft} onChange={setDraft} />
              ) : settings.isError ? (
                <QueryErrorState
                  variant="inline"
                  message="Couldn't load your workspace."
                  onRetry={() => void settings.refetch()}
                />
              ) : (
                <LoadingSkeleton label="Loading workspace…" variant="shell" rows={2} />
              ))}
            {stage === 'invite' && <InviteTeamStep rows={inviteRows} onChange={setInviteRows} />}
            {stage === 'first_project' && (
              <div
                data-testid="onboarding-stage-slot"
                className="rounded-md border border-dashed border-neutral-border p-6 text-sm text-neutral-text-secondary"
              >
                This step is coming soon. Continue to finish setup.
              </div>
            )}
          </div>
          {failed && (
            <p role="alert" className="mt-4 text-sm font-medium text-semantic-critical">
              {failed}
            </p>
          )}
        </div>
        <footer className="mx-auto mt-8 flex w-full max-w-xl items-center justify-between gap-3 border-t border-neutral-border pt-4">
          <Button
            variant="secondary"
            className={FOOTER_BUTTON}
            onClick={() => void onBack()}
            disabled={busy || back === null}
          >
            ← Back
          </Button>
          <span className="tppm-mono text-xs text-neutral-text-secondary">
            Step {index + 1} of {ONBOARDING_STAGES.length}
          </span>
          <div className="flex items-center gap-2">
            {stage === 'invite' && (
              <Button
                variant="ghost"
                className={FOOTER_BUTTON}
                onClick={() => void onSkip()}
                disabled={busy}
              >
                Skip for now
              </Button>
            )}
            <Button
              className={FOOTER_BUTTON}
              onClick={() => void onContinue()}
              disabled={busy || !profileReady}
            >
              {isLast ? 'Open my workspace' : 'Continue'}
            </Button>
          </div>
        </footer>
      </main>
    </div>
  );
}
