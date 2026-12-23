import { SearchIcon } from '@/components/Icons';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';

/**
 * The v1 Schedule's way into the ⌘K palette (#3895). The v1 shell's only opener
 * lives in the expanded sidebar, which the Schedule loses on a phone (the rail is
 * a closed drawer) and at the 64px collapsed rail, so callers render this only
 * then. Shell v2 keeps an opener in its top bar at every width and needs none.
 */
export function ScheduleSearchButton({ touch = false }: { touch?: boolean }) {
  const openPalette = useCommandPaletteStore((s) => s.setOpen);
  const label = 'Search tasks, people, epics, projects and settings';
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="dialog"
      title={label}
      onClick={() => openPalette(true)}
      className={`inline-flex shrink-0 items-center justify-center rounded-control border border-neutral-border
        text-neutral-text-secondary hover:border-brand-primary hover:text-brand-primary
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary
        ${touch ? 'h-11 w-11' : 'h-7 w-7'}`}
    >
      <SearchIcon className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}
