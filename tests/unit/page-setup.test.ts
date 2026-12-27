import { describe, expect, it } from 'vitest';
import { DEFAULT_CANVAS } from '@shared/presets';
import { diffPageSetup, normalizeProjectSetup, resolvePageSetup } from '@shared/pageSetup';
import type { CollagePage } from '@shared/types';

const page = (canvas = DEFAULT_CANVAS, extra: Partial<CollagePage> = {}): CollagePage => ({
  id: 'p1', name: 'Page 1',
  document: { version: 1, title: 'T', canvas: { ...canvas }, frames: [], layoutSeed: 1 },
  ...extra,
});

describe('page setup inheritance', () => {
  it('cover overrides margins only, inherits rest', () => {
    const cover = resolvePageSetup(DEFAULT_CANVAS, {
      spacing: { gutterMm: 0, outerMarginMm: 0, linkMargins: true },
    });
    expect(cover.outerMarginMm).toBe(0);
    expect(cover.widthMm).toBe(DEFAULT_CANVAS.widthMm);
    expect(cover.dpi).toBe(DEFAULT_CANVAS.dpi);
    expect(cover.backgroundColor).toBe(DEFAULT_CANVAS.backgroundColor);
  });

  it('diff groups format/dpi/background/spacing', () => {
    const eff = { ...DEFAULT_CANVAS, widthMm: 320, heightMm: 180, dpi: 600, backgroundColor: '#000000', gutterMm: 5 };
    const o = diffPageSetup(DEFAULT_CANVAS, eff)!;
    expect(Object.keys(o).sort()).toEqual(['backgroundColor', 'dpi', 'format', 'spacing']);
    expect(diffPageSetup(DEFAULT_CANVAS, DEFAULT_CANVAS)).toBeNull();
  });

  it('legacy migration: project from first page, differing page gets override', () => {
    const coverCanvas = { ...DEFAULT_CANVAS, outerMarginMm: 10, gutterMm: 10 };
    const { projectSetup, pages } = normalizeProjectSetup([
      page(DEFAULT_CANVAS), page(coverCanvas, { id: 'p2' }),
    ]);
    expect(projectSetup).toEqual(DEFAULT_CANVAS);
    expect(pages[0].pageSetupOverride).toBeNull();
    expect(pages[1].pageSetupOverride?.spacing?.outerMarginMm).toBe(10);
    expect(pages[1].document.canvas.outerMarginMm).toBe(10);
  });

  it('stored override re-resolves against new project default', () => {
    const project = { ...DEFAULT_CANVAS, dpi: 600, backgroundColor: '#111111' };
    const { pages } = normalizeProjectSetup([
      page(DEFAULT_CANVAS, { pageSetupOverride: { spacing: { gutterMm: 0, outerMarginMm: 0, linkMargins: true } } }),
    ], project);
    expect(pages[0].document.canvas.dpi).toBe(600);
    expect(pages[0].document.canvas.outerMarginMm).toBe(0);
  });
});
