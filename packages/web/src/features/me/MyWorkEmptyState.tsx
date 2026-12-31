/**
 * Empty states for /me/work (v2 warm refresh, ADR-0129).
 *
 * Three flavors. None carries a role or a live region of its own — each
 * announces its heading through the shell's persistent polite region on the
 * transition into empty (ADR-0989, #3198):
 *   - Flavor A — user has no project memberships at all (brand-new). Warm
 *     welcome + an "Explore a demo project" primary CTA (load-sample, reused
 *     across the app) plus a "Learn more" docs link, so a first-time user has an
 *     obvious next step.
 *   - Flavor B — user has projects but no assignments. Same typographic refresh,
 *     no demo CTA (they're not new, just unassigned).
 *   - Offline — when the browser is offline we can't know whether the user has
 *     projects, so we don't claim "you have no projects": calm "you're offline"
 *     copy with the demo CTA disabled.
 *
 * v2 design (ADR-0126): a line icon (navy stroke, aria-hidden) replaces the
 * emoji; borders over shadows; color is signal-only.
 */
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { reachablePath } from '@/lib/capabilities';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button } from '@/components/Button';
import { useEmptyStateAnnouncement } from '@/components/emptyStateAnnouncements';
import { InboxIcon } from '@/components/Icons';
import { docsUrl } from '@/lib/docsUrl';
import { useLoadSampleProgram } from '@/hooks/useProgramSeedIo';
import { useRateLimitCooldown } from '@/hooks/useRateLimitCooldown';
import { waitPhrase } from '@/lib/rateLimit';
import { NewProjectModal } from '@/features/shell/NewProjectModal';
import { createdProjectDestination } from '@/features/shell/createdProjectDestination';

interface Props {
  hasProjects: boolean;
  /**
   * True when the ONLY reason `hasProjects` is true is program membership — the
   * caller holds no `ProjectMembership` anywhere (#3469). Flavor B's copy assumes
   * project membership ("when a teammate assigns you a task"), and its links point
   * at Jira and the docs, so a program Owner routed here by the count fix would
   * land on a page with no route to the program they actually run. Adds the
   * Browse-programs link that flavor A already carries; false leaves flavor B
   * exactly as it was for everyone else.
   */
  reachableOnlyViaProgram?: boolean;
  /**
   * Whether the user has any connected external source (Jira etc.). When false,
   * the "no assignments" state offers a Connect-Jira nudge so a contributor who
   * lives in Jira has a next step (#1422).
   */
  hasConnectedExternalSource?: boolean;
}

const CONNECTED_ACCOUNTS_ROUTE = '/me/settings/connected-accounts';

/** "Connect Jira" nudge — one step for a contributor whose work lives in Jira. */
function ConnectJiraNudge() {
  return (
    <Link
      to={CONNECTED_ACCOUNTS_ROUTE}
      className="inline-flex items-center gap-1 text-sm text-brand-primary hover:underline
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary
        focus-visible:ring-offset-1 rounded-control"
    >
      Connect Jira to see your assigned issues here →
    </Link>
  );
}

/** "Browse programs" link — a next step for an evaluator who wants to look
 *  around before creating anything (#2034). */
function BrowseProgramsLink() {
  return (
    <Link
      to="/programs"
      className="inline-flex items-center gap-1 text-sm text-brand-primary hover:underline
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary
        focus-visible:ring-offset-1 rounded-control"
    >
      Browse programs →
    </Link>
  );
}

/** Shared "Learn more" docs link, refreshed (no emoji). */
function LearnMoreLink() {
  return (
    <a
      href={docsUrl('features/my-work')}
      className="inline-flex items-center gap-1 text-sm text-brand-primary hover:underline
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary
        focus-visible:ring-offset-1 rounded-control"
    >
      Learn more →
    </a>
  );
}

/** "Explore a demo project" CTA — loads the bundled sample, then navigates to it. */
function ExploreDemoButton({
  disabled,
  variant = 'primary',
}: {
  disabled?: boolean;
  variant?: 'primary' | 'secondary';
}) {
  const { isPathOff } = useCapabilities();
  const navigate = useNavigate();
  const loadSample = useLoadSampleProgram();
  const [failed, setFailed] = useState(false);
  const cooldown = useRateLimitCooldown();

  function explore() {
    setFailed(false);
    cooldown.clear();
    loadSample.mutate(undefined, {
      onSuccess: (result) => {
        // Land a contributor on the board holding their freshly-assigned open
        // sprint (so My Work-style work is immediately visible), not the PM-facing
        // Program Overview. Fall back to overview when the sample has no open
        // sprint. Carry the sample key so the "Start exploring" callout renders.
        const dest = result.landing_project_id
          ? reachablePath(`/projects/${result.landing_project_id}/board`, isPathOff)
          : `/programs/${result.program.id}/overview`;
        void navigate(dest, { state: { startExploringSample: result.sample_key } });
      },
      onError: (err) => {
        if (!cooldown.start(err)) setFailed(true);
      },
    });
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <Button
        variant={variant}
        size="lg"
        onClick={() => {
          // aria-disabled, not disabled, while it waits: a disabled button drops focus.
          if (!loadSample.isPending && !cooldown.active) explore();
        }}
        disabled={disabled === true}
        aria-disabled={loadSample.isPending || cooldown.active || undefined}
        className="aria-disabled:cursor-not-allowed aria-disabled:border-neutral-border/55 aria-disabled:bg-neutral-surface-sunken aria-disabled:text-neutral-text-secondary"
        title={disabled === true ? "You're offline — reconnect to load the demo" : undefined}
      >
        {loadSample.isPending ? 'Loading demo…' : 'Explore a demo project'}
      </Button>
      {cooldown.active && (
        <p role="alert" className="text-xs text-neutral-text-secondary">
          You&rsquo;ve loaded several demos in a row. Try again {waitPhrase(cooldown.waitSeconds)}.
        </p>
      )}
      {failed && (
        <p role="alert" className="text-xs text-semantic-critical">
          Couldn&rsquo;t load the demo — please try again.
        </p>
      )}
    </div>
  );
}

