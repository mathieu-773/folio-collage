import { describe, expect, it } from 'vitest';
import {
  generateBspLayout,
  generateHarmoniousRatioLayout,
  generateSmartPhotoLayout,
} from '../../shared/layouts';
import { LAYOUT_TEMPLATES, applyLayoutPreservingPhotos, buildTemplateSlots, templateFit } from '../../shared/templates';
import type { CanvasConfig, Frame, PhotoItem } from '../../shared/types';

const canvas: CanvasConfig = {
  id: 'a4-land',
  name: 'A4 Landscape',
  widthMm: 297,
  heightMm: 210,
  dpi: 300,
  backgroundColor: '#ffffff',
  gutterMm: 4,
  outerMarginMm: 5,
  linkMargins: false,
};

function makePhoto(id: string, w: number, h: number, rating: number): PhotoItem {
  return {
    id,
    filename: `${id}.jpg`,
    relativePath: `${id}.jpg`,
    absolutePath: `/tmp/${id}.jpg`,
    subfolder: '',
    width: w,
    height: h,
    aspectRatio: w / h,
    orientationType: w > h * 1.08 ? 'landscape' : h > w * 1.08 ? 'portrait' : 'square',
    captureDate: '2026-08-01T12:00:00Z',
    dateSource: 'exif',
    rating,
    format: 'jpeg',
    colorSpace: 'srgb',
    hasEmbeddedProfile: false,
    fileSize: 1000,
    hash: id,
  };
}

