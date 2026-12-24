import { fmtUtcMedium } from '@/lib/formatUtcDate';
import type { Expense } from './useExpenses';

export const CATEGORIES: readonly { id: string; label: string }[] = [
  { id: 'rental', label: 'Rental' },
  { id: 'cloud', label: 'Cloud' },
  { id: 'license', label: 'License' },
  { id: 'agent_tokens', label: 'Agent tokens' },
  { id: 'travel', label: 'Travel' },
  { id: 'other', label: 'Other' },
];

export const CADENCES: readonly { id: string; label: string; each: string }[] = [
  { id: 'weekly', label: 'Every week', each: 'each week' },
  { id: 'monthly', label: 'Every month', each: 'each month' },
  { id: 'quarterly', label: 'Every quarter', each: 'each quarter' },
];

/** A category's word, or the server's own value for one added after this client shipped. */
export function categoryLabel(category: string): string {
  return CATEGORIES.find((c) => c.id === category)?.label ?? category;
}

/** "Mar 1, 2027", or "Every month, Jan 1, 2027 to Dec 31, 2027". */
export function expenseWhen(e: Pick<Expense, 'kind' | 'date' | 'start' | 'end' | 'cadence'>) {
  if (e.kind === 'one_time') return e.date ? fmtUtcMedium(e.date) : '';
  const every = CADENCES.find((c) => c.id === e.cadence)?.label ?? e.cadence;
  return e.start && e.end ? `${every}, ${fmtUtcMedium(e.start)} to ${fmtUtcMedium(e.end)}` : every;
}
