/**
 * The one wording of the ADR-0104 §2.1 team-signal privacy verdict: the server
 * withheld a signal because the reader is outside its audience (#3507).
 *
 * Every surface that reads a suppression flag either mounts this or is listed,
 * with a reason, in `SignalPrivacyNote.test.tsx`, which gates that population
 * (web rule 395). Differences between surfaces are the three parameters here and
 * nothing else: what is withheld (`subject`), how much room there is
 * (`variant`), and the type size.
 *
 * The sentence says why the figure is absent, so absence reads as a team setting
 * rather than a broken page (#2640).
 */
import { LockIcon } from '@/components/Icons';

const SUBJECTS = {
  velocity: 'Velocity is',
  'backlog-forecast': 'The backlog forecast is',
  'throughput-forecast': 'The throughput forecast is',
  'flow-metrics': 'Flow metrics are',
  'health-pulse': 'The team health pulse is',
} as const;

export type SignalPrivacySubject = keyof typeof SUBJECTS;

export function signalPrivacySentence(subject: SignalPrivacySubject): string {
  return `${SUBJECTS[subject]} team-private, hidden by this team\u2019s signal settings.`;
}

/** The dense form, for a table row or chip where a sentence does not fit. */
export const SIGNAL_PRIVACY_CHIP = 'Team-private';

interface Props {
  subject: SignalPrivacySubject;
  variant?: 'sentence' | 'chip';
  /** Sentence type size. A chip inherits its row's size. */
  size?: 'xs' | 'sm';
  /** Off only where the surrounding row or heading already carries the padlock. */
  icon?: boolean;
  testId: string;
}

export function SignalPrivacyNote({
  subject,
  variant = 'sentence',
  size = 'xs',
  icon = true,
  testId,
}: Props) {
  // Rule 242 / rule 6: a house SVG, decorative, since the words carry the meaning.
  const lock = icon ? (
    <LockIcon className="inline-block h-3 w-3 align-[-0.125em] mr-1" aria-hidden="true" />
  ) : null;
  if (variant === 'chip') {
    return (
      <span className="text-neutral-text-secondary" data-testid={testId}>
        {lock}
        {SIGNAL_PRIVACY_CHIP}
      </span>
    );
  }
  return (
    <p
      className={`${size === 'sm' ? 'text-sm' : 'text-xs'} text-neutral-text-secondary`}
      data-testid={testId}
    >
      {lock}
      {signalPrivacySentence(subject)}
    </p>
  );
}
