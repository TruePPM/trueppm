import { useMutation } from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { isRateLimited, retryAfterSeconds, waitPhrase } from '@/lib/rateLimit';

/**
 * Redacted schedule export for an engine bug report (#4689, #5197).
 *
 * `GET /projects/{id}/schedule/bug-report-export/` is JWT-authenticated and returns the
 * engine input as a JSON attachment, so it is fetched through the axios client as a blob
 * and saved client-side; a plain anchor href would reach the endpoint unauthenticated.
 * The relative path avoids double-prefixing the `/api/v1` baseURL.
 */

/** Used when the Content-Disposition header is absent or not readable by the browser. */
export function fallbackBugReportFilename(projectId: string): string {
  return `trueppm-schedule-${projectId.slice(0, 8)}.json`;
}

/** The `filename="…"` the server names, or null. Only a plain basename is trusted. */
export function filenameFromDisposition(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const m = /filename="?([^";]+)"?/i.exec(header);
  const name = m?.[1]?.trim();
  return name && !/[\\/]/.test(name) ? name : null;
}

/** Seconds from a `Retry-After` header on a 503 (delta-seconds only), or null. */
function busyRetryAfter(err: unknown): number | null {
  if (!axios.isAxiosError(err)) return null;
  const raw: unknown = err.response?.headers?.['retry-after'];
  const n = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 3600) : null;
}

/**
 * User-facing copy for a failed export. Names the cause and, where the server gave one,
 * the wait — the user's next action is "wait, then try again", so the wait is the message.
 */
export function bugReportExportErrorText(err: unknown): string {
  if (isRateLimited(err)) {
    return `You have exported too many times. Try again ${waitPhrase(retryAfterSeconds(err))}.`;
  }
  const status = axios.isAxiosError(err) ? err.response?.status : undefined;
  if (status === 503) {
    return `The scheduling engine is busy. Try again ${waitPhrase(busyRetryAfter(err))}.`;
  }
  if (status === 403) {
    return 'Exporting a schedule requires the Scheduler role or above on this project.';
  }
  if (status === 400) {
    return "This project's schedule input is invalid, so it cannot be exported. Fix the schedule and try again.";
  }
  return 'The export failed. Check your connection and try again.';
}

export function useBugReportExport(projectId: string) {
  return useMutation({
    mutationFn: async (): Promise<string> => {
      const res = await apiClient.get<Blob>(`/projects/${projectId}/schedule/bug-report-export/`, {
        responseType: 'blob',
      });
      const filename =
        filenameFromDisposition(res.headers?.['content-disposition']) ??
        fallbackBugReportFilename(projectId);
      const url = URL.createObjectURL(res.data);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      return filename;
    },
  });
}
