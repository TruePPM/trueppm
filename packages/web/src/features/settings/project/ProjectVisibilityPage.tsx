import { useCallback, useEffect, useRef, useState } from 'react';
import { SettingsPageTitle, FieldRow } from '../SettingsShell';
import { FieldHelp } from '@/components/FieldHelp';
import { InheritableToggleField } from '../components/InheritableToggleField';
import { useDirtyForm } from '../hooks/useDirtyForm';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject, type SurfaceVisibility } from '@/hooks/useProject';
import { useUpdateProject } from '@/hooks/useProjectMutations';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { ROLE_ADMIN } from '@/lib/roles';

type SurfaceField = 'show_reporting' | 'show_time_tracking' | 'show_baselines' | 'show_monte_carlo';

interface SurfaceRow {
  field: SurfaceField;
  key: keyof SurfaceVisibility;
  label: string;
  hint: string;
  ariaLabel: string;
  helpBody: string;
  docHref: string;
  /** Copy for when the server reports that nothing reads this surface. */
  unread?: { hint: string; helpBody: string; reason: string; docHref: string };
}

/**
 * The four toggleable leaf surfaces (ADR-0193, issue 956), in display order. Each
 * `field` is the project column (`null` = inherit the methodology default); `key`
 * indexes the server-computed `inherited_surface_visibility` object for the
 * provenance label. Copy explains what turning the surface OFF does — and that the
 * data stays computed and URL-reachable (ADR-0041 hide-only), so an ADMIN reads the
 * toggle as "hide the chrome", never "delete the capability".
 *
 * Whether a row is editable is **not** decided here. The server says which surfaces
 * any client acts on (`surface_consumers`, #3400), and a surface it reports as unread
 * renders inert with `NOT_ENFORCED_NOTE`, because a save that is accepted and changes
 * nothing is the failure this product exists to remove. `unread` holds the copy a
 * surface shows in that state; `hint` and `helpBody` are what it says once wired.
 *
 * Time tracking is the one unread surface today (#3376). ADR-0193 §5 deferred its
 * gate "until a web time-entry surface ships"; those surfaces then shipped and every
 * one of them is user-scoped and cross-project, so a per-project boolean has nothing
 * to gate.
 */
const SURFACES: readonly SurfaceRow[] = [
  {
    field: 'show_reporting',
    key: 'reporting',
    label: 'Reports',
    hint: 'Show the Reports view for this project. Turning it off hides the Reports tab; the reporting data is still computed and the page stays reachable by direct link.',
    ariaLabel: 'Show the Reports surface',
    helpBody:
      'The Reports view for this project. Turning it off only hides the Reports tab — the reporting data is still computed, and the page stays reachable by direct link (hide-only).',
    docHref: 'administration/project-settings',
  },
  {
    field: 'show_time_tracking',
    key: 'time_tracking',
    label: 'Time tracking',
    hint: 'Show the time-tracking surface for this project. Turning it off hides that surface; logged time is kept and stays available via the API.',
    ariaLabel: 'Show the Time tracking surface',
    helpBody:
      'The time-tracking surface for this project. Turning it off hides that surface; logged time is kept and stays available via the API.',
    docHref: 'administration/project-settings/#surfaces',
    unread: {
      hint: 'Stored, but nothing reads it — every time-logging surface in TruePPM is personal and spans all your projects, so there is no per-project time surface for this to hide.',
      helpBody:
        'Time logging in TruePPM is personal and cross-project: the top-bar timer, Quick log, My Work and your timesheet each cover every project you are on, and none of them is per-project chrome that a project setting could hide. So this toggle saves a value that nothing reads. It is shown inert rather than removed because the column, the API field and the methodology default are all still live — only the consequence is missing.',
      reason:
        'Time logging in TruePPM is personal and spans every project you are on, so there is no per-project time surface for it to hide. No issue is open to build one.',
      docHref: 'administration/project-settings/#time-tracking-is-stored-but-not-read',
    },
  },
  {
    field: 'show_baselines',
    key: 'baselines',
    label: 'Baselines',
    hint: 'Show the baseline-vs-current comparison in the task drawer. Turning it off hides that section; captured baselines are kept and stay reachable.',
    ariaLabel: 'Show the Baselines surface',
    helpBody:
      'The baseline-vs-current comparison in the task drawer. Turning it off hides that section; captured baselines are kept and stay reachable.',
    docHref: 'features/baselines',
  },
  {
    field: 'show_monte_carlo',
    key: 'monte_carlo',
    label: 'Monte-Carlo forecast',
    hint: 'Show the probabilistic finish-date forecast on the Schedule. Turning it off hides the forecast bar; the simulation still runs and its results stay available via the API.',
    ariaLabel: 'Show the Monte-Carlo forecast surface',
    helpBody:
      'The probabilistic finish-date forecast on the Schedule. Turning it off hides the forecast bar; the simulation still runs and its results stay available via the API.',
    docHref: 'features/monte-carlo',
  },
];

/**
 * The note on every surface the server reports as unread. It states the effect of the
 * stored value, not of toggling it: a project may already have saved `false`, where
 * "turning this off would hide nothing" is the wrong tense. No "yet" either, which
 * would promise a roadmap item.
 */
