/** The shell v2 People destination (#4761); the rail's People item points here. */
export const PEOPLE_PATH = '/people';
/** The Rates tab: where a missing rate is fixed. */
export const RATES_PATH = `${PEOPLE_PATH}?view=rates`;
/** The Grants tab: who may set rates without being a workspace admin. */
export const GRANTS_PATH = `${PEOPLE_PATH}?view=grants`;
/** "What if we hire one more", opened from Capacity. Its inputs live in the query. */
export const WHAT_IF_PATH = `${PEOPLE_PATH}/what-if`;
