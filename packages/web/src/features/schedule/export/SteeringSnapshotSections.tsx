/**
 * Print blocks of the "Steering snapshot" preset (#2417): the forecast and
 * baseline header, the largest slips, and the appendix pages for the rest.
 * Every run is marked `data-print-text` so it is real, searchable PDF text.
 */
import { STEERING_APPENDIX_ROWS, type SteeringModel, type SteeringSlip } from './steeringSnapshot';

function SlipRow({ slip }: { slip: SteeringSlip }) {
  return (
    <li className="text-xs text-neutral-text-primary">
      <div data-print-text="steering">
        <span className="font-semibold">{slip.name}</span>: {slip.days} working{' '}
        {slip.days === 1 ? 'day' : 'days'} later{slip.critical ? ' · On the critical path' : ''}
      </div>
      {slip.cause && (
        <div data-print-text="steering" className="text-neutral-text-secondary">
          {slip.cause}
        </div>
      )}
    </li>
  );
}

export function SteeringHeader({ model, width }: { model: SteeringModel; width: number }) {
  const { top, appendix } = model;
  return (
    // Capped to one sheet so a wide, week-banded timeline does not cut the text.
    <section style={{ maxWidth: width }} className="mb-3 flex flex-col gap-1">
      {model.forecastSentence && (
        <p data-print-text="steering" className="text-base font-semibold text-neutral-text-primary">
          {model.forecastSentence}
        </p>
      )}
      {model.deltaSentence && (
        <p data-print-text="steering" className="text-sm text-neutral-text-primary">
          {model.deltaSentence}
        </p>
      )}
      {model.percentiles && (
        <p data-print-text="steering" className="text-xs text-neutral-text-secondary">
          {model.percentiles}
        </p>
      )}
      {top.length > 0 && (
        <div className="mt-1 rounded-card border border-neutral-border px-3 py-2">
          <h2
            data-print-text="steering"
            className="mb-1 text-xs font-semibold uppercase tracking-wide text-neutral-text-primary"
          >
            Why the dates moved
          </h2>
          <ul className="flex flex-col gap-1">
            {top.map((slip) => (
              <SlipRow key={slip.id} slip={slip} />
            ))}
          </ul>
          {appendix.length > 0 && (
            <p data-print-text="steering" className="mt-1 text-xs text-neutral-text-secondary">
              +{appendix.length} more on the appendix: {appendix.map((s) => s.name).join(', ')}
            </p>
          )}
          {model.truncated && (
            <p data-print-text="steering" className="mt-1 text-xs text-neutral-text-secondary">
              Further slipped tasks are not listed here.
            </p>
          )}
          {model.causesUnavailable && (
            <p data-print-text="steering" className="mt-1 text-xs text-neutral-text-secondary">
              Some reasons were unavailable when this was exported.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/** One off-screen node per appendix page; the exporter appends each as its own page. */
export function SteeringAppendix({ model, width }: { model: SteeringModel; width: number }) {
  const pages: SteeringSlip[][] = [];
  for (let i = 0; i < model.appendix.length; i += STEERING_APPENDIX_ROWS) {
    pages.push(model.appendix.slice(i, i + STEERING_APPENDIX_ROWS));
  }
  return (
    <>
      {pages.map((slips, i) => (
        <div
          key={slips[0].id}
          data-print-appendix=""
          style={{ width }}
          className="theme-light bg-neutral-surface p-6 font-sans text-neutral-text-primary"
        >
          <h2 data-print-text="steering" className="mb-2 text-sm font-semibold">
            Why the dates moved, continued ({i + 1} of {pages.length})
          </h2>
          <ul className="flex flex-col gap-2">
            {slips.map((slip) => (
              <SlipRow key={slip.id} slip={slip} />
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}
