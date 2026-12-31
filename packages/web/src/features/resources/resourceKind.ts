/**
 * The resource kind and its non-human profile: which fields apply to which kind, and
 * the wire body for them. The server owns every rule and verdict; this mapping only
 * decides which inputs to draw and which keys to send, so it must not send a key the
 * server refuses for a kind (`field_not_for_kind`).
 */
import type { NonHumanKind } from '@/components/page2/NonHumanTile';
import type { ResourceKind, UsageCeilingUnit } from '@/api/types';

export const RESOURCE_KINDS: ReadonlyArray<{ value: ResourceKind; label: string }> = [
  { value: 'person', label: 'Person' },
  { value: 'ai_agent', label: 'AI agent' },
  { value: 'machine', label: 'Machine' },
  { value: 'crew', label: 'Crew' },
];

export function kindLabel(kind: ResourceKind): string {
  return RESOURCE_KINDS.find((k) => k.value === kind)?.label ?? 'Person';
}

const TILE: Record<Exclude<ResourceKind, 'person'>, NonHumanKind> = {
  ai_agent: 'bot',
  machine: 'cpu',
  crew: 'hard-hat',
};

/** The tile glyph for a kind, or null for a person (who gets an avatar). */
export function tileKind(kind: ResourceKind | undefined): NonHumanKind | null {
  return kind && kind !== 'person' ? TILE[kind] : null;
}

/** "Planner bot (AI agent)"; a person's name is returned unchanged. */
export function nameWithKind(name: string, kind: ResourceKind | undefined): string {
  return kind && tileKind(kind) ? `${name} (${kindLabel(kind)})` : name;
}

/**
 * A non-human's `max_units` in words: it counts tasks held at once, so a percent or an
 * hours figure built from it would describe it as a person.
 */
export function tasksAtOnce(units: number): string {
  return `${taskCount(units)} at once`;
}

/** "1 task", "0.5 tasks": a count of tasks, to at most two decimals. */
export function taskCount(units: number): string {
  const n = Math.round(units * 100) / 100;
  return `${n} ${n === 1 ? 'task' : 'tasks'}`;
}

/**
 * A day's load in the unit its resource is planned in. The API reports every load as
 * hours, and a working day of them is one task held at once on a non-human.
 */
export function loadAmount(
  hours: number,
  hoursPerDay: number,
  kind: ResourceKind | undefined,
): string {
  if (!tileKind(kind)) return `${hours.toFixed(1)}h`;
  return taskCount(hoursPerDay > 0 ? hours / hoursPerDay : 0);
}

export type ProfileField =
  | 'throughput'
  | 'concurrency'
  | 'review_hours_per_day'
  | 'review_minutes_per_unit'
  | 'reviewer'
  | 'usage_ceiling'
  | 'agent';

const SHARED: ProfileField[] = [
  'throughput',
  'concurrency',
  'review_hours_per_day',
  'review_minutes_per_unit',
  'reviewer',
];

export const FIELDS_BY_KIND: Record<ResourceKind, ReadonlyArray<ProfileField>> = {
  person: [],
  ai_agent: [...SHARED, 'usage_ceiling', 'agent'],
  machine: [...SHARED, 'usage_ceiling'],
  crew: SHARED,
};

/** Form state: every input as typed. Empty string means "not set". */
export interface ProfileValues {
  throughput: string;
  concurrency: string;
  review_hours_per_day: string;
  review_minutes_per_unit: string;
  reviewer: string;
  usage_ceiling: string;
  usage_ceiling_unit: UsageCeilingUnit | '';
  agent: string;
}

export const EMPTY_PROFILE: ProfileValues = {
  throughput: '',
  concurrency: '1',
  review_hours_per_day: '',
  review_minutes_per_unit: '',
  reviewer: '',
  usage_ceiling: '',
  usage_ceiling_unit: '',
  agent: '',
};

export type ProfileBody = Record<string, string | number | null>;

/**
 * The profile keys for a write. `baseline` is what the form was loaded with: on an
 * edit only changed fields are sent, so a `reviewer` or `agent` the caller was not
 * shown (key omitted, form blank) is never overwritten with null. On a create there
 * is no baseline and an empty field is simply left out.
 */
export function profileBody(
  kind: ResourceKind,
  values: ProfileValues,
  baseline?: ProfileValues,
): ProfileBody {
  const body: ProfileBody = {};
  const fields = FIELDS_BY_KIND[kind];
  const put = (key: keyof ProfileValues, toWire: (v: string) => string | number) => {
    const value = values[key].trim();
    if (baseline ? value === baseline[key].trim() : value === '') return;
    body[key] = value === '' ? null : toWire(value);
  };
  const asIs = (v: string) => v;
  if (fields.includes('throughput')) put('throughput', asIs);
  if (fields.includes('concurrency')) put('concurrency', Number);
  if (fields.includes('review_hours_per_day')) put('review_hours_per_day', asIs);
  if (fields.includes('review_minutes_per_unit')) put('review_minutes_per_unit', asIs);
  if (fields.includes('reviewer')) put('reviewer', asIs);
  if (fields.includes('agent')) put('agent', asIs);
  if (fields.includes('usage_ceiling')) {
    put('usage_ceiling', Number);
    put('usage_ceiling_unit', asIs);
    // The pair is validated together; send both whenever either changed.
    if ('usage_ceiling' in body || 'usage_ceiling_unit' in body) {
      body.usage_ceiling = values.usage_ceiling.trim() ? Number(values.usage_ceiling) : null;
      body.usage_ceiling_unit = values.usage_ceiling_unit || null;
    }
  }
  return body;
}

/** Field-keyed messages from a 400; `code` sits beside them and is not a field. */
export function fieldErrors(data: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data || typeof data !== 'object') return out;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (key === 'code') continue;
    const message: unknown = Array.isArray(value) ? value[0] : value;
    if (typeof message === 'string') out[key] = message;
  }
  return out;
}
