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

/**
 * Lines in role-naming files whose 100 is not a role. Keyed by exact line text so the
 * rest of each file stays scanned.
 */
const NOT_A_ROLE: Record<string, string> = {
  "src/features/schedule/buildMode/bulkEdit/bulkEditSpec.ts: if (r.value === 100 && r.kind === 'updated' && !AUTO_STATUS_EXEMPT.has(t.status)) {":
    'percent complete',
  'src/features/settings/workspace/WorkspaceGeneralPage.tsx: const [mcHistoryRetentionCap, setMcHistoryRetentionCap] = useState(100);':
    'Monte Carlo history retention cap',
};

const SRC = join(process.cwd(), 'src');
const ORD = '(?:1|100|200|300|400)';
const NAME = '[A-Za-z_.?]*[Rr]ole[A-Za-z_]*';
/** The ordinals both ladders share. */
const TIER = '(?:100|300|400)';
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

/**
 * Shapes that name no role on the line itself: option lists, state seeds and setter
 * calls. Only meaningful in a file that deals in roles (see `dealsInRoles`), since
 * `useState(100)` elsewhere is just a number.
 */
export const ROLE_FILE_LITERAL = new RegExp(
  [
    `\\bvalue\\s*:\\s*${TIER}\\b`,
    `\\buseState(?:<[^()]*>)?\\(\\s*${TIER}\\b`,
    `\\bset[A-Za-z_]*Role[A-Za-z_]*\\(\\s*${TIER}\\b`,
    `\\.value\\s*(?:===|!==|==|!=)\\s*${TIER}\\b`,
  ].join('|'),
);

/** Names a role anywhere, which includes importing either ladder module. */
function dealsInRoles(source: string): boolean {
  return /role/i.test(source);
}

/** Line numbers and text of every raw ordinal in one file's source. */
export function findRawRoleLiterals(source: string): string[] {
  const roleFile = dealsInRoles(source);
  return source.split('\n').flatMap((line, i) => {
    if (/^\s*(\*|\/\/)/.test(line)) return [];
    const hit = RAW_ROLE_LITERAL.test(line) || (roleFile && ROLE_FILE_LITERAL.test(line));
    return hit ? [`${i + 1}: ${line.trim()}`] : [];
  });
}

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
  // Whole-tree scan: about 0.4 s locally and several times that on a slow CI
  // runner, so it gets the same headroom as the other tree walk (#5643).
  it('no source file outside the allowlist spells a role ordinal', { timeout: 30_000 }, () => {
    const hits: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(process.cwd(), file);
      if (rel in ALLOWLIST) continue;
      for (const hit of findRawRoleLiterals(readFileSync(file, 'utf8'))) {
        const text = hit.slice(hit.indexOf(' ') + 1);
        if (!(`${rel}: ${text}` in NOT_A_ROLE)) hits.push(`${rel}:${hit}`);
      }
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

  it.each([
    "{ value: 100, label: 'Member' },",
    'const [inviteRole, setInviteRole] = useState(100);',
    'const [tier, setTier] = useState<number>(400);',
    'setInviteRole(300);',
    'const MEMBER_ONLY = OPTIONS.filter((o) => o.value === 100);',
  ])('negative control: catches `%s` in a file that names a role', (line) => {
    const inRoleFile = `import { X } from '@/lib/workspaceRoles';\n${line}`;
    expect(findRawRoleLiterals(inRoleFile)).toEqual([`2: ${line}`]);
    expect(findRawRoleLiterals(line.replace(/role/gi, 'kind'))).toEqual([]);
  });
});
