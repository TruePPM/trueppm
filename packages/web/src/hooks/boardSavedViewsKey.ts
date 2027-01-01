/**
 * Cache key of a project's saved views, shared by the hook that reads the list and the
 * WebSocket handler that refreshes it. Kept apart from the hook so the socket, which every
 * project page loads, does not bring the Board's code with it.
 */
export const boardSavedViewsKey = (projectId: string | null | undefined) =>
  ['board-views', projectId] as const;
