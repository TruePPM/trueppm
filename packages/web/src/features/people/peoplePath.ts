/** The shell v2 People destination (#4761); the rail's People item points here. */
export const PEOPLE_PATH = '/people';
/** The Rates tab: where a missing rate is fixed. */
export const RATES_PATH = `${PEOPLE_PATH}?view=rates`;
/** The Grants tab: who may set rates without being a workspace admin. */
export const GRANTS_PATH = `${PEOPLE_PATH}?view=grants`;
/** "What if we hire one more", opened from Capacity. Its inputs live in the query. */
export const WHAT_IF_PATH = `${PEOPLE_PATH}/what-if`;


/**
 * One person's Directory record. With `shell_v2` off, `/people` redirects to
 * `/resources` and drops the query, so the flag-off link goes there directly.
 */
export function directoryPersonPath(resourceId: string, shellV2: boolean): string {
  const person = `person=${encodeURIComponent(resourceId)}`;
  return shellV2 ? `${PEOPLE_PATH}?view=directory&${person}` : `/resources?${person}`;
}

/**
 * The Rates tab at one person. A deactivated person is listed only with
 * "Show deactivated" on, so the link asks for it.
 */
export function ratesPersonPath(resourceId: string, deactivated = false): string {
  const base = `${RATES_PATH}&person=${encodeURIComponent(resourceId)}`;
  return deactivated ? `${base}&deactivated=1` : base;
}
