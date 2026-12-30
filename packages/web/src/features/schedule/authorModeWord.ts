/**
 * The word for the editing mode (#3260). Before commit a structural edit authors
 * the plan; after commit it amends a plan people agreed to, so every surface that
 * names the mode says so.
 *
 * Strict equality against 'active': `lifecycle` is absent on a response cached
 * before #3129, and an unknown lifecycle must not claim the plan is committed.
 */
export type AuthorModeWord = 'Author' | 'Amend';

export function authorModeWord(lifecycle: string | null | undefined): AuthorModeWord {
  return lifecycle === 'active' ? 'Amend' : 'Author';
}

/** `authorModeWord` for a project that may not have loaded yet. */
export function projectModeWord(
  project: { lifecycle?: string | null } | undefined,
): AuthorModeWord {
  return authorModeWord(project?.lifecycle);
}
