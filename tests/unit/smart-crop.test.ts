import { describe, expect, it } from 'vitest';
import { coverWindow, windowToPanZoom } from '../../src/state/smartCrop';

describe('smart crop window conversion', () => {
  it('centre window = pan 0 zoom 1 (no-signal centre exactly)', () => {
    const win = coverWindow(1.5, 0.75);
    const pz = windowToPanZoom(win, 1.5, 0.75);
    expect(pz.panX).toBeCloseTo(0);
    expect(pz.panY).toBeCloseTo(0);
    expect(pz.zoom).toBeCloseTo(1);
  });

  it('left-edge subject pans image right', () => {
    const cover = coverWindow(1.5, 0.75); // w=0.5
    const pz = windowToPanZoom({ x: 0, y: 0, w: cover.w, h: 1 }, 1.5, 0.75);
    expect(pz.panX).toBeGreaterThan(0);
    expect(pz.zoom).toBeCloseTo(1);
  });

  it('top subject in wide frame pans image down', () => {
    const cover = coverWindow(0.75, 1.78); // h≈0.42
    const pz = windowToPanZoom({ x: 0, y: 0, w: 1, h: cover.h }, 0.75, 1.78);
    expect(pz.panY).toBeGreaterThan(0);
  });
});