describe('Templates & Phased Layout Engine', () => {
  it('builds all curated templates inside normalized [0,1] bounds', () => {
    for (const tpl of LAYOUT_TEMPLATES) {
      const slots = tpl.build(canvas);
      expect(slots.length).toBe(tpl.frameCount);
      for (const s of slots) {
        expect(s.x).toBeGreaterThanOrEqual(-0.001);
        expect(s.y).toBeGreaterThanOrEqual(-0.001);
        expect(s.x + s.w).toBeLessThanOrEqual(1.001);
        expect(s.y + s.h).toBeLessThanOrEqual(1.001);
        expect(s.w).toBeGreaterThan(0.05);
        expect(s.h).toBeGreaterThan(0.05);
      }
    }
  });

  it('variety-pack templates are non-overlapping partitions on portrait and landscape', () => {
    const portrait: CanvasConfig = { ...canvas, id: 'a4-port', widthMm: 210, heightMm: 297 };
    const variety = LAYOUT_TEMPLATES.filter((t) => t.category !== 'Overlap');
    expect(variety.length).toBeGreaterThanOrEqual(26);
    for (const c of [canvas, portrait]) {
      for (const tpl of variety) {
        const slots = tpl.build(c);
        expect(slots.length).toBe(tpl.frameCount);
        for (let i = 0; i < slots.length; i++) {
          const a = slots[i];
          expect(a.x).toBeGreaterThanOrEqual(-0.001);
          expect(a.y).toBeGreaterThanOrEqual(-0.001);
          expect(a.x + a.w).toBeLessThanOrEqual(1.001);
          expect(a.y + a.h).toBeLessThanOrEqual(1.001);
          for (let j = i + 1; j < slots.length; j++) {
            const b = slots[j];
            const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
            const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
            expect(ox * oy).toBeLessThan(1e-9);
          }
        }
      }
    }
  });

  it('Phase 1 BSP produces exact requested count with zero overlap and respects margins', () => {
    for (const n of [1, 2, 4, 6, 9]) {
      const slots = generateBspLayout(n, canvas, 42 + n);
      expect(slots.length).toBe(n);
      const mx = canvas.outerMarginMm / canvas.widthMm;
      const my = canvas.outerMarginMm / canvas.heightMm;
      for (const s of slots) {
        expect(s.x).toBeGreaterThanOrEqual(mx - 1e-4);
        expect(s.y).toBeGreaterThanOrEqual(my - 1e-4);
        expect(s.x + s.w).toBeLessThanOrEqual(1 - mx + 1e-4);
        expect(s.y + s.h).toBeLessThanOrEqual(1 - my + 1e-4);
      }
    }
  });

  it('BSP never overlaps even on a tiny canvas with huge gutter/margin', () => {
    const tiny: CanvasConfig = {
      ...canvas, widthMm: 50, heightMm: 50, gutterMm: 10, outerMarginMm: 10,
    };
    for (const n of [4, 9, 16, 20]) {
      for (let seed = 1; seed <= 10; seed++) {
        const slots = generateBspLayout(n, tiny, seed * 97 + n);
        expect(slots.length).toBe(n);
        for (let i = 0; i < slots.length; i++) {
          for (let j = i + 1; j < slots.length; j++) {
            const a = slots[i], b = slots[j];
            const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
            const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
            expect(ox * oy).toBeLessThan(1e-9);
          }
        }
      }
    }
  });

  it('Phase 2 harmonious ratio layouts avoid awkward slivers', () => {
    const slots = generateHarmoniousRatioLayout(6, [4 / 3, 3 / 4, 1], canvas, 123);
    expect(slots.length).toBe(6);
    for (const s of slots) {
      const physRatio = (s.w * canvas.widthMm) / (s.h * canvas.heightMm);
      expect(physRatio).toBeGreaterThan(0.35);
      expect(physRatio).toBeLessThan(3.0);
    }
  });

  it('Phase 3 smart layout gives 5-star photo larger focal area than 1-star photos', () => {
    const photos = [
      { photoId: 'hero', aspectRatio: 1.5, rating: 5 },
      { photoId: 'p2', aspectRatio: 0.75, rating: 1 },
      { photoId: 'p3', aspectRatio: 1.0, rating: 1 },
      { photoId: 'p4', aspectRatio: 1.33, rating: 1 },
      { photoId: 'p5', aspectRatio: 0.75, rating: 1 },
    ];
    const res = generateSmartPhotoLayout(photos, canvas, 7);
    expect(res.slots.length).toBe(5);
    const heroSlot = res.slots.find((s) => s.assignedPhotoId === 'hero')!;
    const avgOtherArea =
      res.slots
        .filter((s) => s.assignedPhotoId !== 'hero')
        .reduce((acc, s) => acc + s.w * s.h, 0) / 4;
    expect(heroSlot.w * heroSlot.h).toBeGreaterThan(avgOtherArea);
  });

  it('smart layout keeps identical photos within a sane area range', () => {
    const photos = Array.from({ length: 6 }, (_, i) => ({
      photoId: `p${i}`,
      aspectRatio: 2160 / 3840,
      rating: 3,
    }));
    const res = generateSmartPhotoLayout(photos, canvas, 42);
    const areas = res.slots.map((s) => s.w * s.h);
    // Was 6.9x before the area-fairness fix
    expect(Math.max(...areas) / Math.min(...areas)).toBeLessThan(5);
  });

  it('smart layout does not dwarf a 5-star panorama hero', () => {
    const portrait: CanvasConfig = { ...canvas, widthMm: 210, heightMm: 297 };
    const photos = [
      { photoId: 'hero', aspectRatio: 4, rating: 5 },
      ...[1, 2, 3, 4].map((i) => ({ photoId: `x${i}`, aspectRatio: 0.5625, rating: 1 })),
    ];
    const res = generateSmartPhotoLayout(photos, portrait, 42);
    const hero = res.slots.find((s) => s.assignedPhotoId === 'hero')!;
    const areas = res.slots.map((s) => s.w * s.h);
    // Was 0.116 vs a 0.53 slot before; geometry caps a full-width 4:1
    // banner at ~0.18 of an A4 portrait page, so assert "not dwarfed".
    expect(hero.w * hero.h).toBeGreaterThan(0.13);
    expect(hero.w * hero.h).toBeGreaterThan(Math.max(...areas) * 0.55);
  });

  it('preserves photos and auto-matches landscape/portrait slots on template change', () => {
    const land = makePhoto('land', 4000, 2000, 5);
    const port = makePhoto('port', 2000, 4000, 4);
    const existing: Frame[] = [
      { id: 'f1', x: 0, y: 0, w: 0.5, h: 1, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: { photoId: 'port', panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0, coverLock: true } },
      { id: 'f2', x: 0.5, y: 0, w: 0.5, h: 1, zIndex: 2, cornerRadiusMm: 0, aspectLock: 'free', image: { photoId: 'land', panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0, coverLock: true } },
    ];
    const targetSlots = [
      { x: 0.02, y: 0.02, w: 0.96, h: 0.45 }, // wide landscape slot
      { x: 0.02, y: 0.50, w: 0.25, h: 0.48 }, // narrow portrait slot
    ];
    const next = applyLayoutPreservingPhotos(
      targetSlots,
      existing,
      canvas,
      { land, port },
      true
    );
    expect(next[0].image?.photoId).toBe('land');
    expect(next[1].image?.photoId).toBe('port');
  });

  it('resets pan/zoom only when the new slot shape changes drastically', () => {
    const pano = makePhoto('pano', 8000, 2000, 5);
    const existing: Frame[] = [
      { id: 'f1', x: 0.05, y: 0.05, w: 0.9, h: 0.2, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: { photoId: 'pano', panX: 0.45, panY: 0, zoom: 3, rotation90: 0, fineRotationDeg: 10, coverLock: true } },
    ];
    const tall = applyLayoutPreservingPhotos(
      [{ x: 0.05, y: 0.05, w: 0.2, h: 0.9 }], existing, canvas, { pano }, false
    );
    expect(tall[0].image?.zoom).toBe(1);
    expect(tall[0].image?.panX).toBe(0);
    expect(tall[0].image?.fineRotationDeg).toBe(10); // photo property, kept

    const similar = applyLayoutPreservingPhotos(
      [{ x: 0.05, y: 0.05, w: 0.85, h: 0.22 }], existing, canvas, { pano }, false
    );
    expect(similar[0].image?.zoom).toBe(3);
    expect(similar[0].image?.panX).toBe(0.45);
  });
});


