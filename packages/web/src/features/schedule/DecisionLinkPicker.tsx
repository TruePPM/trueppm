import { useProgramDecisions } from '@/features/programs/decisions/useProgramDecisions';

/**
 * The optional "Link a decision" picker on the Take v2 card (#4813, #4815).
 *
 * Offers the program's made decisions first, because a re-baseline usually follows a
 * call already made, then the awaiting ones. Renders nothing when the log cannot be read
 * (a project member outside the program) or is empty: the link is optional, and
 * an empty picker would read as something still to fill in.
 */
export function DecisionLinkPicker({
  programId,
  value,
  onChange,
}: {
  programId: string;
  value: string;
  onChange: (id: string) => void;
}) {
  const made = useProgramDecisions(programId, 'made');
  const awaiting = useProgramDecisions(programId, 'awaiting');
  if (made.decisions.length === 0 && awaiting.decisions.length === 0) return null;
  const more = made.hasNextPage || awaiting.hasNextPage;
  return (
    <>
      <label className="mt-2 block text-xs" htmlFor="rebaseline-decision">
        Link a decision · optional
      </label>
      <select
        id="rebaseline-decision"
        className="mt-1 min-h-11 w-full rounded border border-neutral-border bg-neutral-surface p-2 text-sm md:min-h-0"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">None</option>
        {[
          { label: 'Made', rows: made.decisions },
          { label: 'Awaiting', rows: awaiting.decisions },
        ].map(
          (g) =>
            g.rows.length > 0 && (
              <optgroup key={g.label} label={g.label}>
                {g.rows.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </optgroup>
            ),
        )}
      </select>
      {more && (
        <button
          type="button"
          className="mt-1 min-h-11 text-xs text-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary md:min-h-0"
          onClick={() => {
            if (made.hasNextPage) void made.fetchNextPage();
            if (awaiting.hasNextPage) void awaiting.fetchNextPage();
          }}
        >
          Load more decisions
        </button>
      )}
    </>
  );
}
