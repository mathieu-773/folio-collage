import type { CanvasConfig, Frame } from './types';

/** Re-solve existing frame geometry for a gutter / outer-margin change.
 *
 * Template pages re-solve exactly from their template slots (callers do
 * that first). Everything else with placed photos — Smart Compose (BSP),
 * harmonious, manual arrangements — used to keep its old geometry, so a
 * gutter change visibly did nothing. Here the layout is re-solved as a
 * guillotine partition: recursively find a full-span split (a gutter
 * corridor separating two frame groups), keep the split ratio, and lay
 * the groups out again with the NEW gutter inside the NEW outer margin.
 * Leaves keep their relative inset within their cell, so manual offsets
 * survive. Layouts with no guillotine structure (overlaps) fall back to
 * an affine remap of the old content box onto the new one.
 * Frame images/crops are never touched — only x/y/w/h. */

interface Box { x: number; y: number; w: number; h: number }
const EPS = 1e-6;
const TOUCH_EPS = 5e-4;

function contentBox(c: CanvasConfig): Box {
  const mx = c.outerMarginMm / Math.max(0.001, c.widthMm);
  const my = c.outerMarginMm / Math.max(0.001, c.heightMm);
  return { x: mx, y: my, w: Math.max(0.01, 1 - 2 * mx), h: Math.max(0.01, 1 - 2 * my) };
}

function affine(f: Frame, from: Box, to: Box): Frame {
  return {
    ...f,
    x: to.x + ((f.x - from.x) / from.w) * to.w,
    y: to.y + ((f.y - from.y) / from.h) * to.h,
    w: (f.w / from.w) * to.w,
    h: (f.h / from.h) * to.h,
  };
}

interface Split {
  axis: 'x' | 'y';
  /** Old-coordinate corridor [gapStart, gapEnd] separating the groups. */
  gapStart: number;
  gapEnd: number;
  first: Frame[];
  second: Frame[];
}

/** Best full-span split along one axis: a corridor no frame crosses.
 * Prefers the widest positive corridor, and also detects edge-to-edge
 * zero-gutter seams (within TOUCH_EPS) so increasing gutter from 0 mm works. */
function findSplit(frames: Frame[], axis: 'x' | 'y'): Split | null {
  const start = (f: Frame) => (axis === 'x' ? f.x : f.y);
  const end = (f: Frame) => (axis === 'x' ? f.x + f.w : f.y + f.h);
  const sorted = [...frames].sort((a, b) => start(a) - start(b));
  let bestGap: Split | null = null;
  let bestTouch: Split | null = null;
  let maxEnd = -Infinity;
  for (let i = 0; i < sorted.length - 1; i++) {
    maxEnd = Math.max(maxEnd, end(sorted[i]));
    const nextStart = start(sorted[i + 1]);
    if (nextStart > maxEnd + EPS) {
      const gap = nextStart - maxEnd;
      if (!bestGap || gap > bestGap.gapEnd - bestGap.gapStart) {
        bestGap = {
          axis, gapStart: maxEnd, gapEnd: nextStart,
          first: sorted.slice(0, i + 1), second: sorted.slice(i + 1),
        };
      }
    } else if (nextStart >= maxEnd - TOUCH_EPS) {
      const mid = (maxEnd + nextStart) / 2;
      if (!bestTouch) {
        bestTouch = {
          axis, gapStart: mid, gapEnd: mid,
          first: sorted.slice(0, i + 1), second: sorted.slice(i + 1),
        };
      }
    }
  }
  return bestGap ?? bestTouch;
}

function solve(
  frames: Frame[], oldBox: Box, newBox: Box, gx: number, gy: number,
  out: Map<string, Frame>,
): void {
  if (frames.length === 1) {
    out.set(frames[0].id, affine(frames[0], oldBox, newBox));
    return;
  }
  const sx = findSplit(frames, 'x');
  const sy = findSplit(frames, 'y');
  // Prefer the split whose corridor is widest relative to its axis —
  // that is the structural gutter; the other direction is usually a
  // sub-split inside one side and will be found on recursion.
  const score = (s: Split | null) =>
    s ? (s.gapEnd - s.gapStart) / (s.axis === 'x' ? oldBox.w : oldBox.h) : -1;
  const split = score(sx) >= score(sy) ? sx : sy;
  if (!split) {
    for (const f of frames) out.set(f.id, affine(f, oldBox, newBox));
    return;
  }
  if (split.axis === 'x') {
    const oldFirstW = split.gapStart - oldBox.x;
    const oldSecondX = split.gapEnd;
    const oldSecondW = oldBox.x + oldBox.w - oldSecondX;
    const avail = Math.max(0.01, newBox.w - gx);
    const firstW = avail * (oldFirstW / Math.max(EPS, oldFirstW + oldSecondW));
    solve(split.first,
      { ...oldBox, w: oldFirstW },
      { ...newBox, w: firstW }, gx, gy, out);
    solve(split.second,
      { ...oldBox, x: oldSecondX, w: oldSecondW },
      { ...newBox, x: newBox.x + firstW + gx, w: avail - firstW }, gx, gy, out);
  } else {
    const oldFirstH = split.gapStart - oldBox.y;
    const oldSecondY = split.gapEnd;
    const oldSecondH = oldBox.y + oldBox.h - oldSecondY;
    const avail = Math.max(0.01, newBox.h - gy);
    const firstH = avail * (oldFirstH / Math.max(EPS, oldFirstH + oldSecondH));
    solve(split.first,
      { ...oldBox, h: oldFirstH },
      { ...newBox, h: firstH }, gx, gy, out);
    solve(split.second,
      { ...oldBox, y: oldSecondY, h: oldSecondH },
      { ...newBox, y: newBox.y + firstH + gy, h: avail - firstH }, gx, gy, out);
  }
}

export function spacingChanged(a: CanvasConfig, b: CanvasConfig): boolean {
  return a.gutterMm !== b.gutterMm || a.outerMarginMm !== b.outerMarginMm;
}

/** New frame rects for `next` canvas spacing; same order, images intact. */
export function reflowFramesForSpacing(
  frames: Frame[], prev: CanvasConfig, next: CanvasConfig,
): Frame[] {
  if (!frames.length || !spacingChanged(prev, next)) return frames;
  const gx = next.gutterMm / Math.max(0.001, next.widthMm);
  const gy = next.gutterMm / Math.max(0.001, next.heightMm);
  const out = new Map<string, Frame>();
  solve(frames, contentBox(prev), contentBox(next), gx, gy, out);
  return frames.map((f) => out.get(f.id) ?? f);
}
