/**
 * Scoring-inputs section of the story-detail drawer (#1043). Surfaces the active
 * prioritization model's raw inputs in plain English with a live, client-side
 * score preview that mirrors the server `compute_score` exactly. Before this, the
 * inputs were not editable anywhere in the web UI, so Auto-rank produced "—" for
 * every story (#922 shipped invisibly on a fresh project).
 *
 * Omitted entirely when the project has no model (`none`) — never a disabled stub,
 * matching how the page hides the score column. Read-only for callers without
 * backlog-manage rights (structural fields are Admin+/PO-gated server-side).
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { FieldWriteStatus, fieldWriteClass } from '@/components/FieldWrite/FieldWriteStatus';
import type { UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { useTaskField } from '@/hooks/useTaskField';
import type { PrioritizationModel, Task } from '@/types';
import { STORY_FIELD_TO_WIRE } from '../api';
import { fieldKeys } from './useBacklogDrawer';
import { previewScore, SCORING_FIELDS, type ScoringInputValues } from '../scorePreview';

interface ScoringInputsProps {
  model: PrioritizationModel;
  story: Task;
  projectId: string;
  mutate: (payload: UpdateTaskPayload) => void;
  readOnly: boolean;
}

type ScoreKey = keyof ScoringInputValues;

const toNumber = (text: string) => (text === '' ? null : Number(text));

export function ScoringInputs({ model, story, projectId, mutate, readOnly }: ScoringInputsProps) {
  // What each input shows right now, so the score moves as the user types and before
  // the field is committed.
  const [shown, setShown] = useState<Partial<Record<ScoreKey, string>>>({});
  const show = useCallback(
    (key: ScoreKey, text: string) => setShown((s) => (s[key] === text ? s : { ...s, [key]: text })),
    [],
  );
  if (model === 'none') return null;
  const config = SCORING_FIELDS[model];
  const values = Object.fromEntries(
    config.fields.map(({ key }) => {
      const text = shown[key];
      return [key, text === undefined ? (story[key] ?? null) : toNumber(text)];
    }),
  ) as unknown as ScoringInputValues;
  const score = previewScore(model, values);

  return (
    <section aria-labelledby="drawer-scoring-heading" className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h3
          id="drawer-scoring-heading"
          className="text-xs font-semibold uppercase tracking-widest text-neutral-text-secondary"
        >
          Scoring · {model === 'value_effort' ? 'Value / Effort' : model.toUpperCase()}
        </h3>
        <span className="tppm-mono text-sm font-bold text-neutral-text-primary">
          {score == null ? (
            <span className="text-neutral-text-secondary">—</span>
          ) : (
            score.toFixed(1)
          )}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        {config.fields.map(({ key, label, step }) =>
          readOnly ? (
            <div key={key} className="flex flex-col gap-1">
              <span className="text-xs font-medium text-neutral-text-secondary">{label}</span>
              <span className="tppm-mono px-2 py-1.5 text-sm text-neutral-text-primary">
                {story[key] ?? '—'}
              </span>
            </div>
          ) : (
            <ScoreField
              key={key}
              scoreKey={key}
              label={label}
              step={step ?? 1}
              story={story}
              projectId={projectId}
              mutate={mutate}
              onShow={show}
            />
          ),
        )}
      </div>

      <p className="tppm-mono text-xs text-neutral-text-secondary">{config.formula(values)}</p>
      {readOnly && (
        <p className="text-xs italic text-neutral-text-secondary">
          Scoring is managed by the Product Owner.
        </p>
      )}
    </section>
  );
}

/** One raw input. It saves when the user leaves it, like every other field. */
function ScoreField({
  scoreKey,
  label,
  step,
  story,
  projectId,
  mutate,
  onShow,
}: {
  scoreKey: ScoreKey;
  label: string;
  step: number;
  story: Task;
  projectId: string;
  mutate: (payload: UpdateTaskPayload) => void;
  onShow: (key: ScoreKey, text: string) => void;
}) {
  const id = useId();
  const wire = STORY_FIELD_TO_WIRE[scoreKey];
  const field = useTaskField({
    task: story,
    projectId,
    field: wire,
    label,
    serverValue: story[scoreKey] == null ? '' : String(story[scoreKey]),
    toPatch: (v) => ({ [wire]: toNumber(v) }),
    mutate,
  });
  useEffect(() => onShow(scoreKey, field.value), [onShow, scoreKey, field.value]);
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-neutral-text-secondary">
        {label}
      </label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        step={step}
        min={0}
        value={field.value}
        onChange={(e) => field.onChange(e.target.value)}
        onBlur={field.commit}
        onKeyDown={fieldKeys(field)}
        aria-invalid={field.write?.status === 'failed' || undefined}
        className={`tppm-mono h-9 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 ${fieldWriteClass(field.write)}`}
      />
      <FieldWriteStatus write={field.write} inputId={id} />
    </div>
  );
}
