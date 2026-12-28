import { describe, expect, it } from 'vitest';
import { applyProjectSetupToPages } from '@shared/pageSetup';
import { DEFAULT_CANVAS } from '@shared/presets';
import { reflowFramesForSpacing } from '@shared/spacingReflow';
import { executeAgentOps } from '@shared/agent';
import type { CanvasConfig, CollagePage, Frame, PhotoItem } from '@shared/types';

// 320x180 page, margin 8mm, gutter 4mm: two placed photos side by side,
// no active template (Smart Compose / manual) — the reported bug shape.
const canvas: CanvasConfig = {
  ...DEFAULT_CANVAS, widthMm: 320, heightMm: 180, gutterMm: 4, outerMarginMm: 8,
};
const mx = 8 / 320, my = 8 / 180, gx = 4 / 320;
const colW = (1 - 2 * mx - gx) / 2;
const img = (photoId: string) => ({
  photoId, panX: 0.1, panY: -0.05, zoom: 1.4, rotation90: 0 as const, fineRotationDeg: 0,
});
const placed = (): Frame[] => [
  { id: 'f1', x: mx, y: my, w: colW, h: 1 - 2 * my, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph1') },
  { id: 'f2', x: mx + colW + gx, y: my, w: colW, h: 1 - 2 * my, zIndex: 2, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph2') },
];

describe('gutter/margin reflow on placed pages', () => {
  it('gutter increase re-solves positions, photos/crops preserved', () => {
    const next = { ...canvas, gutterMm: 16 };
    const out = reflowFramesForSpacing(placed(), canvas, next);
    const gap = out[1].x - (out[0].x + out[0].w);
    expect(gap).toBeCloseTo(16 / 320, 6);
    expect(out[0].x).toBeCloseTo(mx, 6); // margin unchanged
    expect(out[0].w).toBeLessThan(colW); // frames absorb the wider gutter
    expect(out[1].x + out[1].w).toBeCloseTo(1 - mx, 6);
    expect(out[0].image).toEqual(img('ph1'));
    expect(out[1].image).toEqual(img('ph2'));
  });

  it('outer margin increase moves frames inward, gutter kept', () => {
    const next = { ...canvas, outerMarginMm: 24 };
    const out = reflowFramesForSpacing(placed(), canvas, next);
    expect(out[0].x).toBeCloseTo(24 / 320, 6);
    expect(out[0].y).toBeCloseTo(24 / 180, 6);
    expect(out[1].x - (out[0].x + out[0].w)).toBeCloseTo(gx, 6);
    expect(out[1].x + out[1].w).toBeCloseTo(1 - 24 / 320, 6);
  });

  it('nested BSP layout (smart compose shape) re-solves both axes', () => {
    // left hero full height, right column split in two
    const gy = 4 / 180;
    const rowH = (1 - 2 * my - gy) / 2;
    const frames: Frame[] = [
      { id: 'a', x: mx, y: my, w: colW, h: 1 - 2 * my, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph1') },
      { id: 'b', x: mx + colW + gx, y: my, w: colW, h: rowH, zIndex: 2, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph2') },
      { id: 'c', x: mx + colW + gx, y: my + rowH + gy, w: colW, h: rowH, zIndex: 3, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph3') },
    ];
    const out = reflowFramesForSpacing(frames, canvas, { ...canvas, gutterMm: 12, outerMarginMm: 16 });
    expect(out[1].x - (out[0].x + out[0].w)).toBeCloseTo(12 / 320, 6);
    expect(out[2].y - (out[1].y + out[1].h)).toBeCloseTo(12 / 180, 6);
    expect(out[0].x).toBeCloseTo(16 / 320, 6);
    expect(out[2].y + out[2].h).toBeCloseTo(1 - 16 / 180, 6);
    expect(out.map((f) => f.image?.photoId)).toEqual(['ph1', 'ph2', 'ph3']);
  });

  it('zero-gutter 2x2 flush grid reflows cleanly when adding 4mm gutter on both axes', () => {
    const zeroCanvas: CanvasConfig = { ...canvas, gutterMm: 0, outerMarginMm: 0, linkMargins: false };
    const flush: Frame[] = [
      { id: 'q1', x: 0, y: 0, w: 0.5, h: 0.5, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph1') },
      { id: 'q2', x: 0.5, y: 0, w: 0.5, h: 0.5, zIndex: 2, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph2') },
      { id: 'q3', x: 0, y: 0.5, w: 0.5, h: 0.5, zIndex: 3, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph3') },
      { id: 'q4', x: 0.5, y: 0.5, w: 0.5, h: 0.5, zIndex: 4, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph4') },
    ];
    const next: CanvasConfig = { ...zeroCanvas, gutterMm: 4, outerMarginMm: 8 };
    const out = reflowFramesForSpacing(flush, zeroCanvas, next);
    expect(out[0].x).toBeCloseTo(8 / 320, 6);
    expect(out[0].y).toBeCloseTo(8 / 180, 6);
    expect(out[1].x - (out[0].x + out[0].w)).toBeCloseTo(4 / 320, 6);
    expect(out[2].y - (out[0].y + out[0].h)).toBeCloseTo(4 / 180, 6);
    expect(out[3].x + out[3].w).toBeCloseTo(1 - 8 / 320, 6);
    expect(out[3].y + out[3].h).toBeCloseTo(1 - 8 / 180, 6);
    expect(out.map((f) => f.image?.photoId)).toEqual(['ph1', 'ph2', 'ph3', 'ph4']);
  });

  it('applyProjectSetupToPages apply-all updates unlocked zero-gutter custom page and skips locked page', () => {
    const zeroCanvas: CanvasConfig = { ...canvas, gutterMm: 0, outerMarginMm: 0, linkMargins: false };
    const flush = (): Frame[] => [
      { id: 'a', x: 0, y: 0, w: 0.5, h: 1, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph1') },
      { id: 'b', x: 0.5, y: 0, w: 0.5, h: 1, zIndex: 2, cornerRadiusMm: 0, aspectLock: 'free', image: img('ph2') },
    ];
    const unlockedPage: CollagePage = {
      id: 'u1', name: 'Unlocked', pageSetupOverride: { spacing: { gutterMm: 0, outerMarginMm: 0, linkMargins: false } },
      document: { version: 1, title: 'T', canvas: zeroCanvas, frames: flush(), layoutSeed: 1, activeTemplateId: null },
    };
    const lockedPage: CollagePage = {
      id: 'l1', name: 'Locked', locked: true, pageSetupOverride: { spacing: { gutterMm: 0, outerMarginMm: 0, linkMargins: false } },
      document: { version: 1, title: 'T', canvas: zeroCanvas, frames: flush(), layoutSeed: 1, activeTemplateId: null },
    };
    const nextSetup: CanvasConfig = { ...zeroCanvas, gutterMm: 6, outerMarginMm: 10 };
    const { pages: res } = applyProjectSetupToPages(
      [unlockedPage, lockedPage],
      nextSetup,
      'apply-all',
      (doc, c) => ({ ...doc, canvas: c, frames: reflowFramesForSpacing(doc.frames, doc.canvas, c) })
    );
    expect(res[0].pageSetupOverride).toBeNull();
    expect(res[0].document.canvas.gutterMm).toBe(6);
    expect(res[0].document.frames[1].x - (res[0].document.frames[0].x + res[0].document.frames[0].w)).toBeCloseTo(6 / 320, 6);
    expect(res[1].document.canvas.gutterMm).toBe(0);
    expect(res[1].document.frames[1].x).toBe(0.5);
  });

  it('no spacing change = same frames', () => {
    const frames = placed();
    expect(reflowFramesForSpacing(frames, canvas, { ...canvas, dpi: 600 })).toBe(frames);
  });
});

describe('page_setup gutter change on placed page (agent op)', () => {
  const photos: PhotoItem[] = [1, 2].map((i) => ({
    id: `ph${i}`, filename: `IMG_${i}.jpg`, relativePath: `IMG_${i}.jpg`,
    absolutePath: `/tmp/IMG_${i}.jpg`, subfolder: '', width: 1600, height: 1200,
    aspectRatio: 4 / 3, orientationType: 'landscape', captureDate: null,
    dateSource: 'exif', rating: 4, format: 'jpeg', colorSpace: 'sRGB',
    hasEmbeddedProfile: false, fileSize: 1000, hash: `h${i}`,
  } as PhotoItem));
  const page = (id: string, locked = false): CollagePage => ({
    id, name: id, locked,
    document: { version: 1, title: 'T', canvas: { ...canvas }, frames: placed(), layoutSeed: 1, activeTemplateId: null },
  });

  it('project scope: placed page positions change, locked unchanged', async () => {
    const input = { pages: [page('pg-a'), page('pg-b', true)], photos, agentIds: {}, activePageId: 'pg-a' };
    const lockedBefore = JSON.stringify(input.pages[1].document.frames.map(({x,y,w,h,image}) => ({x,y,w,h,image})));
    const out = await executeAgentOps(input, [
      { op: 'page_setup', scope: 'project', set: { gutterMm: 16 } },
    ]);
    const [a, b] = out.pages[0].document.frames;
    expect(b.x - (a.x + a.w)).toBeCloseTo(16 / 320, 6);
    expect(a.image?.photoId).toBe('ph1');
    expect(JSON.stringify(out.pages[1].document.frames.map(({x,y,w,h,image}) => ({x,y,w,h,image})))).toBe(lockedBefore);
    expect(out.pages[1].document.canvas.gutterMm).toBe(4);
  });

  it('page scope: gutter change re-solves that page only', async () => {
    const input = { pages: [page('pg-a'), page('pg-b')], photos, agentIds: {}, activePageId: 'pg-a' };
    const out = await executeAgentOps(input, [
      { op: 'page_setup', scope: 'page', page: 'pg1', set: { gutterMm: 16, outerMarginMm: 16 } },
    ]);
    const [a, b] = out.pages[0].document.frames;
    expect(a.x).toBeCloseTo(16 / 320, 6);
    expect(b.x - (a.x + a.w)).toBeCloseTo(16 / 320, 6);
    const [c, d] = out.pages[1].document.frames;
    expect(d.x - (c.x + c.w)).toBeCloseTo(gx, 6);
  });
});
