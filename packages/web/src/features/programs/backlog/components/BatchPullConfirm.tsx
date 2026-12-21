/**
 * Confirm pane for a batch pull (#1993): the checked items, one target project,
 * and what will happen. Rendered in the desktop right pane and in the mobile
 * bottom sheet. A refusal stays here, next to the act it refused.
 */

import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { BATCH_PULL_MAX, batchPullErrorMessage, useBatchPull } from '../hooks/useBatchPull';
import type { BacklogItem, MemberProject } from '../types';
import { ProjectPickerRadioList } from './ProjectPickerRadioList';
import { PullEffectList } from './PullEffectList';
import { BTN_GHOST } from './styles';

interface BatchPullConfirmProps {
  programId: string | undefined;
  items: BacklogItem[];
  projects: MemberProject[];
  onCancel: () => void;
  onPulled: (count: number, project: MemberProject) => void;
  /** Touch-height picker rows for the mobile sheet. */
  tall?: boolean;
}

export function BatchPullConfirm({
  programId,
  items,
  projects,
  onCancel,
  onPulled,
  tall = false,
}: BatchPullConfirmProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const pull = useBatchPull(programId, onPulled);
  // Falls back to the first project so a roster that loads late still has a default.
  const selected = projects.find((p) => p.id === selectedId) ?? projects[0] ?? null;
  const count = items.length;
  const canConfirm = !!selected && count > 0 && count <= BATCH_PULL_MAX && !pull.isPending;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onCancel();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  function confirm() {
    if (canConfirm) pull.mutate({ items, project: selected });
  }

  return (
    <section
      aria-labelledby="batch-pull-heading"
      className="flex h-full flex-col bg-neutral-surface"
    >
      <h2
        id="batch-pull-heading"
        className="border-b border-neutral-border px-5 py-4 text-[13px] font-semibold text-neutral-text-primary"
      >
        Pull {count} {count === 1 ? 'item' : 'items'}
      </h2>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <ul
          aria-label="Items to pull"
          className="max-h-40 space-y-1 overflow-y-auto text-xs text-neutral-text-primary"
        >
          {items.map((item) => (
            <li key={item.id} className="truncate">
              {item.title}
            </li>
          ))}
        </ul>

        {selected ? (
          <>
            <div>
              <div className="mb-1.5 text-xs font-semibold uppercase tracking-[0.06em] text-neutral-text-secondary">
                Target project
              </div>
              <ProjectPickerRadioList
                projects={projects}
                value={selected.id}
                onChange={setSelectedId}
                onSubmit={confirm}
                tall={tall}
              />
            </div>
            <div className="rounded-card bg-neutral-surface-sunken p-3">
              <div className="text-xs font-semibold text-neutral-text-primary">
                What will happen
              </div>
              <PullEffectList
                count={count}
                projectName={selected.name}
                projectMethodology={selected.methodology}
                className="mt-1.5"
              />
            </div>
          </>
        ) : (
          <p className="text-xs text-neutral-text-secondary">
            This program has no projects yet. Add a project to enable pulling.
          </p>
        )}

        {pull.isError && (
          <p role="alert" className="text-xs font-medium text-semantic-critical">
            {batchPullErrorMessage(pull.error)}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-neutral-border bg-neutral-surface-raised px-5 py-3">
        <button
          type="button"
          className={`${BTN_GHOST} ${tall ? 'min-h-11' : ''}`}
          onClick={onCancel}
        >
          Cancel
        </button>
        <Button
          className={tall ? 'min-h-11' : ''}
          variant="primary"
          onClick={confirm}
          disabled={!canConfirm}
        >
          {pull.isPending
            ? 'Pulling…'
            : selected
              ? `Pull ${count} to ${selected.name}`
              : `Pull ${count} to project`}
        </Button>
      </div>
    </section>
  );
}
