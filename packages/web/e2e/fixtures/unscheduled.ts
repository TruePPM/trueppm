import type { Page } from '@playwright/test';

/** `GET /projects/{id}/unscheduled/`, the body the Schedule's strip renders. */
export interface UnscheduledAnswer {
  counts: Record<
    'placeable' | 'unlinked' | 'unlinked_with_resources' | 'backlog' | 'targeted',
    number
  >;
  placeable: {
    id: string;
    predecessor_id: string;
    dep_type: string;
    lag: number;
    predecessor_count: number;
    start: string | null;
    finish: string | null;
  }[];
  unlinked_ids: string[];
  successor_only_ids: string[];
  targeted: Record<string, string[]>;
  cycle: string[] | null;
  _provenance: {
    engine_version: string;
    plan_version: number;
    computed_at: string | null;
    stale: boolean;
    computable: boolean;
  };
}

/**
 * An answer with the counts its lists imply. The server decides which task is in which
 * list, so a spec states the lists rather than having them worked out from task rows.
 */
export function unscheduledAnswer(
  lists: Partial<Omit<UnscheduledAnswer, 'counts'>> & { backlog?: number } = {},
): UnscheduledAnswer {
  const { backlog = 0, ...rest } = lists;
  const body = {
    placeable: [],
    unlinked_ids: [],
    successor_only_ids: [],
    targeted: {},
    cycle: null,
    _provenance: {
      engine_version: '0.5.0',
      plan_version: 41,
      computed_at: '2026-04-01T09:38:00Z',
      stale: false,
      computable: true,
    },
    ...rest,
  };
  return {
    counts: {
      placeable: body.placeable.length,
      unlinked: body.unlinked_ids.length,
      unlinked_with_resources: 0,
      backlog,
      targeted: Object.values(body.targeted).flat().length,
    },
    ...body,
  };
}

/** Serves `answer()` on every read, so a spec can change it after a write. */
export async function setupUnscheduled(
  page: Page,
  answer: () => UnscheduledAnswer = unscheduledAnswer,
): Promise<void> {
  await page.route(/\/api\/v1\/projects\/[^/]+\/unscheduled\/$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(answer()),
    }),
  );
}
