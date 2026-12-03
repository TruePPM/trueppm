import type { OnboardingStage, ProgramMethodology } from '@/api/types';

/** The three first-run stages, in order. The server owns which one is current. */
export const ONBOARDING_STAGES: ReadonlyArray<{
  key: OnboardingStage;
  label: string;
  caption: string;
  title: string;
  sub: string;
}> = [
  {
    key: 'workspace',
    label: 'Workspace',
    caption: 'Name and planning style',
    title: 'Set up your workspace',
    sub: 'Name it and tell us how your team plans. You can change both later.',
  },
  {
    key: 'first_project',
    label: 'First project',
    caption: 'Start something to plan',
    title: 'Start your first project',
    sub: 'Pick how you want to begin.',
  },
  {
    key: 'invite',
    label: 'Invite',
    caption: 'Bring your team in',
    title: 'Invite your team',
    sub: 'Add the people who will work in this workspace.',
  },
];

export type StepState = 'done' | 'active' | 'upcoming';

export function stageIndex(stage: OnboardingStage): number {
  return ONBOARDING_STAGES.findIndex((s) => s.key === stage);
}

/** `round(((idx + 1) / 3) * 100)` — the step you are ON counts as progress. */
export function progressPercent(stage: OnboardingStage): number {
  return Math.round(((stageIndex(stage) + 1) / ONBOARDING_STAGES.length) * 100);
}

export function stepState(index: number, currentIndex: number): StepState {
  if (index < currentIndex) return 'done';
  return index === currentIndex ? 'active' : 'upcoming';
}

export function previousStage(stage: OnboardingStage): OnboardingStage | null {
  return ONBOARDING_STAGES[stageIndex(stage) - 1]?.key ?? null;
}

/** The stage after `stage`, or null when `stage` is the last (Continue then completes setup). */
export function nextStage(stage: OnboardingStage): OnboardingStage | null {
  return ONBOARDING_STAGES[stageIndex(stage) + 1]?.key ?? null;
}

export interface MethodologyOption {
  value: ProgramMethodology;
  label: string;
  caption: string;
}

/**
 * Step 1's planning-style control. `value` is the workspace methodology, which
 * decides which views a NEW project starts with (it does not rename the iteration
 * word, which is a separate setting).
 */
export const METHODOLOGY_OPTIONS: ReadonlyArray<MethodologyOption> = [
  { value: 'AGILE', label: 'Agile', caption: 'Sprints' },
  { value: 'WATERFALL', label: 'Waterfall', caption: 'Phases · CPM' },
  { value: 'HYBRID', label: 'Hybrid', caption: 'Both' },
];

export const METHODOLOGY_HINT =
  'Sets which views new projects start with. You can change it per project later.';
