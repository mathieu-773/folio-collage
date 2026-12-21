import { describe, expect, it } from 'vitest';
import { fuzzyMatch } from '../../shared/fuzzy';
import { snapMoveFrame, snapResizeFrame } from '../../shared/snapping';
import {
  beginTransaction,
  commitTransaction,
  createHistoryState,
  pushHistory,
  redoHistory,
  undoHistory,
  updateDraft,
} from '../../src/state/history';
import type { Frame } from '../../shared/types';

const canvas = { widthMm: 200, heightMm: 200, gutterMm: 4, outerMarginMm: 4 };

describe('Snapping, Fuzzy Search & History', () => {
  it('snaps frame edge to neighbor plus exact physical gutter, and bypasses when Shift/Ctrl active', () => {
    const other: Frame = {
      id: 'o',
      x: 0.02,
      y: 0.02,
      w: 0.4,
      h: 0.4,
      zIndex: 1,
      cornerRadiusMm: 0,
      aspectLock: 'free',
      image: null,
    };
    const expectedX = other.x + other.w + canvas.gutterMm / canvas.widthMm; // 0.44
    const snapped = snapMoveFrame(
      { x: expectedX + 0.004, y: 0.02, w: 0.4, h: 0.4 },
      {
        canvas,
        otherFrames: [other],
        canvasWidthPx: 1000,
        canvasHeightPx: 1000,
        thresholdPx: 8,
        bypassSnap: false,
      }
    );
    expect(snapped.rect.x).toBeCloseTo(expectedX, 4);
    expect(snapped.guides.some((g) => g.kind === 'gutter')).toBe(true);

    const bypassed = snapMoveFrame(
      { x: expectedX + 0.004, y: 0.02, w: 0.4, h: 0.4 },
      {
        canvas,
        otherFrames: [other],
        canvasWidthPx: 1000,
        canvasHeightPx: 1000,
        thresholdPx: 8,
        bypassSnap: true,
      }
    );
    expect(bypassed.rect.x).toBeCloseTo(expectedX + 0.004, 4);
    expect(bypassed.guides.length).toBe(0);

    const resized = snapResizeFrame(
      { x: 0.5, y: 0.02, w: 0.476, h: 0.4 },
      'e',
      {
        canvas,
        otherFrames: [],
        canvasWidthPx: 1000,
        canvasHeightPx: 1000,
        thresholdPx: 8,
        bypassSnap: false,
      }
    );
    expect(resized.rect.x + resized.rect.w).toBeCloseTo(1 - 0.02, 4);
  });

  it('fuzzy matcher finds subsequences and scores exact substrings higher', () => {
    const exact = fuzzyMatch('zermatt', '2026-08-alps/DSC_20260812_zermatt_matterhorn.jpg');
    const subseq = fuzzyMatch('zrmt', '2026-08-alps/DSC_20260812_zermatt_matterhorn.jpg');
    const miss = fuzzyMatch('tokyo', '2026-08-alps/DSC_20260812_zermatt_matterhorn.jpg');
    expect(exact.matches).toBe(true);
    expect(subseq.matches).toBe(true);
    expect(exact.score).toBeGreaterThan(subseq.score);
    expect(miss.matches).toBe(false);
  });

  it('undo/redo supports transactions and rapid coalescing', () => {
    let h = createHistoryState({ val: 0 });
    h = pushHistory(h, { val: 1 }, 'Set 1', 'nudge', 100);
    h = pushHistory(h, { val: 2 }, 'Set 2', 'nudge', 200);
    expect(h.past.length).toBe(1); // Coalesced within 400ms!
    expect(h.present.val).toBe(2);

    h = beginTransaction(h, 'Drag');
    h = updateDraft(h, { val: 5 });
    h = updateDraft(h, { val: 10 });
    h = commitTransaction(h);
    expect(h.present.val).toBe(10);
    expect(h.past.length).toBe(2);

    const u1 = undoHistory(h);
    expect(u1.state.present.val).toBe(2);
    expect(u1.undoneLabel).toBe('Drag');

    const r1 = redoHistory(u1.state);
    expect(r1.state.present.val).toBe(10);
  });
});
