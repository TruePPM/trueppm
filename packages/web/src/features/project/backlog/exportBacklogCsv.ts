import { apiClient } from '@/api/client';
import { localTodayIso } from '@/lib/localDate';

/**
 * Download the whole product backlog as CSV (#1102). The server builds the file
 * (every story in rank order, not just the loaded page, with the formula guard),
 * so this only saves it. Fetched as a blob through the API client because a plain
 * anchor href would arrive unauthenticated.
 */
export async function downloadBacklogCsv(projectId: string, code?: string | null): Promise<void> {
  const res = await apiClient.get<Blob>(`/projects/${projectId}/product-backlog/export/`, {
    responseType: 'blob',
    timeout: 0,
  });
  const url = URL.createObjectURL(res.data);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `backlog-${code?.trim() || projectId}-${localTodayIso()}.csv`;
  // Attached before the click: Firefox ignores a click on a detached anchor.
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
