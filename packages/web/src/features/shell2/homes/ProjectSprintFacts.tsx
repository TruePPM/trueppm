import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { FOCUS_RING } from '@/components/page2/classes';
import { useIsOverflowing } from '@/hooks/useIsOverflowing';
import type { ProjectSprints, SprintRowItem } from './programHomeModel';

const TARGET = `inline-flex min-h-[44px] items-center rounded-md underline underline-offset-2 ${FOCUS_RING}`;

/** What one project's row says about its sprint. Nothing here compares projects. */
export function ProjectSprintFacts({
  projectName,
  sprints,
}: {
  projectName: string;
  sprints: ProjectSprints;
}) {
  const { label } = sprints;
  if (sprints.kind === 'not_member') {
    return (
      <p className="m-0 py-1 text-xs text-p1-text-2">
        {label.singular} details are shown to this project&rsquo;s members.
      </p>
    );
  }
  if (sprints.kind === 'none') {
    return (
      <Link to={sprints.to} className={`${TARGET} text-xs text-p1-text-2`}>
        No {label.lower} running<span className="sr-only"> in {projectName}</span>
      </Link>
    );
  }
  return sprints.items.map((item) => (
    <RunningItem key={item.id} item={item} projectName={projectName} />
  ));
}

function RunningItem({ item, projectName }: { item: SprintRowItem; projectName: string }) {
  const facts: ReactNode = (
    <span className="min-w-0 break-words">
      <span className="sr-only">{projectName}, </span>
      <span className="font-medium text-p1-text-1">{item.title}</span>
      {' · '}
      <span className={item.overdue ? 'font-medium text-p1-risk-text' : undefined}>
        {item.overdue && <span aria-hidden="true">◆ </span>}
        {item.timing}
      </span>
      {item.scope.map((words) => ` · ${words}`)}
    </span>
  );
  return (
    <div className="text-xs text-p1-text-2">
      {item.to ? (
        <Link to={item.to} className={TARGET}>
          {facts}
        </Link>
      ) : (
        <p className="m-0 py-1">{facts}</p>
      )}
      {item.goal ? (
        <Goal text={item.goal} projectName={projectName} />
      ) : (
        <p className="m-0">No goal set</p>
      )}
    </div>
  );
}

/**
 * One line, with a button for the rest when it does not fit. The full text is always in
 * the DOM, so a screen reader reads it whether or not it is cut on screen.
 */
function Goal({ text, projectName }: { text: string; projectName: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [el, setEl] = useState<HTMLParagraphElement | null>(null);
  // Open, nothing overflows any more: the button has to stay to close it again.
  const cut = useIsOverflowing(el) || open;
  return (
    <div className={open ? 'flex flex-col items-start gap-1' : 'flex items-center gap-2'}>
      <p
        id={id}
        ref={setEl}
        title={text}
        className={`m-0 min-w-0 ${open ? 'whitespace-pre-line break-words' : 'truncate'}`}
      >
        Goal: {text}
      </p>
      {cut && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className={`${TARGET} shrink-0 text-p1-text-1`}
        >
          {/* One name in both states: aria-expanded carries the change. */}
          Full goal
          <span className="sr-only"> for {projectName}</span>
          <span aria-hidden="true" className="ml-1 no-underline">
            {open ? '▴' : '▾'}
          </span>
        </button>
      )}
    </div>
  );
}
