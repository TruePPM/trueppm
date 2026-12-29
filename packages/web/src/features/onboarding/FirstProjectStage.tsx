import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { reachablePath } from '@/lib/capabilities';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isAxiosError } from 'axios';
import { Button } from '@/components/Button';
import { ImportProjectModal } from '@/components/import/ImportProjectModal';
import { createdProjectDestination } from '@/features/shell/createdProjectDestination';
import { useCreateProject } from '@/hooks/useProjectMutations';
import { useLoadSampleProgram, useSamples } from '@/hooks/useProgramSeedIo';
import { useTemplatePreview } from '@/hooks/useProjectTemplates';
import type { ProgramMethodology } from '@/api/types';
import { extractValidationMessage } from '@/lib/apiError';
import { isDemoReadOnlyRefusal } from '@/lib/demoReadOnly';
import { isRateLimited, retryAfterSeconds, waitPhrase } from '@/lib/rateLimit';
import {
  STEP_COPY,
  basicsReady,
  isUsableStart,
  stepBefore,
  stepForWay,
  type CreatedStart,
  type FirstProjectDraft,
} from './firstProject';
import { LivePreviewPane } from './LivePreviewPane';
import { ProjectBasicsForm } from './ProjectBasicsForm';
import { SamplePicker, sampleScale } from './SamplePicker';
import { SchedulePreview, finishLine } from './SchedulePreview';
import { STAGE_BUTTON, STAGE_PRIMARY, StageFrame } from './StageFrame';
import { StartChooser } from './StartChooser';
import { TemplatePicker } from './TemplatePicker';
import { useCreateFromTemplate } from './useCreateFromTemplate';

/** Long enough that typing a date or stepping through it costs one throttled preview, not one per key. */
export const PREVIEW_DEBOUNCE_MS = 500;

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

interface Props {
  index: number;
  draft: FirstProjectDraft;
  onDraft: (patch: Partial<FirstProjectDraft>) => void;
  created: CreatedStart | null;
  onCreated: (created: CreatedStart) => void;
  workspaceName: string;
  methodology: ProgramMethodology | undefined;
  nearCriticalDays: number | null;
  /** A stage move or dismissal is being saved. */
  saving: boolean;
  /** The page's own failure, shown when this stage has none. */
  pageError: string | null;
  onBack: () => void;
  /** Move on to invites. */
  onNext: () => void;
  onSetUpLater: () => void;
}

/**
 * Stage 2. Four ways to begin, each ending in something that exists on the server before
 * setup moves on. Sub-steps are client state; the draft lives in the page.
 */
