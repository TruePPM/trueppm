/**
 * Shared notification filter definitions (ADR-0216 §4, issue 1558).
 *
 * The desktop slide-out (`NotificationPanel`) and the mobile route
 * (`NotificationListPage`) previously each declared their own `FILTERS` array,
 * which drifted. This is the single source of truth for BOTH the read-state
 * tabs (All / Unread / Archived / Snoozed) and the orthogonal category selector
 * (All / Mentions / Tasks / Signals / Project), plus the friendly empty-state
 * copy shown when a given (filter, category) combination has no rows.
 */

import type { ReactNode } from 'react';
import { CelebrationIcon, FolderIcon, InboxIcon } from '@/components/Icons';

/** Read-state axis — mutually exclusive; drives which server list view loads. */
export type NotificationFilter = 'all' | 'unread' | 'archived' | 'snoozed';

/** Category axis — orthogonal to read-state; maps to the `?category=` filter. */
export type NotificationCategory = 'all' | 'mentions' | 'tasks' | 'signals' | 'project';

/** What the Inbox page shows on arrival; the intent prefetch reads the same pair. */
export const INBOX_DEFAULT_FILTER: NotificationFilter = 'unread';
export const INBOX_DEFAULT_CATEGORY: NotificationCategory = 'all';

export const READ_STATE_FILTERS: { value: NotificationFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
  { value: 'archived', label: 'Archived' },
  { value: 'snoozed', label: 'Snoozed' },
];

export const CATEGORY_FILTERS: { value: NotificationCategory; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'mentions', label: 'Mentions' },
  { value: 'tasks', label: 'Tasks' },
  { value: 'signals', label: 'Signals' },
  { value: 'project', label: 'Project' },
];

/** Plain-noun label per category, used to compose category-scoped empty copy. */
const CATEGORY_EMPTY_NOUN: Record<Exclude<NotificationCategory, 'all'>, string> = {
  mentions: 'mentions',
  tasks: 'task updates',
  signals: 'schedule signals',
  project: 'project updates',
};

export interface EmptyCopy {
  /** Decorative house SVG, never an emoji (rule 242); aria-hidden at the call site. */
  icon: ReactNode;
  title: string;
  body: string;
}

/**
 * Friendly empty-state copy for a (read-state, category) combination.
 *
 * Read-state takes precedence: `snoozed` and `archived` have their own copy
 * regardless of category. For `all`/`unread`, a non-`all` category yields
 * category-scoped copy; the `all` category covers mentions, tasks, signals and
 * projects, so its copy names "notifications" rather than mentions alone.
 */
export function notificationEmptyCopy(
  filter: NotificationFilter,
  category: NotificationCategory,
): EmptyCopy {
  if (filter === 'snoozed') {
    return {
      icon: <InboxIcon className="h-7 w-7" aria-hidden="true" />,
      title: 'Nothing snoozed',
      body: 'Notifications you snooze wait here until their time comes back around.',
    };
  }
  if (filter === 'archived') {
    return {
      icon: <FolderIcon className="h-7 w-7" aria-hidden="true" />,
      title: 'Nothing archived yet',
      body: 'Archived notifications will collect here.',
    };
  }
  if (category !== 'all') {
    const noun = CATEGORY_EMPTY_NOUN[category];
    return {
      icon: <CelebrationIcon className="h-7 w-7" aria-hidden="true" />,
      title: "You're all caught up",
      body:
        filter === 'unread'
          ? `No unread ${noun} right now.`
          : `No ${noun} to show yet.`,
    };
  }
  if (filter === 'unread') {
    return {
      icon: <CelebrationIcon className="h-7 w-7" aria-hidden="true" />,
      title: "You're all caught up",
      body: 'No unread notifications right now.',
    };
  }
  return {
    icon: <CelebrationIcon className="h-7 w-7" aria-hidden="true" />,
    title: "You're all caught up",
    body: 'New activity from your projects and mentions shows up here.',
  };
}
