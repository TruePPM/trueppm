/**
 * Said beside every load figure that reads assigned task units only, so a person who is
 * booked with no task yet does not read as free (ADR-1500).
 */
export const BOOKINGS_NOT_COUNTED = 'Bookings made on the Team tab are not counted here.';

export function BookingsNotCounted({ className = '' }: { className?: string }) {
  return (
    <p className={`m-0 text-xs text-neutral-text-secondary ${className}`.trim()}>
      {BOOKINGS_NOT_COUNTED}
    </p>
  );
}
