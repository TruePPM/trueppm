import type { ReviewLimit } from '@/api/types';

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
