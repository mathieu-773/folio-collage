import { describe, expect, it } from 'vitest';
import { DEFAULT_CANVAS } from '@shared/presets';
import { applyCanvasPatch, applyProjectSetupToPages, diffPageSetup, normalizeProjectSetup, resolvePageSetup } from '@shared/pageSetup';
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

  it('apply-all overrides custom pages, locked unchanged, custom edit after works', () => {
    const project = { ...DEFAULT_CANVAS, dpi: 600, gutterMm: 5, outerMarginMm: 5 };
    const customCanvas = { ...DEFAULT_CANVAS, outerMarginMm: 0, gutterMm: 0, backgroundColor: '#000000' };
    const lockedCanvas = { ...DEFAULT_CANVAS, dpi: 150 };
    const pages = [
      page(project),
      page(customCanvas, { id: 'p2', pageSetupOverride: diffPageSetup(project, customCanvas) }),
      page(lockedCanvas, { id: 'p3', locked: true, pageSetupOverride: diffPageSetup(project, lockedCanvas) }),
    ];
    const { pages: next, lockedKept } = applyProjectSetupToPages(pages, project, 'apply-all');
    // custom page overridden: exactly project setup, override cleared
    expect(next[1].pageSetupOverride).toBeNull();
    expect(next[1].document.canvas).toEqual(project);
    // locked page unchanged: same document, still locked
    expect(next[2].locked).toBe(true);
    expect(next[2].document).toEqual(pages[2].document);
    expect(next[2].document.canvas).toEqual(lockedCanvas);
    expect(lockedKept).toBe(0);
    // custom change on top afterwards works (page-scope edit)
    const editedCanvas = applyCanvasPatch(next[1].document.canvas, { gutterMm: 0 });
    const edited = { ...next[1], pageSetupOverride: diffPageSetup(project, editedCanvas),
      document: { ...next[1].document, canvas: editedCanvas } };
    expect(edited.document.canvas.gutterMm).toBe(0);
    expect(edited.document.canvas.outerMarginMm).toBe(0); // linked margins
    expect(edited.pageSetupOverride?.spacing?.gutterMm).toBe(0);
    expect(edited.document.canvas.dpi).toBe(600); // still inherits project dpi
    // and a later project update keeps that custom spacing, locked still kept
    const project2 = { ...project, dpi: 300 };
    const { pages: after } = applyProjectSetupToPages([next[0], edited, next[2]], project2, 'update');
    expect(after[1].document.canvas.gutterMm).toBe(0);
    expect(after[1].document.canvas.dpi).toBe(300);
    expect(after[2].document.canvas).toEqual(lockedCanvas);
  });
});
