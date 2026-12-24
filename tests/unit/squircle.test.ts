import { describe, expect, it } from 'vitest';
import {
  SQUIRCLE_EXPONENT,
  SQUIRCLE_REACH_FACTOR,
  buildSquircleCssClipPath,
  buildSquirclePoints,
  buildSquircleSvgPath,
  effectiveSquircleReach,
} from '@shared/squircle';

describe('continuous squircle corners', () => {
  it('returns sharp rectangle fallback when radius is zero or tiny', () => {
    expect(effectiveSquircleReach(100, 80, 0)).toBe(0);
    expect(effectiveSquircleReach(100, 80, 0.005)).toBe(0);
    expect(buildSquircleCssClipPath(100, 80, 0)).toBeUndefined();
    expect(buildSquirclePoints(100, 80, 0)).toEqual([
      [0, 0],
      [100, 0],
      [100, 80],
      [0, 80],
    ]);
  });

  it('clamps tangent reach to half the shortest edge', () => {
    expect(SQUIRCLE_EXPONENT).toBe(4);
    expect(SQUIRCLE_REACH_FACTOR).toBe(1.6);
    expect(effectiveSquircleReach(100, 80, 10)).toBeCloseTo(16, 6);
    expect(effectiveSquircleReach(100, 80, 40)).toBe(40); // min(50, 40, 64)
  });

  it('lies on the n=4 superellipse curve with symmetric points inside bounds', () => {
    const w = 120;
    const h = 100;
    const r = 20;
    const a = effectiveSquircleReach(w, h, r); // 32
    const pts = buildSquirclePoints(w, h, r, 24);
    expect(pts.length).toBeGreaterThan(80);

    for (const [x, y] of pts) {
      expect(x).toBeGreaterThanOrEqual(-1e-4);
      expect(x).toBeLessThanOrEqual(w + 1e-4);
      expect(y).toBeGreaterThanOrEqual(-1e-4);
      expect(y).toBeLessThanOrEqual(h + 1e-4);
      const u = Math.max(0, a - x, x - (w - a));
      const v = Math.max(0, a - y, y - (h - a));
      if (u > 0 && v > 0) {
        const val = Math.pow(u / a, 4) + Math.pow(v / a, 4);
        expect(val).toBeCloseTo(1, 3);
      }
    }

    // 45-degree shoulder is fuller than a plain circle of radius r would be
    const tlMid = pts.reduce((best, p) => (p[0] + p[1] < best[0] + best[1] ? p : best), pts[0]);
    const distFromCornerCenter = Math.hypot(tlMid[0] - r, tlMid[1] - r);
    // For n=4, a=32: u = v = a * 2^(-1/4) ≈ 26.91 -> x = y ≈ 5.09 (circle r=20 gives x = y ≈ 5.86)
    expect(tlMid[0]).toBeCloseTo(a * (1 - Math.pow(0.5, 0.25)), 1);
    expect(tlMid[0]).toBeLessThan(r * (1 - Math.SQRT1_2));
    expect(distFromCornerCenter).toBeGreaterThan(r);
  });

  it('produces valid SVG path and CSS polygon clip-path', () => {
    const path = buildSquircleSvgPath(100, 100, 15);
    expect(path.startsWith('M ')).toBe(true);
    expect(path.endsWith(' Z')).toBe(true);

    const clip = buildSquircleCssClipPath(100, 100, 15);
    expect(clip).toBeDefined();
    expect(clip!.startsWith('polygon(')).toBe(true);
    expect(clip!.endsWith(')')).toBe(true);
    expect(clip!).toContain('px');
  });
});
