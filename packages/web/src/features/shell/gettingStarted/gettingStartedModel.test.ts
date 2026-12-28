import { describe, expect, it } from 'vitest';

import {
  deriveChecklistItems,
  eligibleForChecklist,
  progressText,
  remainingCount,
  showChecklist,
  type GettingStartedFacts,
} from './gettingStartedModel';

const FACTS: GettingStartedFacts = {
  project_count: 1,
  teammate_invited: false,
  schedule_project_id: 'p1',
  schedule_has_items: false,
  schedule_has_dependencies: false,
  commitment_set: false,
};

describe('showChecklist — D16 audience gate (#3272) composed with T7 (#3134)', () => {
  // useIsWorkspaceAdmin() collapses the five workspace roles to true/false/null.
  // OWNER and ADMIN resolve to true; MEMBER, VIEWER and a contributor/guest to false.
  it.each([
    ['owner', true, true],
    ['admin', true, true],
    ['member', false, false],
    ['viewer', false, false],
    ['contributor', false, false],
  ] as const)('%s → %s', (_role, isWorkspaceAdmin, expected) => {
    expect(showChecklist({ isWorkspaceAdmin, dismissed: false, projectCount: 2 })).toBe(expected);
  });

  it('null (loading or field-absent /auth/me) never mounts — `=== true`, not `!== false`', () => {
    expect(showChecklist({ isWorkspaceAdmin: null, dismissed: false, projectCount: 2 })).toBe(
      false,
    );
    expect(eligibleForChecklist({ isWorkspaceAdmin: null, projectCount: 2 })).toBe(false);
  });

  it('never mounts at zero projects — the rail empty state owns that state (T7)', () => {
    expect(showChecklist({ isWorkspaceAdmin: true, dismissed: false, projectCount: 0 })).toBe(
      false,
    );
    // A non-admin at zero projects is also not shown the checklist; the rail empty
    // state's own predicate (no projects) is independent of the audience gate.
    expect(showChecklist({ isWorkspaceAdmin: false, dismissed: false, projectCount: 0 })).toBe(
      false,
    );
  });

  it('dismissal hides the panel but leaves the user eligible for the re-open row', () => {
    expect(showChecklist({ isWorkspaceAdmin: true, dismissed: true, projectCount: 1 })).toBe(false);
    expect(eligibleForChecklist({ isWorkspaceAdmin: true, projectCount: 1 })).toBe(true);
  });
});

describe('deriveChecklistItems', () => {
  it('is always four rows in a fixed order (G, D8)', () => {
    expect(deriveChecklistItems(FACTS).map((i) => i.key)).toEqual([
      'project',
      'invite',
      'schedule',
      'commitment',
    ]);
  });

  it('first appearance is a receipt: project done, 1 of 4', () => {
    const items = deriveChecklistItems(FACTS);
    expect(items[0]).toMatchObject({ state: 'done', status: 'Done' });
    expect(items[1]).toMatchObject({ state: 'not-started', status: null });
    expect(progressText(items)).toBe('1 of 4 done');
    expect(remainingCount(items)).toBe(3);
  });

  it('Build a schedule is partial (1 of 2) with items and no links, done with links', () => {
    const partial = deriveChecklistItems({ ...FACTS, schedule_has_items: true })[2];
    expect(partial).toMatchObject({ state: 'partial', status: '1 of 2' });
    const done = deriveChecklistItems({
      ...FACTS,
      schedule_has_items: true,
      schedule_has_dependencies: true,
      commitment_set: true,
    })[2];
    expect(done).toMatchObject({ state: 'done', status: 'Done' });
  });

  it('points Set a commitment at the dialog on the newest project', () => {
    const item = deriveChecklistItems(FACTS)[3];
    expect(item).toMatchObject({ key: 'commitment', state: 'not-started', status: null });
    expect(item.to).toBe('/projects/p1/overview?commitment=1');
    expect(deriveChecklistItems({ ...FACTS, commitment_set: true })[3].state).toBe('done');
  });

  it('points Build a schedule at the newest project and Invite at workspace members', () => {
    const items = deriveChecklistItems(FACTS);
    expect(items[2].to).toBe('/projects/p1/schedule');
    expect(items[1].to).toBe('/settings?invite=1#members');
  });

  it('3/3 is a completion state, not a disappearance (D5)', () => {
    const items = deriveChecklistItems({
      ...FACTS,
      teammate_invited: true,
      schedule_has_items: true,
      schedule_has_dependencies: true,
      commitment_set: true,
    });
    expect(items).toHaveLength(4);
    expect(remainingCount(items)).toBe(0);
    expect(progressText(items)).toBe('4 of 4 done');
  });
});
