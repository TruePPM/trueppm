/**
 * No raw role ordinal outside the two role modules (#2493).
 *
 * The project ladder (`lib/roles.ts`) and the workspace ladder (`lib/workspaceRoles.ts`)
 * share the ordinals 100 / 300 / 400 and are plain numbers, so a comparison written
 * against a literal type-checks whichever ladder the author meant. A literal
 * `= 400; // WorkspaceRole.OWNER ordinal` redeclared in a page is how that drifts.
 * This scans every non-test source file for a role-named value compared with, or
 * assigned, a ladder ordinal.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

/** Files allowed to spell an ordinal. One reason each. */
const ALLOWLIST: Record<string, string> = {
  'src/lib/roles.ts': 'the project role ladder itself',
  'src/lib/workspaceRoles.ts': 'the workspace role ladder itself',
  'src/api/types.ts': 'wire type unions (`WorkspaceInviteRoleValue = 100 | 300`) mirror the schema',
};

const SRC = join(process.cwd(), 'src');
const ORD = '(?:1|100|200|300|400)';
const NAME = '[A-Za-z_.?]*[Rr]ole[A-Za-z_]*';
const OP = '(?:>=|<=|===|!==|==|!=|<|>)';

/** A role-named value compared with, or assigned / defaulted to, a ladder ordinal. */
export const RAW_ROLE_LITERAL = new RegExp(
  [
    `${NAME}\\s*${OP}\\s*${ORD}\\b`,
    `\\b${ORD}\\s*${OP}\\s*${NAME}`,
    `${NAME}\\s*[:=]\\s*${ORD}\\b(?!\\s*[|&])`,
  ].join('|'),
  'i',
);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'test') walk(p, out);
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe('role ordinals come from lib/roles.ts or lib/workspaceRoles.ts', () => {
  it('no source file outside the allowlist spells a role ordinal', () => {
    const hits: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(process.cwd(), file);
      if (rel in ALLOWLIST) continue;
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*(\*|\/\/)/.test(line)) return;
          if (RAW_ROLE_LITERAL.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it('negative control: the pattern catches the shapes it exists for', () => {
    for (const line of [
      'const WORKSPACE_OWNER_ROLE = 400;',
      'if (user.workspace_role >= 300) {',
      'return membership.role === 100;',
      "return { key, email: '', role: 100 };",
      '400 <= member.roleValue',
    ]) {
      expect(RAW_ROLE_LITERAL.test(line), line).toBe(true);
    }
    for (const line of [
      'if (role >= ROLE_ADMIN) {',
      'role: WORKSPACE_MEMBER_ROLE,',
      'const timeout = 300;',
    ]) {
      expect(RAW_ROLE_LITERAL.test(line), line).toBe(false);
    }
  });
});
