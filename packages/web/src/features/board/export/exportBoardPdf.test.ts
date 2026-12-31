import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { exportBoardPdf, boardPdfFileName } from './exportBoardPdf';

// html-to-image + jspdf are dynamically imported by the helper; mock both.
// Spies are declared via vi.hoisted so the hoisted vi.mock factories can close
// over them (a plain const would be in the temporal dead zone at mock time).
const {
  toPng,
  addImage,
  addPage,
  save,
  autoPrint,
  output,
  text,
  setFontSize,
  setTextColor,
  setLanguage,
  setProperties,
} = vi.hoisted(() => ({
  toPng: vi.fn(),
  addImage: vi.fn(),
  addPage: vi.fn(),
  save: vi.fn(),
  autoPrint: vi.fn(),
  output: vi.fn(),
  // The selectable text layer (issue 1687) exercises these; real jsPDF exposes them.
  text: vi.fn(),
  setFontSize: vi.fn(),
  setTextColor: vi.fn(),
  setLanguage: vi.fn(),
  setProperties: vi.fn(),
}));
vi.mock('html-to-image', () => ({ toPng }));
vi.mock('jspdf', () => ({
  // A class so `new jsPDF()` constructs; methods delegate to the hoisted spies.
  jsPDF: class {
    addImage = addImage;
    addPage = addPage;
    save = save;
    autoPrint = autoPrint;
    output = output;
    text = text;
    setFontSize = setFontSize;
    setTextColor = setTextColor;
    setLanguage = setLanguage;
    setProperties = setProperties;
    // A4 landscape in points.
    internal = { pageSize: { getWidth: () => 841.89, getHeight: () => 595.28 } };
  },
}));

/**
 * Stub `Image` so setting `.src` resolves `loadImage` deterministically with a
 * controllable bitmap size (jsdom never fires onload for data URLs).
 */
