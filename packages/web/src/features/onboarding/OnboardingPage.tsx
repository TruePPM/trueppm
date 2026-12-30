import { useCallback, useEffect, useRef, useState } from 'react';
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
import { DisplayFormatSync } from '@/features/shell/DisplayFormatSync';
import { useBulkInvite } from './useInviteTeam';
import { useUpdateOnboarding, useWorkspaceOnboarding } from './useWorkspaceOnboarding';
import { FirstProjectStage } from './FirstProjectStage';
import { LivePreviewPane } from './LivePreviewPane';
import { STAGE_BUTTON, STAGE_PRIMARY, StageFrame } from './StageFrame';
import { newFirstProjectDraft, type CreatedStart, type FirstProjectDraft } from './firstProject';
import { ONBOARDING_STAGES, nextStage, previousStage, stageIndex } from './onboardingStages';

/**
 * The ONE way out of this page: every exit, including the footer and header
 * buttons, only writes the new state and lets this render. A button that also
 * navigated would run after the `/auth/me/` refetch, land back on `/` after
 * `RootRedirect` had already moved on, and strand the admin there.
 *
 * Leave setup for `/`, or for the project it just made, without a redirect loop. `/auth/me/` is cached for five
 * minutes, so when setup was finished or dismissed elsewhere (or the admin lost
 * the role) the cached `onboarding_required: true` would bounce `/` straight
 * back here. Clear the flag in the cache first, then navigate.
 */
function LeaveSetup({ to = '/' }: { to?: string }) {
  const queryClient = useQueryClient();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    queryClient.setQueryData<Record<string, unknown> | undefined>(['current-user'], (old) =>
      old ? { ...old, onboarding_required: false } : old,
    );
    setReady(true);
  }, [queryClient]);
  return ready ? <Navigate to={to} replace /> : null;
}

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
  // Held here, not in the stage, so going Back or a failed create keeps what was typed.
  const [firstProject, setFirstProject] = useState<FirstProjectDraft>(newFirstProjectDraft);
  const patchFirstProject = useCallback(
    (patch: Partial<FirstProjectDraft>) => setFirstProject((d) => ({ ...d, ...patch })),
    [],
  );
  const [created, setCreated] = useState<CreatedStart | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownStage = onboarding.data?.stage;

  // Seed the draft ONCE from the saved values; a refetch must not clobber typing.
  useEffect(() => {
    if (draft === null && settings.data) {
      setDraft({ name: settings.data.name, methodology: settings.data.methodology });
    }
  }, [draft, settings.data]);

  // The button that led here is gone, so focus would fall to the page. The other two stages
  // place it themselves: the name field, and the first-project heading.
  useEffect(() => {
    if (shownStage === 'invite') headingRef.current?.focus();
  }, [shownStage]);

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
  // Finishing hands over to the project this session made; dismissing does not.
  if (onboarding.data.state !== 'pending') {
    return <LeaveSetup to={onboarding.data.state === 'completed' ? created?.path : undefined} />;
  }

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
        await saveSettings.mutateAsync({
          name: draft.name.trim(),
          // Only when picked: the preselected value is not a choice (ADR-1721).
          ...(draft.methodology !== settings.data?.methodology
            ? { methodology: draft.methodology }
            : {}),
        });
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

  async function onFirstProjectDone() {
    setFailed(null);
    try {
      await moveTo('invite');
    } catch {
      setFailed('We couldn’t save that. Try again.');
    }
  }

  const workspaceName = draft?.name ?? settings.data?.name ?? '';
  const nearCriticalDays = settings.data?.nearCriticalThresholdDays ?? null;

  return (
    // Below `lg` the page is one screen tall and its content scrolls between the progress strip
    // and the footer. On a very short screen (landscape, high zoom) those two would leave no
    // room to read, so there the whole page scrolls instead.
    <div className="flex min-h-dvh flex-col bg-neutral-surface max-lg:[@media(min-height:30rem)]:h-dvh lg:flex-row">
      {/* AppShell mounts this for every other route; this page is outside it. */}
      <DisplayFormatSync />
      <CompactProgress stage={stage} />
      <SetupRail stage={stage} />
      {stage === 'first_project' ? (
        <FirstProjectStage
          index={index}
          draft={firstProject}
          onDraft={patchFirstProject}
          created={created}
          onCreated={setCreated}
          workspaceName={workspaceName}
          methodology={settings.data?.methodology}
          nearCriticalDays={nearCriticalDays}
          saving={busy}
          pageError={failed}
          onBack={() => void onBack()}
          onNext={() => void onFirstProjectDone()}
          onSetUpLater={() => void onSetUpLater()}
        />
      ) : (
        <StageFrame
          title={meta?.title ?? ''}
          sub={meta?.sub ?? ''}
          headingRef={headingRef}
          index={index}
          busy={busy}
          error={failed}
          onSetUpLater={() => void onSetUpLater()}
          onBack={back === null ? null : () => void onBack()}
          aside={
            <LivePreviewPane
              workspaceName={workspaceName}
              projectName={created ? (created.name ?? 'Imported project') : firstProject.name}
              projectId={created?.projectId}
              nearCriticalDays={nearCriticalDays}
              live={created !== null}
            />
          }
          actions={
            <>
              {stage === 'invite' && (
                <Button
                  variant="ghost"
                  className={STAGE_BUTTON}
                  onClick={() => void onSkip()}
                  disabled={busy}
                >
                  Skip for now
                </Button>
              )}
              <Button
                className={STAGE_PRIMARY}
                onClick={() => void onContinue()}
                disabled={busy || !profileReady}
              >
                {isLast ? 'Open my workspace' : 'Continue'}
              </Button>
            </>
          }
        >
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
          {stage === 'invite' && (
            <>
              {created && !created.settled && (
                <p
                  role="status"
                  className="mb-6 rounded-card border border-neutral-border bg-neutral-surface-raised p-4 text-sm text-neutral-text-primary"
                >
                  {created.name} is created, and its tasks are still being added. You can carry on;
                  the project shows how it went when you open it.
                </p>
              )}
              <InviteTeamStep rows={inviteRows} onChange={setInviteRows} />
            </>
          )}
        </StageFrame>
      )}
    </div>
  );
}
