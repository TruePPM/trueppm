import { describe, it, expect } from 'vitest';
import { AxiosError, type AxiosResponse } from 'axios';
import {
  isClientRejection,
  extractValidationMessage,
  extractFieldErrors,
  extractFormLevelMessage,
  formatDrfErrorSummary,
} from './apiError';

function axios4xx(status: number, data: unknown): AxiosError {
  const err = new AxiosError('Request failed with status code ' + status);
  err.response = { status, data } as AxiosResponse;
  return err;
}

describe('isClientRejection', () => {
  it('is true for a 400 validation rejection', () => {
    expect(isClientRejection(axios4xx(400, { entry_date: ['nope'] }))).toBe(true);
  });

  it('is true across the whole 4xx range (403, 404, 409)', () => {
    expect(isClientRejection(axios4xx(403, {}))).toBe(true);
    expect(isClientRejection(axios4xx(404, {}))).toBe(true);
    expect(isClientRejection(axios4xx(409, {}))).toBe(true);
  });

  it('is false for a 5xx server error — replaying it may still succeed', () => {
    expect(isClientRejection(axios4xx(500, {}))).toBe(false);
    expect(isClientRejection(axios4xx(503, {}))).toBe(false);
  });

  it('is false for a network error (no response) — that is an offline/pending write', () => {
    expect(isClientRejection(new AxiosError('Network Error'))).toBe(false);
  });

  it('is false for a plain non-axios error', () => {
    expect(isClientRejection(new Error('Signed out'))).toBe(false);
    expect(isClientRejection('boom')).toBe(false);
    expect(isClientRejection(null)).toBe(false);
  });
});

describe('extractValidationMessage', () => {
  it('reads a DRF field error list (first message)', () => {
    const err = axios4xx(400, { minutes: ['Ensure this value is greater than 0.'] });
    expect(extractValidationMessage(err, 'fallback')).toBe(
      'Ensure this value is greater than 0.',
    );
  });

  it('reads a non_field_errors validation message', () => {
    const err = axios4xx(400, {
      non_field_errors: ['Time cannot be logged against a phase.'],
    });
    expect(extractValidationMessage(err, 'fallback')).toBe(
      'Time cannot be logged against a phase.',
    );
  });

  it('prefers detail over field errors', () => {
    const err = axios4xx(400, { detail: 'Entry date cannot be in the future.', minutes: ['x'] });
    expect(extractValidationMessage(err, 'fallback')).toBe('Entry date cannot be in the future.');
  });

  it('reads a bare string body', () => {
    expect(extractValidationMessage(axios4xx(400, 'Rejected.'), 'fallback')).toBe('Rejected.');
  });

  it('falls back when the body shape is unrecognized or the error is not axios', () => {
    expect(extractValidationMessage(axios4xx(400, {}), 'fallback')).toBe('fallback');
    expect(extractValidationMessage(new Error('x'), 'fallback')).toBe('fallback');
  });

  // #3325 — DRF nests per-item and per-subfield errors; the flat cases above are
  // the regression control that the unwrapping did not change for `string[]`.
  it('reads a ListField per-item error and states which item (1-based)', () => {
    const err = axios4xx(400, { hidden_views: { '0': ['Not a valid string.'] } });
    expect(extractValidationMessage(err, 'fallback')).toBe('Item 1: Not a valid string.');
  });

  it('reads a nested serializer subfield error and names the subfield', () => {
    const err = axios4xx(400, { calendar: { overlays: ['Unknown role.'] } });
    expect(extractValidationMessage(err, 'fallback')).toBe('overlays: Unknown role.');
  });

  it('reads a many=True list error, skipping the empty objects of the valid items', () => {
    const err = axios4xx(400, { tasks: [{}, { name: ['This field is required.'] }] });
    expect(extractValidationMessage(err, 'fallback')).toBe(
      'Item 2 → name: This field is required.',
    );
  });

  it('still prefers detail over a nested field error', () => {
    const err = axios4xx(400, {
      detail: 'Denied.',
      hidden_views: { '0': ['Not a valid string.'] },
    });
    expect(extractValidationMessage(err, 'fallback')).toBe('Denied.');
  });

  it('falls back when a nested body carries no message at all', () => {
    expect(extractValidationMessage(axios4xx(400, { tasks: [{}, {}] }), 'fallback')).toBe(
      'fallback',
    );
    expect(extractValidationMessage(axios4xx(400, { calendar: { overlays: [] } }), 'fallback')).toBe(
      'fallback',
    );
  });
});

