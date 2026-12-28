import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { DialogFooter } from '@/components/dialog/DialogFooter';
import { TemplateGallery } from '@/features/shell/TemplateGallery';
import { TemplatePhasePicker } from '@/features/shell/TemplatePhasePicker';
import { useExcludedPhases } from '@/features/shell/useExcludedPhases';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useApplyTemplate, type ProjectTemplate } from '@/hooks/useProjectTemplates';
import { describeWriteRefusal } from '@/lib/writeRefusal';

export interface ApplyTemplateSheetProps {
  projectId: string;
  projectName: string;
  /** Scopes the gallery: a program's own templates plus the workspace-wide ones. */
  programId: string | null;
  /** The server accepted the apply. Carries the application id to poll. */
  onApplied: (applicationId: string) => void;
  onClose: () => void;
}

/**
 * Apply a template to a project that already exists and is still empty (#3423).
 *
 * The other two ways in seed a project they have just created, so a project whose
 * apply was refused or undone had no route back to the gallery. This sheet is that
 * route: the same `TemplateGallery`, over the blank canvas.
 *
 * Nothing is preselected. The Start sheet preselects because its submit creates a
 * project either way; here the only act is the apply, so the choice is the reader's.
 * It never waits for the rows: `onApplied` hands the application to the seeding state
 * and banners `ScheduleView` already owns.
 */
export function ApplyTemplateSheet({
  projectId,
  projectName,
  programId,
  onApplied,
  onClose,
}: ApplyTemplateSheetProps) {
  const [template, setTemplate] = useState<ProjectTemplate | null>(null);
  const [excluded, setExcluded] = useExcludedPhases(template?.id ?? null);
  const applyMutation = useApplyTemplate();
  const queryClient = useQueryClient();
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onClose);

  const refusal = applyMutation.isError
    ? describeWriteRefusal(applyMutation.error, "Couldn't start the apply.")
    : null;

  function choose(next: ProjectTemplate) {
    // A refusal is about the template it was raised for, never the next one picked.
    if (applyMutation.isError) applyMutation.reset();
    setTemplate(next);
  }

  function apply() {
    if (!template || applyMutation.isPending) return;
    applyMutation.mutate(
      { templateId: template.id, projectId, excludePhases: excluded },
      {
        onSuccess: (data) => onApplied(data.application),
        onError: (error) => {
          // A refusal that retrying cannot fix means the list is out of date (the
          // template was retired or replaced meanwhile), so read it again.
          if (describeWriteRefusal(error, '')?.retryable) return;
          setTemplate(null);
          void queryClient.invalidateQueries({ queryKey: ['project-templates'] });
        },
      },
    );
  }

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="apply-template-title"
      aria-describedby="apply-template-body"
      tabIndex={-1}
      data-testid="apply-template-sheet"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay p-4 focus:outline-none motion-safe:animate-scrim-fade
        max-md:[&_button]:min-h-11 max-md:[&_input:not([type=checkbox])]:min-h-11"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-neutral-border bg-neutral-surface shadow-pop motion-safe:animate-modal-scale-in">
        <div className="px-5 pt-5">
          <h2
            id="apply-template-title"
            className="text-base font-semibold text-neutral-text-primary"
          >
            Apply a template
          </h2>
          <p id="apply-template-body" className="mt-1 text-xs text-neutral-text-secondary">
            Writes the template&rsquo;s rows into {projectName}, dated from this project&rsquo;s own
            start date and calendar. You can undo it afterward.
          </p>
        </div>
        {/* The only scrolling region: the footer stays reachable however long the
            gallery grows. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <TemplateGallery
            programId={programId}
            selectedId={template?.id ?? null}
            onSelect={choose}
            host="project"
          />
          {template && (
            <div className="mt-3">
              <TemplatePhasePicker
                key={template.id}
                templateId={template.id}
                templateName={template.name}
                excluded={excluded}
                onChange={setExcluded}
              />
            </div>
          )}
        </div>
        <DialogFooter
          onSave={apply}
          onCancel={onClose}
          dirty={template !== null}
          saving={applyMutation.isPending}
          error={refusal}
          statusText={template ? undefined : 'Choose a template to apply.'}
          saveLabel="Apply template"
          savingLabel="Applying…"
        />
      </div>
    </div>,
    document.body,
  );
}
