/**
 * The ⌘K settings-section items (ADR-0606). Sections come from the same nav
 * builders that feed each settings rail, so a label, keyword or anchor cannot
 * drift between the two surfaces.
 */
import { ME_SETTINGS_LINKS } from '@/features/me/MeSettingsSubNav';
import { buildProgramSettingsNav } from '@/features/settings/programSettingsNav';
import { buildProjectSettingsNav } from '@/features/settings/projectSettingsNav';
import { READ_ONLY_BADGE } from '@/features/settings/readOnlyBadge';
import type { SettingsNavGroup, SettingsNavItem } from '@/features/settings/SettingsShell';
import { buildWorkspaceNavGroups } from '@/features/settings/workspace/workspaceNav';
import type { CommandItem } from './commandItems';

/** The project or program in context, with the rail its caller would be shown. */
export interface EntitySettings {
  scope: 'project' | 'program';
  id: string;
  name: string;
  /** The entity's settings route, without the section hash. */
  path: string;
  /** Already role- and methodology-gated: only sections the caller can open. */
  navGroups: SettingsNavGroup[];
}

const SCOPE_LABEL = { project: 'Project', program: 'Program' } as const;

function sectionItem(
  id: string,
  section: Pick<SettingsNavItem, 'label' | 'keywords' | 'readOnly'>,
  detail: string,
  run: () => void,
): CommandItem {
  return {
    id,
    label: section.label,
    group: 'settings',
    tag: 'Settings',
    detail,
    keywords: section.keywords,
    badge: section.readOnly ? READ_ONLY_BADGE : undefined,
    run,
  };
}

/**
 * Settings sections, in-context entity first so Enter on a name the workspace
 * also uses ("Working calendar") opens the one for where the user is (#2322).
 * Every row names its scope in `detail`; an in-context row's detail carries the
 * entity name, so it is not searched. Workspace sections are admin-gated as a
 * whole; personal sections are ungated.
 */
export function buildSettingsSections(
  isWorkspaceAdmin: boolean,
  entity: EntitySettings | null,
  go: (path: string) => () => void,
): CommandItem[] {
  const items: CommandItem[] = [];
  if (entity) {
    const detail = `${SCOPE_LABEL[entity.scope]} · ${entity.name}`;
    for (const section of entity.navGroups.flatMap((g) => g.items)) {
      items.push({
        ...sectionItem(
          `settings:${entity.scope}:${entity.id}:${section.id}`,
          section,
          detail,
          go(`${entity.path}#${section.id}`),
        ),
        detailNotSearched: true,
      });
    }
  }
  if (isWorkspaceAdmin) {
    for (const section of buildWorkspaceNavGroups({ linked: true }).flatMap((g) => g.items)) {
      if (section.id === 'trash' || !section.to) continue; // trash → cold jump
      items.push(sectionItem(`settings:ws:${section.id}`, section, 'Workspace', go(section.to)));
    }
  }
  for (const link of ME_SETTINGS_LINKS) {
    items.push(sectionItem(`settings:me:${link.to}`, link, 'Personal', go(link.to)));
  }
  return items;
}

/** Short queries match nearly every section, which would make the hint constant. */
const HINT_MIN_QUERY = 3;

/**
 * The scopes whose settings `query` names but which are not indexed from here
 * (`indexed` is the scope of the page in context, or null off both). The palette
 * says so per scope rather than silently offering only a same-named workspace
 * section, or nothing (#2322). Quiet when the indexed scope answers the query.
 */
export function unlistedEntitySettings(
  query: string,
  indexed: EntitySettings['scope'] | null,
): EntitySettings['scope'][] {
  const q = query.trim().toLowerCase();
  if (q.length < HINT_MIN_QUERY) return [];
  const answers = (groups: SettingsNavGroup[]) =>
    groups
      .flatMap((g) => g.items)
      .some((s) => `${s.label} ${s.keywords ?? ''}`.toLowerCase().includes(q));
  const scopes = {
    project: answers(buildProjectSettingsNav({ showTeamTab: true, iterationSingular: 'Sprint' })),
    program: answers(buildProgramSettingsNav()),
  };
  if (indexed && scopes[indexed]) return [];
  return (['project', 'program'] as const).filter((s) => s !== indexed && scopes[s]);
}