describe('extractFieldErrors', () => {
  it('maps each field to its first message and skips form-level keys', () => {
    const err = axios4xx(400, {
      non_field_errors: ['form level'],
      detail: 'nope',
      host: ['Could not connect.'],
      port: ['Must be 1–65535.', 'secondary'],
    });
    expect(extractFieldErrors(err)).toEqual({
      host: 'Could not connect.',
      port: 'Must be 1–65535.',
    });
  });

  // #3325 — the map collapses to the top-level field so the form can find the
  // input to highlight; the position rides in the message instead.
  it('collapses a nested rejection to its top-level field, keeping the position in the message', () => {
    expect(extractFieldErrors(axios4xx(400, { hidden_views: { '0': ['Not a valid string.'] } }))).toEqual(
      { hidden_views: 'Item 1: Not a valid string.' },
    );
    expect(extractFieldErrors(axios4xx(400, { calendar: { overlays: ['Unknown role.'] } }))).toEqual(
      { calendar: 'overlays: Unknown role.' },
    );
    expect(
      extractFieldErrors(axios4xx(400, { tasks: [{}, { name: ['This field is required.'] }] })),
    ).toEqual({ tasks: 'Item 2 → name: This field is required.' });
  });

  it('omits a field whose nested value carries no message', () => {
    expect(extractFieldErrors(axios4xx(400, { tasks: [{}, {}], host: ['Could not connect.'] }))).toEqual(
      { host: 'Could not connect.' },
    );
  });

  it('returns an empty map for a network error, non-axios error, or list body', () => {
    expect(extractFieldErrors(new AxiosError('Network Error'))).toEqual({});
    expect(extractFieldErrors(new Error('x'))).toEqual({});
    expect(extractFieldErrors(axios4xx(400, ['not', 'an', 'object']))).toEqual({});
  });
});

describe('extractFormLevelMessage', () => {
  it('prefers detail, then non_field_errors', () => {
    expect(extractFormLevelMessage(axios4xx(400, { detail: 'Denied.', host: ['x'] }))).toBe(
      'Denied.',
    );
    expect(extractFormLevelMessage(axios4xx(400, { non_field_errors: ['Conflict.'] }))).toBe(
      'Conflict.',
    );
  });

  it('is null when only field errors, an opaque body, or a non-axios error is present', () => {
    expect(extractFormLevelMessage(axios4xx(400, { host: ['x'] }))).toBeNull();
    expect(extractFormLevelMessage(new Error('x'))).toBeNull();
  });
});

describe('formatDrfErrorSummary', () => {
  it('returns the detail string', () => {
    expect(formatDrfErrorSummary(axios4xx(403, { detail: 'No.' }), 'fb')).toBe('No.');
  });
  it('joins field messages', () => {
    expect(
      formatDrfErrorSummary(axios4xx(400, { a: ['x', 'y'], b: 'z' }), 'fb'),
    ).toBe('a: x, y. b: z');
  });
  it('falls back for an HTML string body instead of enumerating characters', () => {
    expect(formatDrfErrorSummary(axios4xx(502, '<html><body>502 Bad Gateway</body></html>'), 'fb')).toBe('fb');
  });
  it('does not enumerate an array body', () => {
    const err = axios4xx(400, ['a', 'b']);
    expect(formatDrfErrorSummary(err, 'fb')).toBe(err.message);
  });
  it('uses the error message for a non-axios error, else the fallback', () => {
    expect(formatDrfErrorSummary(new Error('Boom'), 'fb')).toBe('Boom');
    expect(formatDrfErrorSummary(new Error(''), 'fb')).toBe('fb');
  });
});

describe('refusal code beside field errors (#2550)', () => {
  const body = { status: 'Phase status is rolled up.', code: 'phase_status_rollup_locked' };
  const err = axios4xx(400, body);

  it('is not read as a field error or repeated in the summary', () => {
    expect(extractFieldErrors(err)).toEqual({ status: 'Phase status is rolled up.' });
    expect(formatDrfErrorSummary(err, 'f')).toBe('status: Phase status is rolled up.');
  });
});
