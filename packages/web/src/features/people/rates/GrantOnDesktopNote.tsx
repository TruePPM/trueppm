import { useState } from 'react';
import { Button } from '@/components/Button';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { GRANTS_PATH } from '../peoplePath';

/** Phone only: granting needs the full table, so the phone hands over a link instead. */
export function GrantOnDesktopNote() {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  const url = `${window.location.origin}${GRANTS_PATH}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setResult('copied');
    } catch {
      // Clipboard access can be refused, or absent over plain http.
      setResult('failed');
    }
  };
  return (
    <section
      aria-label="Granting Rate editor"
      className="flex flex-col items-start gap-2 rounded-lg border border-p1-hairline p-3"
    >
      <p className="m-0 text-sm font-medium text-p1-text-1">
        Granting Rate editor is on desktop People › Grants.
      </p>
      <p className="m-0 text-sm text-p1-text-2">
        It’s an admin task that needs the full grant table.
      </p>
      <Button variant="secondary" className={PAGE_BUTTON} onClick={() => void copy()}>
        Copy link
      </Button>
      <p role="status" className="m-0 break-all text-sm text-p1-text-2 empty:hidden">
        {result === 'copied' ? 'Link copied.' : result === 'failed' ? `Copy this link: ${url}` : ''}
      </p>
    </section>
  );
}