export function FirstProjectStage({
  index,
  draft,
  onDraft,
  created,
  onCreated,
  workspaceName,
  methodology,
  nearCriticalDays,
  saving,
  pageError,
  onBack,
  onNext,
  onSetUpLater,
}: Props) {
  const { isPathOff } = useCapabilities();
  const { step, way, template, sampleKey, name, start, calendar } = draft;
  const [failed, setFailed] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [calendarLocked, setCalendarLocked] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const createFromTemplate = useCreateFromTemplate();
  const createProject = useCreateProject();
  const loadSample = useLoadSampleProgram();
  const samples = useSamples({ enabled: step === 'sample' });

  // Debounced as one value: two timers would send a request for the half-changed pair.
  const asked = useMemo(() => ({ start, calendar }), [start, calendar]);
  const settled = useDebounced(asked, PREVIEW_DEBOUNCE_MS);
  const previewing = step === 'preview' && created === null;
  const preview = useTemplatePreview(
    previewing ? (template?.id ?? null) : null,
    isUsableStart(settled.start) ? settled : null,
  );

  const creating =
    createFromTemplate.phase !== 'idle' || createProject.isPending || loadSample.isPending;
  const busy = saving || creating;

  // Each sub-step replaces the page body, so hand focus to the new heading.
  useEffect(() => {
    headingRef.current?.focus();
  }, [step, created]);

  // A workspace that locks calendars refuses any request naming one, and creating the
  // project would be refused too. Drop the choice and preview the calendar it will get.
  const previewError: unknown = preview.error;
  useEffect(() => {
    if (
      calendar !== null &&
      isAxiosError(previewError) &&
      previewError.response?.status === 403 &&
      !isDemoReadOnlyRefusal(previewError)
    ) {
      setCalendarLocked(true);
      onDraft({ calendar: null });
    }
  }, [calendar, onDraft, previewError]);

  function go(next: FirstProjectDraft['step']) {
    setFailed(null);
    onDraft({ step: next });
  }

  function finish(result: CreatedStart) {
    onCreated(result);
    onNext();
  }

  const payload = () => ({
    name: name.trim(),
    start_date: start,
    ...(calendar ? { calendar } : {}),
  });

  async function onCreateFromTemplate() {
    if (!template) return;
    setFailed(null);
    const result = await createFromTemplate.run(template.id, {
      ...payload(),
      methodology: template.methodology,
      methodology_is_default: true,
    });
    if (!result.ok) {
      setFailed(result.message);
      return;
    }
    finish({
      name: name.trim(),
      projectId: result.projectId,
      settled: result.settled,
      path: reachablePath(
        createdProjectDestination(result.projectId, {
          methodology: template.methodology,
          templateApplied: true,
          templateApplicationId: result.applicationId,
        }),
        isPathOff,
      ),
    });
  }

  async function onCreateBlank() {
    setFailed(null);
    try {
      // No methodology: the server fills the workspace default, and nobody here chose it.
      const project = await createProject.mutateAsync(payload());
      finish({
        name: name.trim(),
        projectId: project.id,
        settled: true,
        path: reachablePath(
          createdProjectDestination(project.id, { methodology, blank: true }),
          isPathOff,
        ),
      });
    } catch (err: unknown) {
      setFailed(
        extractValidationMessage(
          err,
          'We couldn’t create the project. Your answers are still here, so you can try again.',
        ),
      );
    }
  }

  async function onLoadSample() {
    if (sampleKey === null) return;
    setFailed(null);
    try {
      const result = await loadSample.mutateAsync(sampleKey);
      finish({
        name: result.program.name,
        projectId: result.landing_project_id,
        settled: true,
        path: result.landing_project_id
          ? reachablePath(`/projects/${result.landing_project_id}/board`, isPathOff)
          : `/programs/${result.program.id}/overview`,
      });
    } catch (err: unknown) {
      setFailed(
        isRateLimited(err)
          ? `That was a lot of samples in a row. Try again ${waitPhrase(retryAfterSeconds(err))}.`
          : extractValidationMessage(err, 'We couldn’t load that sample. Try again.'),
      );
    }
  }

  const frame = {
    index,
    busy,
    error: failed ?? pageError,
    onSetUpLater,
    headingRef,
  };

  if (created) {
    const label = created.name ?? 'Your import';
    return (
      <StageFrame
        {...frame}
        title={`${label} is ready`}
        sub="Next, bring your team in."
        onBack={onBack}
        aside={
          <LivePreviewPane
            workspaceName={workspaceName}
            projectName={created.name ?? 'Imported project'}
            projectId={created.projectId}
            nearCriticalDays={nearCriticalDays}
            live
          />
        }
        actions={
          <Button className={STAGE_PRIMARY} onClick={onNext} disabled={busy}>
            Continue
          </Button>
        }
      >
        <p className="text-sm text-neutral-text-primary">
          You already have a first project. You can start more from inside TruePPM.
        </p>
      </StageFrame>
    );
  }

  const back = stepBefore(step);
  const onStepBack = back === null ? onBack : () => go(back);
  const copy = STEP_COPY[step];
  const pane = (children?: ReactNode) => (
    <LivePreviewPane workspaceName={workspaceName} projectName={name}>
      {children}
    </LivePreviewPane>
  );

  switch (step) {
    case 'choose':
      return (
        <>
          <StageFrame
            {...frame}
            {...copy}
            onBack={onStepBack}
            aside={pane()}
            actions={
              <>
                <Button variant="ghost" className={STAGE_BUTTON} onClick={onNext} disabled={busy}>
                  Skip for now
                </Button>
                <Button
                  className={STAGE_PRIMARY}
                  disabled={busy}
                  onClick={() => {
                    const next = stepForWay(way);
                    if (next) go(next);
                    else setImporting(true);
                  }}
                >
                  Continue
                </Button>
              </>
            }
          >
            <StartChooser way={way} onChange={(next) => onDraft({ way: next })} />
          </StageFrame>
          {importing && (
            <ImportProjectModal
              onClose={() => setImporting(false)}
              onCreated={(projectId) => {
                setImporting(false);
                finish({
                  name: null,
                  projectId,
                  settled: true,
                  path: `/projects/${projectId}/overview`,
                });
              }}
              onProgramImported={(programId) => {
                setImporting(false);
                finish({
                  name: null,
                  projectId: null,
                  settled: true,
                  path: `/programs/${programId}/overview`,
                });
              }}
            />
          )}
        </>
      );

    case 'template':
      return (
        <StageFrame
          {...frame}
          {...copy}
          onBack={onStepBack}
          aside={pane()}
          actions={
            <Button
              className={STAGE_PRIMARY}
              onClick={() => go('preview')}
              disabled={busy || template === null}
            >
              Preview schedule
            </Button>
          }
        >
          <TemplatePicker
            selectedId={template?.id ?? null}
            onSelect={(t) => onDraft({ template: t })}
          />
        </StageFrame>
      );

    case 'preview':
      return (
        <StageFrame
          {...frame}
          {...copy}
          onBack={onStepBack}
          asideRole="lead"
          note={
            preview.error
              ? null
              : preview.isPlaceholderData || asked !== settled
                ? 'Updating the finish date…'
                : finishLine(preview.data)
          }
          aside={pane(
            <SchedulePreview
              preview={preview.data}
              error={preview.error}
              isStale={preview.isPlaceholderData || asked !== settled}
              onRetry={() => void preview.refetch()}
            />,
          )}
          actions={
            <Button
              className={STAGE_PRIMARY}
              onClick={() => void onCreateFromTemplate()}
              disabled={busy || !basicsReady(draft)}
            >
              {creating ? 'Creating…' : 'Create project'}
            </Button>
          }
        >
          <p className="mb-6 text-sm text-neutral-text-primary">
            Template: <span className="font-semibold">{template?.name}</span>{' '}
            <span className="tppm-mono text-xs text-neutral-text-secondary">
              v{template?.version}
            </span>
          </p>
          <ProjectBasicsForm
            value={draft}
            onChange={onDraft}
            calendarLocked={calendarLocked}
            disabled={busy}
          />
          <p role="status" className="mt-4 text-sm text-neutral-text-secondary">
            {createFromTemplate.phase === 'creating' && 'Creating your project…'}
            {createFromTemplate.phase === 'applying' && 'Adding the template’s tasks…'}
          </p>
        </StageFrame>
      );

    case 'sample': {
      const chosen = samples.data?.find((s) => s.key === sampleKey);
      return (
        <StageFrame
          {...frame}
          {...copy}
          onBack={onStepBack}
          aside={
            <LivePreviewPane workspaceName={workspaceName} projectName={chosen?.title ?? ''}>
              {chosen && (
                <div className="text-sm text-neutral-text-primary">
                  <p>{chosen.description}</p>
                  <p className="tppm-mono mt-2 text-xs text-neutral-text-secondary">
                    {sampleScale(chosen)}
                  </p>
                </div>
              )}
            </LivePreviewPane>
          }
          actions={
            <Button
              className={STAGE_PRIMARY}
              onClick={() => void onLoadSample()}
              disabled={busy || sampleKey === null}
            >
              {creating ? 'Loading…' : 'Load sample'}
            </Button>
          }
        >
          <SamplePicker selectedKey={sampleKey} onSelect={(key) => onDraft({ sampleKey: key })} />
          <p role="status" className="mt-4 text-sm text-neutral-text-secondary">
            {loadSample.isPending && 'Loading the sample. This can take a minute…'}
          </p>
        </StageFrame>
      );
    }

    case 'blank':
      return (
        <StageFrame
          {...frame}
          {...copy}
          onBack={onStepBack}
          aside={pane()}
          actions={
            <Button
              className={STAGE_PRIMARY}
              onClick={() => void onCreateBlank()}
              disabled={busy || !basicsReady(draft)}
            >
              {creating ? 'Creating…' : 'Create project'}
            </Button>
          }
        >
          <ProjectBasicsForm
            value={draft}
            onChange={onDraft}
            calendarLocked={calendarLocked}
            disabled={busy}
          />
        </StageFrame>
      );
  }
}
