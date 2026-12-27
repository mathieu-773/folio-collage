import { describe, expect, it } from 'vitest';
import { LAYOUT_TEMPLATES } from '@shared/templates';
import { clampTemplateRange, templateInRange } from '../../src/state/templateFilter';

describe('template count slider filter', () => {
  it('full range keeps every template', () => {
    const kept = LAYOUT_TEMPLATES.filter((t) => templateInRange(t, { min: 1, max: Math.max(...LAYOUT_TEMPLATES.map((t) => t.frameCount)) }));
    expect(kept.length).toBe(LAYOUT_TEMPLATES.length);
  });

  it('min removes layouts below N (5-10 story range)', () => {
    const kept = LAYOUT_TEMPLATES.filter((t) => templateInRange(t, { min: 5, max: 10 }));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((t) => t.frameCount >= 5 && t.frameCount <= 10)).toBe(true);
    expect(kept.some((t) => t.frameCount < 5)).toBe(false);
  });

  it('range bounds are inclusive', () => {
    expect(templateInRange({ frameCount: 5 }, { min: 5, max: 10 })).toBe(true);
    expect(templateInRange({ frameCount: 10 }, { min: 5, max: 10 })).toBe(true);
    expect(templateInRange({ frameCount: 4 }, { min: 5, max: 10 })).toBe(false);
    expect(templateInRange({ frameCount: 11 }, { min: 5, max: 10 })).toBe(false);
  });

  it('clamps and orders crossed thumbs', () => {
    expect(clampTemplateRange({ min: 9, max: 4 }, 1, 12)).toEqual({ min: 4, max: 9 });
    expect(clampTemplateRange({ min: 0, max: 99 }, 1, 12)).toEqual({ min: 1, max: 12 });
  });
});
