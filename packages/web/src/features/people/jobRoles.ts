/** The job roles already in use: trimmed, deduplicated, alphabetical; blanks left out. */
export function jobRolesInUse(people: ReadonlyArray<{ job_role: string }>): string[] {
  const roles = new Set(people.map((p) => p.job_role.trim()).filter(Boolean));
  return [...roles].sort((a, b) => a.localeCompare(b));
}
