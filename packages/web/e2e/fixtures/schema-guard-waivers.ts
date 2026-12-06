/**
 * The drift ledger: every operation whose e2e mocks still disagree with
 * `docs/api/openapi.json`, and the reason each one is still served (#3440).
 *
 * Read this as a ledger, not as an exemption list. Each entry is one place a
 * mock and the published schema still disagree; `schema-guard.ts` fails the spec
 * on every operation and pair NOT listed here.
 *
 * Be honest about what a waiver buys. Like `--update-baseline` on the docs gate,
 * it cannot stop a wrong answer — a wrong entry here gets today's outcome. What
 * it removes is the **silence**: before this file existed, a mock the server
 * could never produce generated no signal anywhere in the pipeline.
 *
 * ## Shape
 *
 *   'GET /api/v1/thing/': {
 *     reason: 'why, and the issue that removes it',
 *     allow: ['results[].field:type', '<root>:unknown-property'],
 *   }
 *
 * · The key is `METHOD /api/v1/path/{template}/` exactly as the schema spells
 *   it — that is what the guard resolves a request URL to.
 * · Each `allow` entry is `<property path>:<rule>`, and waives only that pair.
 *   Array indices collapse to `[]`, so one line covers every row of a list. The
 *   guard prints the exact line to add when it fails, so an entry is never
 *   guesswork.
 * · `'*'` waives the whole operation. It is allowed but unused: every entry
 *   here names its pairs. It exists for a response reached only on a
 *   race-dependent path, where a measured list of pairs could be incomplete and
 *   red a spec nobody touched. It costs enforcement on every other property of
 *   the operation, so prefer the property-level form, where you know the line
 *   you mean.
 * · Every reason names the issue that removes it. A waiver with no issue is a
 *   bug waiting to be re-found, and `scripts/check-e2e-schema-guard.sh` rejects
 *   one. That script also ratchets the entry count: it may shrink — and when it
 *   does, the budget must be lowered in the same MR — never grow.
 *
 * ## The clusters, and which side is wrong
 *
 * Each was verified against the Django source; the cluster says which artifact to
 * change, which is the part a bare "mismatch" cannot tell you. The letters are
 * stable, so a closed cluster ((a), (b), (c), (d), (f), (g)) leaves a gap.
 *
 * **(e) #5161 — user ids are integers.** `created_by`, `lead`, `user` and
 * friends are `AutoField` integer PKs; many fixtures still send strings.
 */
export interface SchemaGuardWaiver {
  /** Why this drift is still served, and the issue whose closure removes it. */
  reason: string;
  /**
   * `<property path>:<rule>` pairs this waiver covers — nothing else is waived.
   * `'*'` waives the whole operation; see the file header for when that is the
   * right call and when it is not.
   */
  allow: string[];
}

export const SCHEMA_GUARD_WAIVERS: Readonly<Record<string, SchemaGuardWaiver>> = {
  // ---------------------------------------------------------------------------
  // (e) #5161 - user ids are integers server-side, strings in fixtures - 31 operations
  // ---------------------------------------------------------------------------
  'PATCH /api/v1/teams/{team_pk}/members/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'user:type',
      'user_detail.id:type',
    ],
  },
  'GET /api/v1/agent-actions/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].principal:type',
    ],
  },
  'GET /api/v1/me/notifications/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].recipient:type',
    ],
  },
  'GET /api/v1/programs/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].created_by:type',
      'results[].lead:type',
      'results[].lead_detail.id:type',
    ],
  },
  'GET /api/v1/programs/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
      'lead:type',
      'lead_detail.id:type',
    ],
  },
  'GET /api/v1/programs/{program_pk}/backlog-items/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].created_by:type',
    ],
  },
  'GET /api/v1/programs/{program_pk}/ceremonies/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].created_by:type',
    ],
  },
  'GET /api/v1/programs/{program_pk}/members/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      '[].user:type',
      '[].user_detail.id:type',
    ],
  },
  'GET /api/v1/projects/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'lead:type',
      'lead_detail.id:type',
    ],
  },
  'GET /api/v1/projects/{project_pk}/members/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      '[].user:type',
      '[].user_detail.id:type',
    ],
  },
  'GET /api/v1/projects/{project_pk}/mention-groups/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      '[].members[].id:type',
    ],
  },
  'GET /api/v1/projects/{project_pk}/risks/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].owner:type',
    ],
  },
  'GET /api/v1/teams/{team_pk}/members/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'results[].user:type',
      'results[].user_detail.id:type',
    ],
  },
  'PATCH /api/v1/me/notifications/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'recipient:type',
    ],
  },
  'PATCH /api/v1/programs/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
      'lead_detail.id:type',
    ],
  },
  'PATCH /api/v1/programs/{program_pk}/backlog-items/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
    ],
  },
  'PATCH /api/v1/programs/{program_pk}/ceremonies/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
    ],
  },
  'PATCH /api/v1/projects/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'lead:type',
      'lead_detail.id:type',
    ],
  },
  'PATCH /api/v1/projects/{project_pk}/members/{id}/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'user:type',
      'user_detail.id:type',
    ],
  },
  'POST /api/v1/me/notifications/{id}/snooze/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'recipient:type',
    ],
  },
  'POST /api/v1/programs/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
    ],
  },
  'POST /api/v1/programs/load-sample/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'program.created_by:type',
    ],
  },
  'POST /api/v1/programs/{id}/close/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'closed_by:type',
      'created_by:type',
    ],
  },
  'POST /api/v1/programs/{id}/transfer-sponsorship/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
    ],
  },
  'POST /api/v1/programs/{program_pk}/backlog-items/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
    ],
  },
  'POST /api/v1/programs/{program_pk}/ceremonies/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'created_by:type',
    ],
  },
  'POST /api/v1/programs/{program_pk}/members/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'user:type',
      'user_detail.id:type',
    ],
  },
  'POST /api/v1/projects/{id}/archive/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'archived_by:type',
    ],
  },
  'POST /api/v1/projects/{project_pk}/members/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'user:type',
      'user_detail.id:type',
    ],
  },
  'POST /api/v1/velocity-suggestions/{id}/accept/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'accepted_by:type',
    ],
  },
  'POST /api/v1/velocity-suggestions/{id}/dismiss/': {
    reason:
      '#5161: user ids are integer AutoField PKs server-side; these fixtures still send ' +
      'strings.',
    allow: [
      'dismissed_by:type',
    ],
  },
};
