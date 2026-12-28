import { useFocusTrap } from '@/hooks/useFocusTrap';
import { appShortcutGroups } from '@/lib/shortcutRegistry';

interface Props {
  onClose: () => void;
}

export function KeyboardShortcutsModal({ onClose }: Props) {
  // Modal cheatsheet: contain Tab/Shift+Tab inside the dialog, focus the close
  // button on open, and close on Escape (WCAG 2.4.3 / 2.1.2).
  const trapRef = useFocusTrap<HTMLDivElement>(true, onClose);
  const groups = appShortcutGroups();

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
      className="fixed inset-0 z-50 flex items-center justify-center"
    >
      <div className="fixed inset-0 bg-neutral-overlay" aria-hidden="true" onClick={onClose} />
      <div
        ref={trapRef}
        tabIndex={-1}
        className="relative z-10 bg-neutral-surface border border-neutral-border rounded-card p-6 w-80 max-h-[85vh] overflow-y-auto flex flex-col gap-4 focus:outline-none"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-neutral-text-primary">Keyboard shortcuts</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            className="text-neutral-text-secondary hover:text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded-control"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M12.207 4.207a1 1 0 0 0-1.414-1.414L8 5.586 5.207 2.793a1 1 0 0 0-1.414 1.414L6.586 8l-2.793 2.793a1 1 0 1 0 1.414 1.414L8 10.414l2.793 2.793a1 1 0 0 0 1.414-1.414L9.414 8l2.793-2.793z" />
            </svg>
          </button>
        </div>
        <div className="flex flex-col gap-4">
          {groups.map((group) => (
            <section key={group.heading} className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-text-secondary">
                {group.heading}
              </h3>
              <dl className="flex flex-col gap-1.5">
                {group.shortcuts.map((shortcut) => (
                  <div
                    key={`${shortcut.keys.join()}-${shortcut.label}`}
                    className="flex items-center justify-between gap-4"
                  >
                    <dt className="text-sm text-neutral-text-primary">{shortcut.label}</dt>
                    <dd className="flex shrink-0 items-center gap-1">
                      {shortcut.keys.map((key) => (
                        <kbd
                          key={key}
                          className="tppm-mono rounded-chip border border-neutral-border px-1.5 py-0.5 text-xs text-neutral-text-secondary"
                        >
                          {key}
                        </kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          {/* The Schedule's cell-editing keys live only in BuildModeCheatsheet (#2058). */}
          <p className="border-t border-neutral-border pt-3 text-xs text-neutral-text-secondary">
            Schedule build mode has more editing keys. Press{' '}
            <kbd className="tppm-mono rounded-chip border border-neutral-border px-1 py-0.5 text-neutral-text-secondary">
              ?
            </kbd>{' '}
            there to see them all.
          </p>
        </div>
      </div>
    </div>
  );
}
