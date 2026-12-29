import { docsUrl } from '@/lib/docsUrl';
import { FOCUS_RING } from '@/components/page2/classes';

/** Stands where a rate field would be: a non-human resource has no cost rate in 0.5. */
export function NotCosted() {
  return (
    <p
      data-testid="not-costed"
      className="m-0 flex flex-wrap items-center gap-x-1.5 border-t border-dashed border-p1-hairline-strong pt-2 text-xs text-p1-text-2"
    >
      <span>Not costed in 0.5.</span>{' '}
      <a
        href={docsUrl('/features/resources/#ai-agents-machines-and-crews')}
        target="_blank"
        rel="noreferrer"
        className={`inline-flex min-h-[44px] items-center rounded underline ${FOCUS_RING}`}
      >
        Why<span className="sr-only"> this resource is not costed (opens the docs)</span>
      </a>
    </p>
  );
}
