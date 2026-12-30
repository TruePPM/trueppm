import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/api/client';
import { downloadBacklogCsv } from './exportBacklogCsv';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));

describe('downloadBacklogCsv', () => {
  afterEach(() => vi.restoreAllMocks());

  it('saves the server file under the project code', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({ data: new Blob(['Rank']) });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });

    await downloadBacklogCsv('p1', 'PLAT');

    expect(apiClient.get).toHaveBeenCalledWith('/projects/p1/product-backlog/export/', {
      responseType: 'blob',
      timeout: 0,
    });
    expect(names[0]).toMatch(/^backlog-PLAT-\d{4}-\d{2}-\d{2}\.csv$/);
  });
});