function stubImage(width: number, height: number) {
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width = width;
    height = height;
    set src(_v: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal('Image', MockImage);
}

beforeEach(() => {
  toPng.mockReset().mockResolvedValue('data:image/png;base64,abc');
  addImage.mockClear();
  addPage.mockClear();
  save.mockClear();
  text.mockClear();
  setFontSize.mockClear();
  setTextColor.mockClear();
  setLanguage.mockClear();
  setProperties.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('exportBoardPdf destination (#1971)', () => {
  it('download (default) saves and never prints', async () => {
    stubImage(800, 400);
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    await exportBoardPdf(document.createElement('div'), { fileName: 'b.pdf' });
    expect(save).toHaveBeenCalledWith('b.pdf');
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('print embeds autoPrint, dispatches the blob to the shared iframe helper, and does not save', async () => {
    stubImage(800, 400);
    autoPrint.mockClear();
    output.mockClear().mockReturnValue(new Blob(['pdf']));
    const createObjectURL = vi.fn(() => 'blob:print');
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    await exportBoardPdf(document.createElement('div'), {
      fileName: 'b.pdf',
      destination: 'print',
    });
    expect(save).not.toHaveBeenCalled();
    expect(autoPrint).toHaveBeenCalledTimes(1);
    // autoPrint must run before the blob is read so the bytes carry the OpenAction.
    expect(autoPrint.mock.invocationCallOrder[0]).toBeLessThan(output.mock.invocationCallOrder[0]);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const iframe = document.querySelector('iframe[aria-hidden="true"]');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('blob:print');
    iframe?.remove();
  });

  it('print in a blob-less environment neither saves nor throws', async () => {
    stubImage(800, 400);
    output.mockClear().mockImplementation(() => {
      throw new Error('no blob');
    });
    await expect(
      exportBoardPdf(document.createElement('div'), { fileName: 'b.pdf', destination: 'print' }),
    ).resolves.toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });
});

describe('exportBoardPdf', () => {
  it('rasterizes once and emits a single page when the bitmap fits one page', async () => {
    // scale = pageW/width = 841.89/800; pageImgH = pageH/scale ≈ 565 → height 400 fits.
    stubImage(800, 400);
    const node = document.createElement('div');

    await exportBoardPdf(node, { fileName: 'board-apollo-2026-06-21.pdf' });

    expect(toPng).toHaveBeenCalledWith(node, { pixelRatio: 2 });
    expect(addImage).toHaveBeenCalledTimes(1);
    expect(addPage).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith('board-apollo-2026-06-21.pdf');
  });

  it('slices a tall bitmap into multiple pages', async () => {
    // height 2000 ≫ pageImgH (~565) → expect ⌈2000/565⌉-1 = 3 addPage calls.
    stubImage(800, 2000);
    // Provide a working 2D context + canvas so the slicing loop runs (jsdom's
    // canvas returns null otherwise, which would hit the single-page fallback).
    const fakeCtx = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => fakeCtx,
          toDataURL: () => 'data:image/png;base64,slice',
        } as unknown as HTMLCanvasElement;
      }
      return realCreate(tag);
    });

    const node = realCreate('div');
    await exportBoardPdf(node, { fileName: 'board-tall.pdf' });

    expect(addPage).toHaveBeenCalledTimes(3);
    expect(addImage).toHaveBeenCalledTimes(4);
    expect(save).toHaveBeenCalledWith('board-tall.pdf');
  });
});

describe('exportBoardPdf — selectable text layer (issue 1687)', () => {
  function stubRect(el: HTMLElement, box: [number, number, number, number]) {
    const [left, top, width, height] = box;
    el.getBoundingClientRect = () =>
      ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
  }

  it('sets document metadata and stamps invisible card/column text over the raster', async () => {
    stubImage(800, 400);
    const node = document.createElement('div');
    const card = document.createElement('div');
    card.dataset.printText = 'card';
    card.textContent = 'RIV-1.3 Wire the API';
    stubRect(card, [12, 12, 180, 30]);
    node.appendChild(card);

    await exportBoardPdf(node, { fileName: 'board-apollo.pdf' });

    expect(setLanguage).toHaveBeenCalledWith('en-US');
    expect(setProperties).toHaveBeenCalledWith(expect.objectContaining({ title: 'board-apollo' }));
    expect(text).toHaveBeenCalledWith(
      'RIV-1.3 Wire the API',
      expect.any(Number),
      expect.any(Number),
      expect.objectContaining({ renderingMode: 'invisible', baseline: 'top' }),
    );
  });
});

describe('exportBoardPdf — page breaks and sampling ratio (#1102)', () => {
  // Captured before any test spies on it, or the spy would call itself.
  const realCreate = document.createElement.bind(document);
  /** A 1000 CSS px node holding one 40px row at `top`, inside a shrunk or full bitmap. */
  function rowNode(top: number) {
    const node = document.createElement('div');
    const row = document.createElement('div');
    row.dataset.printText = 'row';
    row.textContent = 'row';
    const rect = (y: number, height: number) => () =>
      ({ left: 0, top: y, bottom: y + height, width: 1000, height }) as DOMRect;
    node.getBoundingClientRect = rect(0, 2000);
    row.getBoundingClientRect = rect(top, 40);
    node.appendChild(row);
    return node;
  }

  async function sliceHeights(node: HTMLElement, keepBlocks?: boolean) {
    const drawn: number[] = [];
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
      tag === 'canvas'
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({
              clearRect: vi.fn(),
              drawImage: (...args: unknown[]) => drawn.push(args[4] as number),
            }),
            toDataURL: () => 'data:image/png;base64,slice',
          } as unknown as HTMLCanvasElement)
        : realCreate(tag),
    );
    await exportBoardPdf(node, { fileName: 'b.pdf', keepBlocks });
    return drawn;
  }

  // 1500px bitmap of a 1000px node = ratio 1.5; a page is ~1060 image px, so the
  // row at CSS 690..730 (image 1035..1095) straddles the first break.
  it('keeps the board on fixed-height bands', async () => {
    stubImage(1500, 3000);
    const heights = await sliceHeights(rowNode(690));
    expect(heights[0]).toBeCloseTo((595.28 * 1500) / 841.89, 1);
  });

  it('moves a break above the row using the measured ratio, not 2', async () => {
    stubImage(1500, 3000);
    const heights = await sliceHeights(rowNode(690), true);
    expect(heights[0]).toBe(690 * 1.5);
  });

  it('places the text layer with the measured ratio', async () => {
    stubImage(1500, 750);
    await exportBoardPdf(rowNode(100), { fileName: 'b.pdf' });
    const y = text.mock.calls[0][2] as number;
    expect(y).toBeCloseTo(100 * 1.5 * (841.89 / 1500), 0);
  });
});

describe('boardPdfFileName', () => {
  it('slugifies the project name and appends the date', () => {
    expect(boardPdfFileName('Apollo Program!', '2026-06-21T10:00:00Z')).toBe(
      'board-apollo-program-2026-06-21.pdf',
    );
  });

  it('falls back to "board" when the name has no slug-able characters', () => {
    expect(boardPdfFileName('  ***  ', '2026-01-02T00:00:00Z')).toBe('board-board-2026-01-02.pdf');
  });
});