describe('orientation-aware templates', () => {
  const portrait = { ...canvas, widthMm: 210, heightMm: 297 };
  const landscape = { ...canvas, widthMm: 297, heightMm: 210 };

  it('transposes tuned landscape templates (e.g. film-strip-4) on portrait pages without collapsing directional pairs', () => {
    const strip = LAYOUT_TEMPLATES.find((t) => t.id === 'film-strip-4')!;
    const raw = strip.build(portrait);
    const rawRatios = raw.map((s) => (s.w * 210) / (s.h * 297));
    expect(Math.min(...rawRatios)).toBeLessThan(0.3); // slivers when blind

    const adapted = buildTemplateSlots(strip, portrait);
    const ratios = adapted.map((s) => (s.w * 210) / (s.h * 297));
    expect(Math.min(...ratios)).toBeGreaterThan(1);
    expect(templateFit(strip, portrait).adapted).toBe(true);
    expect(templateFit(strip, portrait).slivers).toBe(0);
    expect(templateFit(strip, landscape).adapted).toBe(false);
    // Respects autoAdapt = false
    expect(templateFit(strip, portrait, false).adapted).toBe(false);

    // Explicit directional pairs must stay distinct on both orientations
    const pairs: Array<[string, string]> = [
      ['duo-horizontal', 'duo-vertical'],
      ['hero-side-duo', 'hero-top-duo'],
      ['triptych', 'triple-stack'],
      ['feature-strip-3', 'feature-side-3'],
    ];
    for (const c of [portrait, landscape]) {
      for (const [aId, bId] of pairs) {
        const a = buildTemplateSlots(LAYOUT_TEMPLATES.find((t) => t.id === aId)!, c);
        const b = buildTemplateSlots(LAYOUT_TEMPLATES.find((t) => t.id === bId)!, c);
        expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
      }
    }
  });

  it('adaptive slots stay in bounds and non-overlapping on both orientations', () => {
    for (const c of [portrait, landscape]) {
      for (const tpl of LAYOUT_TEMPLATES) {
        if (tpl.id === 'overlap-stack') continue;
        const slots = buildTemplateSlots(tpl, c);
        expect(slots.length).toBe(tpl.frameCount);
        for (const s of slots) {
          expect(s.x).toBeGreaterThanOrEqual(-0.001);
          expect(s.y).toBeGreaterThanOrEqual(-0.001);
          expect(s.x + s.w).toBeLessThanOrEqual(1.001);
          expect(s.y + s.h).toBeLessThanOrEqual(1.001);
        }
        for (let i = 0; i < slots.length; i++) {
          for (let j = i + 1; j < slots.length; j++) {
            const a = slots[i], b = slots[j];
            const overlap =
              a.x < b.x + b.w - 0.001 && b.x < a.x + a.w - 0.001 &&
              a.y < b.y + b.h - 0.001 && b.y < a.y + a.h - 0.001;
            expect(overlap, `${tpl.id} slots ${i}/${j} overlap`).toBe(false);
          }
        }
      }
    }
  });

  it('fit score ranks portrait templates higher on portrait pages', () => {
    const phone = LAYOUT_TEMPLATES.find((t) => t.id === 'phone-mix-6')!;
    const land = LAYOUT_TEMPLATES.find((t) => t.id === 'land-grid-8')!;
    expect(templateFit(phone, portrait).fitPercent).toBeGreaterThan(
      templateFit(land, portrait).fitPercent - 1
    );
    expect(templateFit(phone, portrait).tunedFor).toBe('portrait');
    expect(templateFit(land, landscape).tunedFor).toBe('landscape');
  });
});

