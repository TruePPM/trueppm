/**
 * The "Include diagnostics" step of the report-a-bug dialog (#2398, ADR-1767).
 *
 * Shown to the install operator only, because the bundle describes the whole instance.
 * Nothing is requested until the button is pressed; that one read goes to this instance's
 * own API. Reviewing, copying and saving make no request at all, and nothing adds the
 * bundle to the report: the operator attaches the saved file by hand.
 */
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { isDemoReadOnlyRefusal } from '@/lib/demoReadOnly';
import { saveBlob } from '@/lib/saveBlob';

// not a placeholder (rule 122 scope): disabled only while the diagnostics read is pending
const BUTTON =
  'h-9 rounded-control border border-neutral-border px-3 text-xs font-medium ' +
  'text-neutral-text-primary hover:bg-neutral-surface-raised focus:outline-none ' +
  'focus:ring-2 focus:ring-brand-primary disabled:opacity-60';

/** Module-level, so its identity is stable and it runs on mount only. */
function focusOnMount(el: HTMLElement | null) {
  el?.focus();
}

export function FeedbackDiagnostics() {
  const [notice, setNotice] = useState('');
  const bundle = useMutation({
    // One string is shown, copied and saved, so what was reviewed is what is written.
    mutationFn: async (): Promise<string> => {
      // The demo refuses this read; the reason is shown here, so the global
      // "that change wasn't saved" toast is turned off.
      const res = await apiClient.get<unknown>('/health/diagnostics/', {
        demoRefusalHandled: true,
      });
      return JSON.stringify(res.data, null, 2);
    },
  });
  const text = bundle.data;
  // A demo refusal cannot be retried or worked around, so the server's reason is shown.
  const demoDetail = isDemoReadOnlyRefusal(bundle.error)
    ? (bundle.error.response?.data as { detail?: string }).detail
    : undefined;

  function save(contents: string) {
    const day = new Date().toISOString().slice(0, 10);
    const name = `trueppm-diagnostics-${day}.json`;
    saveBlob(new Blob([contents], { type: 'application/json' }), name);
    setNotice(`Saved ${name}. Attach it to your report yourself.`);
  }

  async function copy(contents: string) {
    try {
      await navigator.clipboard.writeText(contents);
      setNotice('Copied.');
    } catch {
      setNotice('Could not copy. Select the text above instead.');
    }
  }

  return (
    <section
      aria-labelledby="feedback-diagnostics-title"
      className="mt-4 border-t border-neutral-border pt-3"
    >
      <h3
        id="feedback-diagnostics-title"
        className="text-xs font-semibold text-neutral-text-primary"
      >
        Diagnostics (optional)
      </h3>
      <p className="mt-1 text-xs text-neutral-text-secondary">
        A file about this install: versions, record counts, queue state and recent error types. It
        holds no names, addresses or work content. You see all of it before you save it, and it is
        never sent from here.
      </p>

      {text === undefined ? (
        <button
          type="button"
          onClick={() => bundle.mutate()}
          disabled={bundle.isPending}
          className={`mt-2 ${BUTTON}`}
        >
          {bundle.isPending ? 'Collecting diagnostics…' : 'Include diagnostics'}
        </button>
      ) : (
        <>
          <label className="sr-only" htmlFor="feedback-diagnostics-text">
            Diagnostics file contents
          </label>
          <textarea
            id="feedback-diagnostics-text"
            readOnly
            // The button that was pressed is gone; focus moves to what replaced it.
            ref={focusOnMount}
            value={text}
            rows={10}
            className="tppm-mono mt-2 w-full rounded-control border border-neutral-border
              bg-neutral-surface-sunken p-2 text-xs text-neutral-text-primary
              focus:outline-none focus:ring-2 focus:ring-brand-primary"
          />
          <div className="mt-2 flex items-center gap-2">
            <button type="button" onClick={() => save(text)} className={BUTTON}>
              Save file
            </button>
            <button type="button" onClick={() => void copy(text)} className={BUTTON}>
              Copy
            </button>
          </div>
        </>
      )}
      {bundle.isError && (
        <p role="alert" className="mt-2 text-xs text-semantic-critical">
          {demoDetail ??
            'Could not collect diagnostics. Try again, or run manage.py diagnostics dump on the server.'}
        </p>
      )}
      <p role="status" className="mt-2 text-xs text-neutral-text-secondary empty:hidden">
        {notice}
      </p>
    </section>
  );
}
