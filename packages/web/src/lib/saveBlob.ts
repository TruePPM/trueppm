/**
 * Save a fetched file under `filename`, for a download that needs the session: a plain
 * anchor `href` would reach the endpoint unauthenticated.
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Deferred: some browsers start the download after click() returns, and a URL
  // revoked in the same tick saves nothing.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
