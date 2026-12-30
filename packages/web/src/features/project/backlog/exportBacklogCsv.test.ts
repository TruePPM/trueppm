import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadBacklogCsv } from './exportBacklogCsv';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get } }));

describe('downloadBacklogCsv', () => {
  afterEach(() => vi.restoreAllMocks());

  it('saves the server file under the project code', async () => {
    get.mockResolvedValue({ data: new Blob(['Rank']) });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });

    await downloadBacklogCsv('p1', 'PLAT');

    expect(get).toHaveBeenCalledWith('/projects/p1/product-backlog/export/', {
      responseType: 'blob',
      timeout: 0,
    });
    expect(names[0]).toMatch(/^backlog-PLAT-\d{4}-\d{2}-\d{2}\.csv$/);
  });
});
