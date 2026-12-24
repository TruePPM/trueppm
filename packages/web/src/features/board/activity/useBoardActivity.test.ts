import { createElement, type ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FILTERS,
  EVENT_META,
  useBoardActivity,
  effectiveSprintId,
  sinceFor,
  type BoardEventType,
} from './useBoardActivity';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get } }));

const NOW = Date.parse('2026-06-22T00:00:00.000Z');

describe('sinceFor', () => {
  it('returns undefined for "any time"', () => {
    expect(sinceFor('any', NOW)).toBeUndefined();
  });

  it('computes the lower bound for relative ranges', () => {
    expect(sinceFor('24h', NOW)).toBe('2026-06-21T00:00:00.000Z');
    expect(sinceFor('7d', NOW)).toBe('2026-06-15T00:00:00.000Z');
    expect(sinceFor('30d', NOW)).toBe('2026-05-23T00:00:00.000Z');
  });
});

describe('effectiveSprintId', () => {
  it('sends the sprint id only when scope is "sprint" and an id is present', () => {
    expect(effectiveSprintId('sprint', 's-1')).toBe('s-1');
  });
  it('sends nothing when scope is "board"', () => {
    expect(effectiveSprintId('board', 's-1')).toBeUndefined();
  });
  it('sends nothing when no sprint id is available even in sprint scope', () => {
    expect(effectiveSprintId('sprint', null)).toBeUndefined();
    expect(effectiveSprintId('sprint', undefined)).toBeUndefined();
  });
});

describe('EVENT_META', () => {
  it('has a verb, icon, and semantic tint for every event type', () => {
    const types: BoardEventType[] = [
      'task_created',
      'task_updated',
      'task_deleted',
      'entered_sprint',
      'exited_sprint',
      'moved_sprint',
      'comment_added',
    ];
    for (const t of types) {
      expect(EVENT_META[t].verb).toBeTruthy();
      expect(EVENT_META[t].icon).toBeTruthy();
      expect(EVENT_META[t].tint).toMatch(/^text-/);
    }
  });
});

describe('useBoardActivity destination status (#1277)', () => {
  it.each([
    ['cards', 'REVIEW'],
    ['all', undefined],
  ] as const)('under type group %s sends to_status=%s', async (typeGroup, expected) => {
    get.mockReset().mockResolvedValue({ data: { results: [], next_until: null } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(
      () => useBoardActivity('p1', { ...DEFAULT_FILTERS, typeGroup, toStatus: 'REVIEW' }),
      { wrapper },
    );
    await waitFor(() => expect(get).toHaveBeenCalled());
    const [, config] = get.mock.calls[0] as [string, { params: Record<string, string> }];
    expect(config.params.to_status).toBe(expected);
  });
});
