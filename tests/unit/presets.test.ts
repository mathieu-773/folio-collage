import { describe, expect, it } from 'vitest';
import {
  CANVAS_PRESETS,
  formatActualAspectRatio,
  matchCanvasPreset,
} from '@shared/presets';

describe('CANVAS_PRESETS deduplication & matching', () => {
  it('contains no duplicate Portrait/Landscape preset names or identical unordered dimensions for ISO paper', () => {
    for (const preset of CANVAS_PRESETS) {
      expect(preset.name).not.toMatch(/\b(Portrait|Landscape)\b/i);
    }
    const a4Matches = CANVAS_PRESETS.filter((p) => p.id.startsWith('a4'));
    const a3Matches = CANVAS_PRESETS.filter((p) => p.id.startsWith('a3'));
    expect(a4Matches).toHaveLength(1);
    expect(a3Matches).toHaveLength(1);
  });

  it('matches legacy a4-land/a4-port/a3-land/a3-port and rotated dimensions cleanly', () => {
    expect(matchCanvasPreset({ id: 'a4-land', widthMm: 297, heightMm: 210 })?.id).toBe('a4');
    expect(matchCanvasPreset({ id: 'a4-port', widthMm: 210, heightMm: 297 })?.id).toBe('a4');
    expect(matchCanvasPreset({ id: 'a3-land', widthMm: 420, heightMm: 297 })?.id).toBe('a3');
    expect(matchCanvasPreset({ id: 'a3-port', widthMm: 297, heightMm: 420 })?.id).toBe('a3');
    expect(matchCanvasPreset({ id: 'custom', widthMm: 100, heightMm: 150 })?.id).toBe('10x15');
    expect(matchCanvasPreset({ id: 'custom', widthMm: 222, heightMm: 147 })).toBeNull();
  });
});

describe('formatActualAspectRatio', () => {
  it('snaps close physical ratios to standard names', () => {
    expect(formatActualAspectRatio(100, 100)).toBe('1:1');
    expect(formatActualAspectRatio(150, 100)).toBe('3:2');
    expect(formatActualAspectRatio(100, 150)).toBe('2:3');
    expect(formatActualAspectRatio(240, 180)).toBe('4:3');
    expect(formatActualAspectRatio(180, 240)).toBe('3:4');
    expect(formatActualAspectRatio(320, 180)).toBe('16:9');
    expect(formatActualAspectRatio(180, 320)).toBe('9:16');
  });

  it('formats non-standard ratios cleanly without trailing zeros', () => {
    expect(formatActualAspectRatio(140, 100)).toBe('7:5');
    expect(formatActualAspectRatio(145, 100)).toBe('1.45:1');
    expect(formatActualAspectRatio(100, 145)).toBe('1:1.45');
    expect(formatActualAspectRatio(250, 100)).toBe('2.5:1');
  });
});
