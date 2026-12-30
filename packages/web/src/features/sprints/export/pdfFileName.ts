/** `<kind>-<slug>-<yyyy-mm-dd>.pdf`, safe for any filesystem. */
export function exportPdfFileName(kind: string, name: string, isoDate: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || kind;
  return `${kind}-${slug}-${isoDate}.pdf`;
}
