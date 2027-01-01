import type { ReviewLimit, TaskKindReview } from '@/api/types';

const MISSING: Record<NonNullable<ReviewLimit['reason']>, string> = {
  no_throughput: 'no throughput is set',
  no_review_minutes: 'no review minutes per unit are set',
  no_review_hours: 'no review hours per day are set',
};

/** The server's review verdict in words. Nothing here is computed from the inputs. */
export function ReviewVerdict({ review }: { review: ReviewLimit }) {
  if (review.status === 'not_computable') {
    return (
      <p className="m-0 text-sm text-p1-text-2">
        Review limit can’t be computed:{' '}
        {review.reason ? MISSING[review.reason] : 'an input is missing'}.
      </p>
    );
  }
  if (review.status === 'review_bound') {
    return (
      <p className="m-0 text-sm text-p1-text-1">
        <span aria-hidden="true">◆ </span>Review-bound: review limits the effective rate to{' '}
        {review.effective_rate} units a day (throughput {review.throughput}).
      </p>
    );
  }
  return (
    <p className="m-0 text-sm text-p1-text-1">
      Not review-bound: effective rate {review.effective_rate} units a day.
    </p>
  );
}

/**
 * The server's verdict for each kind of task. They are alternatives: each one has the whole
 * day's review hours to itself.
 */
export function TaskKindVerdicts({ kinds }: { kinds: readonly TaskKindReview[] }) {
  const judged = kinds.filter((kind) => kind.review !== null);
  if (judged.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 text-xs text-p1-text-2">In a day spent on only one kind of task:</p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {judged.map((kind) => (
          <li key={kind.name} className="min-w-0 break-words">
            <p className="m-0 text-sm font-medium text-p1-text-1">{kind.name}</p>
            <ReviewVerdict review={kind.review!} />
          </li>
        ))}
      </ul>
    </div>
  );
}
