import { useEffect, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { formatDrfErrorSummary } from '@/lib/apiError';
import {
  useProgramPhaseGateConfig,
  useUpdateProgramPhaseGateConfig,
} from '@/features/programs/hooks/useProgramPhaseGateConfig';
import { ReadOnlyIndicator } from '@/features/settings/components/ReadOnlyIndicator';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { CloseIcon } from '@/components/Icons';
import { useFocusTrap } from '@/hooks/useFocusTrap';

export interface PhaseGateConfigPanelProps {
  programId: string;
  canEdit: boolean;
  onClose: () => void;
}

/**
 * Right-side slide-over for the singleton PhaseGateConfig (ADR-0079).
 *
 * Read-only for non-admin program members — they see the template but the
 * fields are disabled and the Save button is hidden, mirroring the API
 * permission matrix (IsProgramMember reads, IsProgramAdmin writes).
 */
export function PhaseGateConfigPanel({ programId, canEdit, onClose }: PhaseGateConfigPanelProps) {
  const { data: config, isLoading, isError } = useProgramPhaseGateConfig(programId);
  const update = useUpdateProgramPhaseGateConfig(programId);

  const [enabled, setEnabled] = useState(false);
  const [inviteTemplate, setInviteTemplate] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (config) {
      setEnabled(config.enabled);
      setInviteTemplate(config.invite_template);
    }
  }, [config]);

  // `update.isPending` disables every control (checkbox, textarea, close,
  // Cancel, Save) — pass it as focusKey (rule 362) so a focused-then-disabled
  // control re-seats rather than dropping to <body>. Escape is suppressed
  // while pending, mirroring the prior hand-rolled guard.
  const trapRef = useFocusTrap<HTMLDivElement>(
    true,
    !update.isPending ? onClose : undefined,
    update.isPending,
  );

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setFormError(null);
    try {
      await update.mutateAsync({ enabled, invite_template: inviteTemplate });
      onClose();
    } catch (err) {
      setFormError(formatDrfErrorSummary(err as Error, 'Couldn’t save phase-gate template.'));
    }
  }

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget && !update.isPending) onClose();
  }

  return (
    <div
      role="presentation"
      onClick={handleBackdropClick}
      className="fixed inset-0 z-50 flex justify-end bg-neutral-overlay"
    >
      <aside
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="phase-gate-panel-title"
        tabIndex={-1}
        className="w-full max-w-[440px] h-full bg-neutral-surface-raised border-l border-neutral-border flex flex-col focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary"
      >
        <header className="px-5 py-3 border-b border-neutral-border/55">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2
                id="phase-gate-panel-title"
                className="text-[14px] font-semibold text-neutral-text-primary"
              >
                Phase gate calendar
              </h2>
              {/* Was "Auto-scheduled when a phase boundary milestone is saved."
                  Nothing dispatches (#2896); the template is stored and read by
                  nothing until #2983. */}
              <p className="text-xs text-neutral-text-secondary mt-0.5 leading-snug">
                Stored here for you to copy — TruePPM does not send it or book the review.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              disabled={update.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="text-neutral-text-secondary text-[20px] leading-none px-2 py-0.5 rounded-control hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-50"
            >
              <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </header>

        {!canEdit && (
          <div
            role="status"
            className="mx-5 mt-3 rounded-card border border-neutral-border bg-neutral-surface-sunken px-3 py-2 text-xs text-neutral-text-secondary"
          >
            Read-only — only program admins can edit this template.
          </div>
        )}

        <form
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          className="flex-1 overflow-y-auto px-5 py-4 space-y-4"
        >
          {isLoading && (
            <LoadingSkeleton label="Loading phase gate…" rows={3} />
          )}
          {isError && (
            <div role="alert" className="text-xs text-semantic-critical">
              Couldn’t load template config. Close and retry.
            </div>
          )}
          {!isLoading && !isError && (
            <>
              {canEdit ? (
                <label className="flex items-center gap-2 text-[13px] text-neutral-text-primary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    disabled={update.isPending}
                    // not a placeholder (rule 122 scope): disabled while the request is pending
                    className="rounded-control border-neutral-border text-brand-primary focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-50"
                  />
                  Enabled
                </label>
              ) : (
                <ReadOnlyIndicator
                  label="Phase gate"
                  value={enabled ? 'Enabled' : 'Disabled'}
                  provenance="managed by a program admin"
                  filled={enabled}
                />
              )}

              <div>
                <label
                  htmlFor="phase-gate-invite"
                  className="block text-xs font-semibold text-neutral-text-primary mb-1"
                >
                  Invite template
                </label>
                {/* The example used {{phase.name}}, which is absent from the list
                    below — a placeholder vocabulary that was not even internally
                    consistent, because nothing validates it against a renderer
                    that does not exist (#2896). */}
                <textarea
                  id="phase-gate-invite"
                  value={inviteTemplate}
                  onChange={(e) => setInviteTemplate(e.target.value)}
                  rows={12}
                  readOnly={!canEdit}
                  disabled={update.isPending}
                  placeholder="Subject: Gate review – {{milestone.name}}

Hi team, we're reviewing the {{milestone.name}} phase gate on {{date}}…"
                  // not a placeholder (rule 122 scope): disabled while the request is pending
                  className="w-full px-2.5 py-1.5 rounded-control border border-neutral-border bg-neutral-surface-base text-[12px] font-mono leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-50"
                />
                {/* Was "Available variables:", which asserts that something
                    substitutes them. Nothing does — invite_template has no
                    readers, and the serializer docstring calls substitution a
                    downstream follow-up (#2896, #2983). A vocabulary list is a
                    capability claim: it only makes sense if an engine renders
                    it, so it has to say who does the replacing. */}
                <p className="text-xs text-neutral-text-secondary mt-1 leading-snug">
                  Placeholders to fill in yourself when you copy this out — TruePPM does not
                  replace them: <code>{'{{milestone.name}}'}</code>
                  {' · '}
                  <code>{'{{date}}'}</code>
                  {' · '}
                  <code>{'{{program.name}}'}</code>
                  {' · '}
                  <code>{'{{owner}}'}</code>
                </p>
              </div>

              {formError && (
                <div
                  role="alert"
                  className="rounded-card border border-semantic-critical/40 bg-semantic-critical-bg px-3 py-2 text-xs text-semantic-critical"
                >
                  {formError}
                </div>
              )}
            </>
          )}
        </form>

        {canEdit && !isLoading && !isError && (
          <footer className="px-5 py-3 border-t border-neutral-border/55 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={update.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="px-3 py-1.5 rounded-control border border-neutral-border text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={(e) => {
                void handleSubmit(e as unknown as FormEvent);
              }}
              disabled={update.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="px-3 py-1.5 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              {update.isPending ? 'Saving…' : 'Save'}
            </button>
          </footer>
        )}
      </aside>
    </div>
  );
}
