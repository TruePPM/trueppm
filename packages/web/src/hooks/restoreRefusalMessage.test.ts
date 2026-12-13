/**
 * `restoreRefusalMessage` — the copy for a refused task restore (#3071).
 *
 * The point of the helper is that a 409 from `POST /tasks/:id/restore/` is *not*
 * retryable: the task's WBS position belongs to another live task until somebody moves
 * it. Both restore surfaces used to show "try again", which is advice that cannot work.
 * So these tests are as much about what the helper declines to claim as what it returns —
 * anything it cannot positively identify as that refusal must fall through to the
 * caller's generic copy rather than surfacing a half-understood server payload.
 */

import { describe, expect, it } from 'vitest';

import { linkRefusalMessage, restoreRefusalMessage } from './restoreRefusal';

/** Shaped so the real `axios.isAxiosError` recognizes it (it checks `isAxiosError`). */
function axiosError(status: number, data: unknown): unknown {
  return { isAxiosError: true, response: { status, data } };
}

describe('restoreRefusalMessage', () => {
  it('returns the server sentence for a wbs_path_occupied refusal', () => {
    const detail = 'WBS position 3 is now held by "Build". Move that task, then restore this one.';
    expect(restoreRefusalMessage(axiosError(409, { code: 'wbs_path_occupied', detail }))).toBe(
      detail,
    );
  });

  it('declines a 409 that is some other conflict', () => {
    expect(
      restoreRefusalMessage(axiosError(409, { code: 'shape_changed', detail: 'Shape moved.' })),
    ).toBeNull();
  });

  it('declines a non-409 status even with the right code', () => {
    expect(
      restoreRefusalMessage(axiosError(400, { code: 'wbs_path_occupied', detail: 'nope' })),
    ).toBeNull();
  });

  it('declines when detail is missing or not a string', () => {
    expect(restoreRefusalMessage(axiosError(409, { code: 'wbs_path_occupied' }))).toBeNull();
    expect(
      restoreRefusalMessage(axiosError(409, { code: 'wbs_path_occupied', detail: { a: 1 } })),
    ).toBeNull();
  });

  it('declines anything that is not an axios error', () => {
    expect(restoreRefusalMessage(new Error('offline'))).toBeNull();
    expect(restoreRefusalMessage(null)).toBeNull();
    expect(restoreRefusalMessage(undefined)).toBeNull();
  });
});

describe('linkRefusalMessage (#4841)', () => {
  const detail =
    '“Build” cannot become a summary task: it drives “Test” (SS) with a Start-to-Start link.';
  const body = (code: string) => ({ code, detail, blocking_dependencies: [] });

  it('returns the server sentence for a 400 summary_start_link', () => {
    expect(linkRefusalMessage(axiosError(400, body('summary_start_link')))).toBe(detail);
  });

  it('also covers summary_descendant_link', () => {
    expect(linkRefusalMessage(axiosError(400, body('summary_descendant_link')))).toBe(detail);
  });

  it('also covers unschedulable_change (#4828, #5046), which the same endpoints send', () => {
    expect(linkRefusalMessage(axiosError(400, body('unschedulable_change')))).toBe(detail);
    // `UnschedulableChange` (restore, delete) answers `{code, detail}` with no links list.
    expect(linkRefusalMessage(axiosError(400, { code: 'unschedulable_change', detail }))).toBe(
      detail,
    );
  });

  // `POST /tasks/` with a `parent_id` raises a DRF field error, so the wire body is
  // `{parent_id: [sentence], code}` with no `detail` (views.py `_resolve_parent_for_create`;
  // `code` is attached by `exception_handlers._attach_code`).
  it('reads the sentence from parent_id when a create under a parent is refused', () => {
    expect(
      linkRefusalMessage(axiosError(400, { parent_id: [detail], code: 'summary_start_link' })),
    ).toBe(detail);
    expect(
      linkRefusalMessage(axiosError(400, { parent_id: [detail], code: 'unschedulable_change' })),
    ).toBe(detail);
  });

  it('declines a parent_id refusal with another code or no usable sentence', () => {
    // Another create refusal on the same field: its sentence is the caller's to word.
    expect(
      linkRefusalMessage(
        axiosError(400, { parent_id: ['Phases group work.'], code: 'subtask_on_phase' }),
      ),
    ).toBeNull();
    expect(
      linkRefusalMessage(axiosError(400, { parent_id: [], code: 'summary_start_link' })),
    ).toBeNull();
    expect(
      linkRefusalMessage(axiosError(400, { parent_id: [{ a: 1 }], code: 'summary_start_link' })),
    ).toBeNull();
  });

  it('declines other codes, other statuses and non-axios errors', () => {
    expect(linkRefusalMessage(axiosError(400, body('something_else')))).toBeNull();
    expect(linkRefusalMessage(axiosError(409, body('summary_start_link')))).toBeNull();
    expect(linkRefusalMessage(new Error('x'))).toBeNull();
  });

  it('restoreRefusalMessage surfaces the restore 400 too', () => {
    expect(restoreRefusalMessage(axiosError(400, body('summary_start_link')))).toBe(detail);
  });
});
