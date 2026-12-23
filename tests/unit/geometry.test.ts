import { describe, expect, it } from 'vitest';
import {
  allFrameCornersInsideImage,
  computeImageTransform,
  createDefaultFrameImage,
  flipFrameOrientation,
  getDpiStatus,
  resizeFrameToAspect,
} from '../../shared/geometry';

const canvas = { widthMm: 297, heightMm: 210 };

describe('Cover-Lock Geometry Engine', () => {
  const angles: Array<{ rot90: 0 | 90 | 180 | 270; fine: number }> = [
    { rot90: 0, fine: 0 },
    { rot90: 0, fine: 12 },
    { rot90: 0, fine: -37 },
    { rot90: 0, fine: 45 },
    { rot90: 90, fine: 0 },
    { rot90: 90, fine: 18 },
    { rot90: 180, fine: -15 },
    { rot90: 270, fine: 27 },
  ];

  it('guarantees all 4 frame corners lie strictly inside rotated image bounds across all angles and extreme pans', () => {
    const cases = [
      { fw: 0.45, fh: 0.45, iw: 4000, ih: 3000 },
      { fw: 0.65, fh: 0.35, iw: 3000, ih: 4000 },
      { fw: 0.25, fh: 0.8, iw: 1600, ih: 1600 },
    ];

    for (const c of cases) {
      for (const a of angles) {
        for (const [rawPanX, rawPanY, rawZoom] of [
          [0, 0, 1],
          [5, -5, 1],
          [-3, 4, 1.35],
          [0.8, 0.8, 0.25],
          [-10, -10, 2.5],
        ]) {
          const frame = {
            w: c.fw,
            h: c.fh,
            image: {
              ...createDefaultFrameImage('p1', true),
              rotation90: a.rot90,
              fineRotationDeg: a.fine,
              panX: rawPanX,
              panY: rawPanY,
              zoom: rawZoom,
            },
          };
          const t = computeImageTransform(frame, canvas, c.iw, c.ih);
          expect(t.zoom).toBeGreaterThanOrEqual(1);
          expect(
            allFrameCornersInsideImage(frame, canvas, c.iw, c.ih, 1e-3),
            `Failed for fw=${c.fw} fh=${c.fh} iw=${c.iw} ih=${c.ih} rot=${a.rot90 + a.fine} pan=(${rawPanX},${rawPanY}) zoom=${rawZoom}`
          ).toBe(true);
        }
      }
    }
  });

  it('allows intentional whitespace and zoom < 1 when coverLock is disabled', () => {
    const frame = {
      w: 0.5,
      h: 0.5,
      image: {
        ...createDefaultFrameImage('p1', false),
        zoom: 0.4,
        panX: 0.45,
        panY: 0,
      },
    };
    const t = computeImageTransform(frame, canvas, 2000, 1500);
    expect(t.zoom).toBeCloseTo(0.4, 3);
    expect(t.coversFrame).toBe(false);
    expect(allFrameCornersInsideImage(frame, canvas, 2000, 1500)).toBe(false);
  });

  it('computes accurate effective DPI for print dimensions', () => {
    // 100mm x 100mm frame with 1000x1000 image at zoom 1 -> 10 px/mm = 254 DPI
    const sqCanvas = { widthMm: 200, heightMm: 200 };
    const frame = { w: 0.5, h: 0.5, image: createDefaultFrameImage('p1', true) };
    const t = computeImageTransform(frame, sqCanvas, 1000, 1000);
    expect(t.effectiveDpi).toBeCloseTo(254, 1);
    expect(getDpiStatus(t.effectiveDpi)).toBe('ok');

    // Zoom 2x -> halves effective DPI to 127 DPI (warning)
    const zoomed = { ...frame, image: { ...frame.image!, zoom: 2 } };
    const t2 = computeImageTransform(zoomed, sqCanvas, 1000, 1000);
    expect(t2.effectiveDpi).toBeCloseTo(127, 1);
    expect(getDpiStatus(t2.effectiveDpi)).toBe('warning');
    expect(getDpiStatus(175)).toBe('info');
  });

  it('aspect change and flip are center-anchored and round-trip near edges', () => {
    const frame: any = { id: 'f', x: 0.82, y: 0.05, w: 0.16, h: 0.3, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: null };
    const ratio = (frame.w * canvas.widthMm) / (frame.h * canvas.heightMm);
    const changed = resizeFrameToAspect(frame, 16 / 9, canvas);
    const back = resizeFrameToAspect(changed, ratio, canvas);
    expect(back.x).toBeCloseTo(frame.x, 6);
    expect(back.y).toBeCloseTo(frame.y, 6);
    expect(back.w).toBeCloseTo(frame.w, 6);
    expect(back.h).toBeCloseTo(frame.h, 6);
    const flipped = flipFrameOrientation(frame, canvas);
    const unflipped = flipFrameOrientation(flipped, canvas);
    expect(unflipped.x).toBeCloseTo(frame.x, 6);
    expect(unflipped.y).toBeCloseTo(frame.y, 6);
  });
});