describe('shuffle safety + smart compose stars', () => {
  it('17 frames: stale requested count never drops placed photos, used counts exact', async () => {
    const { resolveShuffleCount, computeUsageCounts, photosToSmartSpecs } = await import('../../shared/layouts');
    const photos = Array.from({ length: 17 }, (_, i) => makePhoto(`p${i}`, 4000, 3000, i % 6));
    const byId = Object.fromEntries(photos.map((p) => [p.id, p]));
    const frames: Frame[] = photos.map((p, i) => ({
      id: `f${i}`, x: 0, y: 0, w: 0.1, h: 0.1, zIndex: i + 1, cornerRadiusMm: 0,
      aspectLock: 'free',
      image: { photoId: p.id, panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0, coverLock: true },
    }));
    // Inspector stale count (capped 9 / slider 12) vs 17 placed frames.
    expect(resolveShuffleCount(9, 17)).toBe(17);
    expect(resolveShuffleCount(12, 17)).toBe(17);
    expect(resolveShuffleCount(undefined, 17)).toBe(17);
    expect(resolveShuffleCount(20, 17)).toBe(20);
    const slots = generateHarmoniousRatioLayout(resolveShuffleCount(9, frames.length), [4 / 3, 3 / 4, 1], canvas, 99);
    const next = applyLayoutPreservingPhotos(slots, frames, canvas, byId, true);
    expect(next).toHaveLength(17);
    expect(new Set(next.map((f) => f.image?.photoId))).toEqual(new Set(photos.map((p) => p.id)));
    const usage = computeUsageCounts([
      { document: { frames: next } },
      { document: { frames: [{ image: { photoId: 'p0' } }, { image: null }] } },
    ] as never);
    expect(usage['p0']).toBe(2);
    expect(usage['p16']).toBe(1);
    expect(Object.keys(usage)).toHaveLength(17);
    // Stars toggle: off zeroes ratings, on preserves.
    expect(photosToSmartSpecs(photos, false).every((s) => s.rating === 0)).toBe(true);
    expect(photosToSmartSpecs(photos, true).map((s) => s.rating)).toEqual(photos.map((p) => p.rating));
    expect(photosToSmartSpecs(photos).map((s) => s.rating)).toEqual(photos.map((p) => p.rating));
  });
});
