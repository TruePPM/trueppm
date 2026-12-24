import type { ProjectTemplate } from '@/hooks/useProjectTemplates';
import { localTodayIso } from '@/lib/localDate';

/** The four ways to begin, template first because it is the recommended one. */
export type StartWay = 'template' | 'sample' | 'import' | 'blank';

/** Sub-steps inside the `first_project` stage. Client state only: a reload starts at `choose`. */
export type FirstProjectStep = 'choose' | 'template' | 'preview' | 'sample' | 'blank';

/** Everything typed or picked in this stage. The page owns it, so a failed create or a trip Back keeps it. */
export interface FirstProjectDraft {
  step: FirstProjectStep;
  way: StartWay;
  template: ProjectTemplate | null;
  sampleKey: string | null;
  name: string;
  /** ISO date, or '' while the field is cleared. */
  start: string;
  /** Null inherits the workspace calendar, as any new project does. */
  calendar: string | null;
}

export function newFirstProjectDraft(): FirstProjectDraft {
  return {
    step: 'choose',
    way: 'template',
    template: null,
    sampleKey: null,
    name: '',
    start: localTodayIso(),
    calendar: null,
  };
}

/** What this stage made, kept so the invite stage can show it and setup can end inside it. */
export interface CreatedStart {
  /** Null for an import, whose name lives in the file. */
  name: string | null;
  /** The project to show in the live preview; null when only a program was made. */
  projectId: string | null;
  /** Where "Open my workspace" goes. */
  path: string;
  /** False when the template was still being applied after we stopped waiting. */
  settled: boolean;
}

/** The step Continue opens from `choose`, or null when the way has no step of its own (import opens a dialog). */
export function stepForWay(way: StartWay): FirstProjectStep | null {
  return way === 'import' ? null : way;
}

/** The step Back returns to, or null when Back leaves the stage. */
export function stepBefore(step: FirstProjectStep): FirstProjectStep | null {
  if (step === 'choose') return null;
  return step === 'preview' ? 'template' : 'choose';
}

/**
 * True for a complete, plausible date. A date input reports `0002-01-01` while someone is
 * still typing the year, and each such value would otherwise cost a throttled preview.
 */
export function isUsableStart(start: string): boolean {
  return /^(19|2\d)\d{2}-\d{2}-\d{2}$/.test(start) && !Number.isNaN(Date.parse(start));
}

export function basicsReady(draft: Pick<FirstProjectDraft, 'name' | 'start'>): boolean {
  return draft.name.trim() !== '' && isUsableStart(draft.start);
}

export const STEP_COPY: Record<FirstProjectStep, { title: string; sub: string }> = {
  choose: { title: 'Start your first project', sub: 'Pick how you want to begin.' },
  template: {
    title: 'Pick a template',
    sub: 'A template brings phases, tasks and links. It never brings owners, dates, comments or files.',
  },
  preview: {
    title: 'Set a start date',
    sub: 'Check the schedule first. Nothing is created until you press Create project.',
  },
  sample: {
    title: 'Explore with sample data',
    sub: 'Load a finished example you can click through and remove later.',
  },
  blank: { title: 'Start with a blank project', sub: 'Name it and add your own tasks.' },
};
