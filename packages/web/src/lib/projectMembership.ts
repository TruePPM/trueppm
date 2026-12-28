import type { Project } from '@/types';

/**
 * Whether the caller holds a membership on `project` — false only for a
 * WORKSPACE-visible row they can see but not open (`myRole === null`, ADR-1434).
 *
 * `undefined` (a list shape or fixture that does not carry the role) reads as a
 * member, because every row `GET /projects/` returned before ADR-1434 was one.
 */
export function isMemberProject(project: Pick<Project, 'myRole'>): boolean {
  return project.myRole !== null;
}

/**
 * Whether the caller can open `program`'s pages. False for a WORKSPACE program they are
 * not in (`my_role: null`): it is listed, but its pages refuse a non-member (ADR-1740).
 *
 * `undefined` reads as a member, as in {@link isMemberProject}.
 */
export function isMemberProgram(program: { my_role?: number | null }): boolean {
  return program.my_role !== null;
}