export function MyWorkEmptyState({
  hasProjects,
  hasConnectedExternalSource = false,
  reachableOnlyViaProgram = false,
}: Props) {
  const { isPathOff } = useCapabilities();
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const showConnectJira = !hasConnectedExternalSource;
  const navigate = useNavigate();
  const [showNewProject, setShowNewProject] = useState(false);
  // Which of the modal's two create actions is primary — set by whichever button
  // opened it, so a user who clicked "Import from a spreadsheet" is not asked to
  // pick the secondary button once the modal is up (#2710).
  const [importFirst, setImportFirst] = useState(false);
  // One hook call for all three flavors — the early returns below mean a
  // per-branch call would be conditional. The heading each flavor renders is
  // also the sentence the shell's persistent region speaks (ADR-0989), and a
  // flavor change (reconnecting, or the first project landing) rewrites it, so
  // the new state announces while a plain remount of the same flavor does not.
  useEmptyStateAnnouncement(
    offline
      ? "You're offline"
      : hasProjects
        ? "You're all caught up"
        : 'Welcome to TruePPM — let\u2019s get you started',
  );

  if (offline) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16 px-6 text-center">
        <InboxIcon aria-hidden="true" className="h-10 w-10 text-navy-700 dark:text-reversed" />
        <h2 className="text-base font-medium text-neutral-text-primary">You&rsquo;re offline</h2>
        <p className="max-w-md text-sm text-neutral-text-secondary">
          You&rsquo;re offline. Your work will appear here once you reconnect.
        </p>
        <ExploreDemoButton disabled />
        <LearnMoreLink />
      </div>
    );
  }

  if (!hasProjects) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16 px-6 text-center">
        <InboxIcon aria-hidden="true" className="h-10 w-10 text-navy-700 dark:text-reversed" />
        <h2 className="text-base font-medium text-neutral-text-primary">
          Welcome to TruePPM — let&rsquo;s get you started
        </h2>
        <p className="max-w-md text-sm text-neutral-text-secondary">
          This is My Work — your home for everything assigned to you across projects. Create your
          first project to start planning, or spin up a demo to see how it all fits together.
        </p>
        {/* Highest-intent evaluators are here to do real work — lead with create,
            keep the demo as the low-commitment secondary path (#2034). */}
        <Button
          variant="primary"
          size="lg"
          onClick={() => {
            setImportFirst(false);
            setShowNewProject(true);
          }}
        >
          Create your first project
        </Button>
        {/* An evaluator who already has a plan in a spreadsheet is the case the
            roadmap calls the "I cannot get my own data in" wall (#2710). Before
            this, the CSV/Excel wizard had exactly one mount site and it required a
            project that already existed — so the wall was still in front of the
            import. Offering it here creates the project and opens the wizard in
            one path. */}
        <Button
          variant="secondary"
          size="lg"
          onClick={() => {
            setImportFirst(true);
            setShowNewProject(true);
          }}
        >
          Import from a spreadsheet
        </Button>
        <ExploreDemoButton variant="secondary" />
        <div className="flex items-center gap-4">
          <BrowseProgramsLink />
          <LearnMoreLink />
        </div>
        {showNewProject && (
          <NewProjectModal
            importFirst={importFirst}
            onClose={() => setShowNewProject(false)}
            onCreated={(projectId, intent) => {
              setShowNewProject(false);
              void navigate(reachablePath(createdProjectDestination(projectId, intent), isPathOff));
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center gap-4 py-16 px-6 text-center">
      <InboxIcon aria-hidden="true" className="h-10 w-10 text-navy-700 dark:text-reversed" />
      <h2 className="text-base font-medium text-neutral-text-primary">
        You&rsquo;re all caught up
      </h2>
      <p className="max-w-md text-sm text-neutral-text-secondary">
        Nothing is assigned to you right now. When a teammate assigns you a task — or you create one
        — it&rsquo;ll show up here.
      </p>
      {reachableOnlyViaProgram && <BrowseProgramsLink />}
      {showConnectJira && <ConnectJiraNudge />}
      <LearnMoreLink />
    </div>
  );
}