const NOT_ENFORCED_NOTE =
  'Not enforced — no surface reads this setting, so its value has no effect either way.';

type SurfaceState = Record<SurfaceField, boolean | null>;

/** The all-inherit blank state used before the project detail loads. */
const BLANK: SurfaceState = {
  show_reporting: null,
  show_time_tracking: null,
  show_baselines: null,
  show_monte_carlo: null,
};

/** " Time tracking is stored but read by nothing, and says so." or an empty string. */
function unreadSentence(labels: string[]): string {
  if (labels.length === 0) return '';
  const [are, say] = labels.length === 1 ? ['is', 'says'] : ['are', 'say'];
  return ` ${labels.join(' and ')} ${are} stored but read by nothing, and ${say} so.`;
}

/**
 * Project > Surface visibility settings section (ADR-0193, issue 956).
 *
 * Four independent tri-state toggles — each `null` (inherit the methodology
 * default), `true` (force-show), or `false` (hide). They seed from
 * `effective_methodology` (the server resolves the default) but override
 * independently. Hide-only (ADR-0041): a hidden surface keeps its endpoint and
 * data; only the chrome is suppressed.
 *
 * State commits through the shared project PATCH via `useDirtyForm`. Writes are
 * Admin+ (the server auto-403s these fields for lower roles); the render-gate just
 * spares a doomed save and shows the inherited provenance read-only below ADMIN.
 */
export function ProjectVisibilityPage() {
  const projectId = useProjectId();
  const { data: project } = useProject(projectId);
  const updateProject = useUpdateProject(projectId);
  const { role } = useCurrentUserRole(projectId);

  const [values, setValues] = useState<SurfaceState>(BLANK);
  const [initialValues, setInitialValues] = useState<SurfaceState>(BLANK);
  const seededProjectIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!project || seededProjectIdRef.current === project.id) return;
    seededProjectIdRef.current = project.id;
    const seeded: SurfaceState = {
      show_reporting: project.show_reporting ?? null,
      show_time_tracking: project.show_time_tracking ?? null,
      show_baselines: project.show_baselines ?? null,
      show_monte_carlo: project.show_monte_carlo ?? null,
    };
    setValues(seeded);
    setInitialValues(seeded);
  }, [project]);

  const setField = useCallback((field: SurfaceField, next: boolean | null) => {
    setValues((prev) => ({ ...prev, [field]: next }));
  }, []);

  const handleSave = useCallback(async () => {
    await updateProject.mutateAsync(values);
    setInitialValues(values);
  }, [updateProject, values]);

  const handleReset = useCallback(() => {
    setValues(initialValues);
  }, [initialValues]);

  useDirtyForm({ values, initialValues, onSave: handleSave, onReset: handleReset, apiReady: !!project });

  // Admin+ may edit; reads are open. Gate pessimistically while the role loads
  // (mirrors ProjectAttachmentsPage's gate, ADR-0133).
  const canEdit = role !== null && role >= ROLE_ADMIN;

  // Only an explicit `false` makes a row inert. An API older than this bundle omits
  // the map, and claiming a wired toggle does nothing would be the worse mistake.
  const isUnread = (key: keyof SurfaceVisibility) => project?.surface_consumers?.[key] === false;
  const unreadLabels = SURFACES.filter((s) => isUnread(s.key)).map((s) => s.label);

  return (
    <div>
      <SettingsPageTitle
        title="Surface visibility"
        // The unread surfaces are named here because "each inherits a default" is a
        // capability claim their rows would contradict three lines below (#3376).
        subtitle={`Turn optional surfaces on or off for this project. Each inherits a sensible default from the project's methodology unless you override it.${unreadSentence(unreadLabels)} Hiding a surface only removes its chrome — the data stays computed and reachable by direct link.`}
      />

      <div className="px-6 pb-8 max-w-[720px]">
        {SURFACES.map((s) => {
          const unread = isUnread(s.key);
          const copy = (unread && s.unread) || s;
          return (
            <FieldRow
              key={s.field}
              label={s.label}
              hint={copy.hint}
              // Unconditional ⓘ: this page has no ReadOnlyFieldset, so the trigger is
              // never inside a disabled fieldset and stays reachable for read-only
              // viewers (matches ProgramRollupPage; the read-only-reachable pattern
              // deferred from #2266 MR3).
              help={<FieldHelp label={s.label} body={copy.helpBody} docHref={copy.docHref} />}
            >
              <InheritableToggleField
                value={values[s.field]}
                onChange={(next) => setField(s.field, next)}
                inherited={project?.inherited_surface_visibility?.[s.key] ?? true}
                inheritFromLabel="the methodology default"
                scopeNoun="project"
                onLabel="Shown"
                offLabel="Hidden"
                ariaLabel={s.ariaLabel}
                canEdit={canEdit}
                notEnforced={
                  unread
                    ? [NOT_ENFORCED_NOTE, s.unread?.reason].filter(Boolean).join(' ')
                    : undefined
                }
              />
            </FieldRow>
          );
        })}
      </div>
    </div>
  );
}
