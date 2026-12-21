import type { CanvasConfig, Frame, SnapGuide } from './types';

export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export interface SnapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapOptions {
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'gutterMm' | 'outerMarginMm'>;
  otherFrames: Frame[];
  /** Screen width/height of the rendered canvas element in CSS pixels. */
  canvasWidthPx: number;
  canvasHeightPx: number;
  thresholdPx: number;
  bypassSnap: boolean;
}

export interface SnapResult {
  rect: SnapRect;
  guides: SnapGuide[];
}

interface Candidate {
  target: number;
  delta: number;
  guide: SnapGuide;
}

/**
 * Magnetic snapping for frame dragging.
 * Snaps left/center/right and top/center/bottom edges to:
 * - canvas edges (0, 1)
 * - outer margins (mx, 1-mx; my, 1-my)
 * - canvas centerlines (0.5)
 * - other frames' edges and centers
 * - other frames' edges offset by exact physical gutter (respecting gutter by default)
 */
export function snapMoveFrame(rect: SnapRect, options: SnapOptions): SnapResult {
  if (options.bypassSnap || options.thresholdPx <= 0) {
    return { rect, guides: [] };
  }

  const { canvas, otherFrames, canvasWidthPx, canvasHeightPx, thresholdPx } = options;
  const threshX = thresholdPx / Math.max(1, canvasWidthPx);
  const threshY = thresholdPx / Math.max(1, canvasHeightPx);
  const gx = canvas.gutterMm / Math.max(0.001, canvas.widthMm);
  const gy = canvas.gutterMm / Math.max(0.001, canvas.heightMm);
  const mx = canvas.outerMarginMm / Math.max(0.001, canvas.widthMm);
  const my = canvas.outerMarginMm / Math.max(0.001, canvas.heightMm);

  const xTargets: Array<{ pos: number; kind: SnapGuide['kind']; start: number; end: number; label?: string }> = [
    { pos: 0, kind: 'canvas-edge', start: 0, end: 1 },
    { pos: 1, kind: 'canvas-edge', start: 0, end: 1 },
    { pos: 0.5, kind: 'center', start: 0, end: 1 },
  ];
  if (mx > 0) {
    xTargets.push({ pos: mx, kind: 'margin', start: 0, end: 1 });
    xTargets.push({ pos: 1 - mx, kind: 'margin', start: 0, end: 1 });
  }

  const yTargets: Array<{ pos: number; kind: SnapGuide['kind']; start: number; end: number; label?: string }> = [
    { pos: 0, kind: 'canvas-edge', start: 0, end: 1 },
    { pos: 1, kind: 'canvas-edge', start: 0, end: 1 },
    { pos: 0.5, kind: 'center', start: 0, end: 1 },
  ];
  if (my > 0) {
    yTargets.push({ pos: my, kind: 'margin', start: 0, end: 1 });
    yTargets.push({ pos: 1 - my, kind: 'margin', start: 0, end: 1 });
  }

  for (const o of otherFrames) {
    const oyStart = Math.min(o.y, rect.y);
    const oyEnd = Math.max(o.y + o.h, rect.y + rect.h);
    xTargets.push({ pos: o.x, kind: 'frame-edge', start: oyStart, end: oyEnd });
    xTargets.push({ pos: o.x + o.w, kind: 'frame-edge', start: oyStart, end: oyEnd });
    xTargets.push({ pos: o.x + o.w / 2, kind: 'frame-center', start: oyStart, end: oyEnd });

    const oxStart = Math.min(o.x, rect.x);
    const oxEnd = Math.max(o.x + o.w, rect.x + rect.w);
    yTargets.push({ pos: o.y, kind: 'frame-edge', start: oxStart, end: oxEnd });
    yTargets.push({ pos: o.y + o.h, kind: 'frame-edge', start: oxStart, end: oxEnd });
    yTargets.push({ pos: o.y + o.h / 2, kind: 'frame-center', start: oxStart, end: oxEnd });

    // Gutter-aware snapping targets
    if (gx > 0) {
      xTargets.push({
        pos: o.x + o.w + gx,
        kind: 'gutter',
        start: oyStart,
        end: oyEnd,
        label: `${canvas.gutterMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
      xTargets.push({
        pos: o.x - gx,
        kind: 'gutter',
        start: oyStart,
        end: oyEnd,
        label: `${canvas.gutterMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
    }
    if (gy > 0) {
      yTargets.push({
        pos: o.y + o.h + gy,
        kind: 'gutter',
        start: oxStart,
        end: oxEnd,
        label: `${canvas.gutterMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
      yTargets.push({
        pos: o.y - gy,
        kind: 'gutter',
        start: oxStart,
        end: oxEnd,
        label: `${canvas.gutterMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
    }
  }

  let bestX: Candidate | null = null;
  const xPoints = [
    { val: rect.x, type: 'left' as const },
    { val: rect.x + rect.w / 2, type: 'center' as const },
    { val: rect.x + rect.w, type: 'right' as const },
  ];
  for (const pt of xPoints) {
    for (const t of xTargets) {
      // Only snap frame center to center lines or frame centers (keeps edges clean)
      if (pt.type === 'center' && t.kind === 'gutter') continue;
      if (pt.type === 'center' && t.kind === 'margin') continue;
      if (pt.type === 'center' && t.kind === 'canvas-edge') continue;
      const d = t.pos - pt.val;
      if (Math.abs(d) <= threshX) {
        if (!bestX || Math.abs(d) < Math.abs(bestX.delta)) {
          bestX = {
            target: t.pos,
            delta: d,
            guide: {
              axis: 'x',
              position: t.pos,
              start: t.start,
              end: t.end,
              kind: t.kind,
              label: t.label,
            },
          };
        }
      }
    }
  }

  let bestY: Candidate | null = null;
  const yPoints = [
    { val: rect.y, type: 'top' as const },
    { val: rect.y + rect.h / 2, type: 'center' as const },
    { val: rect.y + rect.h, type: 'bottom' as const },
  ];
  for (const pt of yPoints) {
    for (const t of yTargets) {
      if (pt.type === 'center' && t.kind === 'gutter') continue;
      if (pt.type === 'center' && t.kind === 'margin') continue;
      if (pt.type === 'center' && t.kind === 'canvas-edge') continue;
      const d = t.pos - pt.val;
      if (Math.abs(d) <= threshY) {
        if (!bestY || Math.abs(d) < Math.abs(bestY.delta)) {
          bestY = {
            target: t.pos,
            delta: d,
            guide: {
              axis: 'y',
              position: t.pos,
              start: t.start,
              end: t.end,
              kind: t.kind,
              label: t.label,
            },
          };
        }
      }
    }
  }

  const nextRect: SnapRect = {
    x: bestX ? rect.x + bestX.delta : rect.x,
    y: bestY ? rect.y + bestY.delta : rect.y,
    w: rect.w,
    h: rect.h,
  };

  const guides: SnapGuide[] = [];
  if (bestX) {
    guides.push({
      ...bestX.guide,
      start: Math.min(bestX.guide.start, nextRect.y),
      end: Math.max(bestX.guide.end, nextRect.y + nextRect.h),
    });
  }
  if (bestY) {
    guides.push({
      ...bestY.guide,
      start: Math.min(bestY.guide.start, nextRect.x),
      end: Math.max(bestY.guide.end, nextRect.x + nextRect.w),
    });
  }

  // Detect equal-gap guides with neighbors for extra visual clarity
  const equalGuides = detectEqualSpacingGuides(nextRect, otherFrames, canvas);
  guides.push(...equalGuides);

  return { rect: nextRect, guides };
}

/**
 * Magnetic snapping for frame resizing (only snaps the active dragged edges).
 */
export function snapResizeFrame(
  rect: SnapRect,
  handle: ResizeHandle,
  options: SnapOptions
): SnapResult {
  if (options.bypassSnap || options.thresholdPx <= 0) {
    return { rect, guides: [] };
  }

  const { canvas, otherFrames, canvasWidthPx, canvasHeightPx, thresholdPx } = options;
  const threshX = thresholdPx / Math.max(1, canvasWidthPx);
  const threshY = thresholdPx / Math.max(1, canvasHeightPx);
  const gx = canvas.gutterMm / Math.max(0.001, canvas.widthMm);
  const gy = canvas.gutterMm / Math.max(0.001, canvas.heightMm);
  const mx = canvas.outerMarginMm / Math.max(0.001, canvas.widthMm);
  const my = canvas.outerMarginMm / Math.max(0.001, canvas.heightMm);

  const dragW = handle.includes('w');
  const dragE = handle.includes('e');
  const dragN = handle.includes('n');
  const dragS = handle.includes('s');

  const xTargets: Array<{ pos: number; kind: SnapGuide['kind']; label?: string }> = [
    { pos: 0, kind: 'canvas-edge' },
    { pos: 1, kind: 'canvas-edge' },
    { pos: 0.5, kind: 'center' },
  ];
  if (mx > 0) {
    xTargets.push({ pos: mx, kind: 'margin' }, { pos: 1 - mx, kind: 'margin' });
  }
  const yTargets: Array<{ pos: number; kind: SnapGuide['kind']; label?: string }> = [
    { pos: 0, kind: 'canvas-edge' },
    { pos: 1, kind: 'canvas-edge' },
    { pos: 0.5, kind: 'center' },
  ];
  if (my > 0) {
    yTargets.push({ pos: my, kind: 'margin' }, { pos: 1 - my, kind: 'margin' });
  }

  for (const o of otherFrames) {
    xTargets.push({ pos: o.x, kind: 'frame-edge' }, { pos: o.x + o.w, kind: 'frame-edge' });
    yTargets.push({ pos: o.y, kind: 'frame-edge' }, { pos: o.y + o.h, kind: 'frame-edge' });
    if (gx > 0) {
      xTargets.push(
        { pos: o.x + o.w + gx, kind: 'gutter', label: `${canvas.gutterMm} mm` },
        { pos: o.x - gx, kind: 'gutter', label: `${canvas.gutterMm} mm` }
      );
    }
    if (gy > 0) {
      yTargets.push(
        { pos: o.y + o.h + gy, kind: 'gutter', label: `${canvas.gutterMm} mm` },
        { pos: o.y - gy, kind: 'gutter', label: `${canvas.gutterMm} mm` }
      );
    }
  }

  let { x, y, w, h } = rect;
  const guides: SnapGuide[] = [];
  const minW = 0.04;
  const minH = 0.04;

  if (dragW) {
    let best: Candidate | null = null;
    for (const t of xTargets) {
      const d = t.pos - x;
      if (Math.abs(d) <= threshX && w - d >= minW) {
        if (!best || Math.abs(d) < Math.abs(best.delta)) {
          best = {
            target: t.pos,
            delta: d,
            guide: { axis: 'x', position: t.pos, start: 0, end: 1, kind: t.kind, label: t.label },
          };
        }
      }
    }
    if (best) {
      x += best.delta;
      w -= best.delta;
      guides.push(best.guide);
    }
  }

  if (dragE) {
    const right = x + w;
    let best: Candidate | null = null;
    for (const t of xTargets) {
      const d = t.pos - right;
      if (Math.abs(d) <= threshX && w + d >= minW) {
        if (!best || Math.abs(d) < Math.abs(best.delta)) {
          best = {
            target: t.pos,
            delta: d,
            guide: { axis: 'x', position: t.pos, start: 0, end: 1, kind: t.kind, label: t.label },
          };
        }
      }
    }
    if (best) {
      w += best.delta;
      guides.push(best.guide);
    }
  }

  if (dragN) {
    let best: Candidate | null = null;
    for (const t of yTargets) {
      const d = t.pos - y;
      if (Math.abs(d) <= threshY && h - d >= minH) {
        if (!best || Math.abs(d) < Math.abs(best.delta)) {
          best = {
            target: t.pos,
            delta: d,
            guide: { axis: 'y', position: t.pos, start: 0, end: 1, kind: t.kind, label: t.label },
          };
        }
      }
    }
    if (best) {
      y += best.delta;
      h -= best.delta;
      guides.push(best.guide);
    }
  }

  if (dragS) {
    const bottom = y + h;
    let best: Candidate | null = null;
    for (const t of yTargets) {
      const d = t.pos - bottom;
      if (Math.abs(d) <= threshY && h + d >= minH) {
        if (!best || Math.abs(d) < Math.abs(best.delta)) {
          best = {
            target: t.pos,
            delta: d,
            guide: { axis: 'y', position: t.pos, start: 0, end: 1, kind: t.kind, label: t.label },
          };
        }
      }
    }
    if (best) {
      h += best.delta;
      guides.push(best.guide);
    }
  }

  return { rect: { x, y, w, h }, guides };
}

function detectEqualSpacingGuides(
  rect: SnapRect,
  others: Frame[],
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>
): SnapGuide[] {
  const guides: SnapGuide[] = [];
  const tolMm = 0.6;

  // Check horizontal neighbors whose vertical range overlaps rect
  const hNeighbors = others
    .filter((o) => Math.min(o.y + o.h, rect.y + rect.h) - Math.max(o.y, rect.y) > 0.02)
    .sort((a, b) => a.x - b.x);

  const leftNeighbor = [...hNeighbors].reverse().find((o) => o.x + o.w <= rect.x + 0.002);
  const rightNeighbor = hNeighbors.find((o) => o.x >= rect.x + rect.w - 0.002);

  if (leftNeighbor && rightNeighbor) {
    const gapLeftMm = (rect.x - (leftNeighbor.x + leftNeighbor.w)) * canvas.widthMm;
    const gapRightMm = (rightNeighbor.x - (rect.x + rect.w)) * canvas.widthMm;
    if (gapLeftMm > 0.5 && Math.abs(gapLeftMm - gapRightMm) <= tolMm) {
      const midY = rect.y + rect.h / 2;
      guides.push({
        axis: 'y',
        position: midY,
        start: leftNeighbor.x + leftNeighbor.w,
        end: rect.x,
        kind: 'equal-gap',
        label: `${gapLeftMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
      guides.push({
        axis: 'y',
        position: midY,
        start: rect.x + rect.w,
        end: rightNeighbor.x,
        kind: 'equal-gap',
        label: `${gapRightMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
    }
  }

  // Check vertical neighbors whose horizontal range overlaps rect
  const vNeighbors = others
    .filter((o) => Math.min(o.x + o.w, rect.x + rect.w) - Math.max(o.x, rect.x) > 0.02)
    .sort((a, b) => a.y - b.y);

  const topNeighbor = [...vNeighbors].reverse().find((o) => o.y + o.h <= rect.y + 0.002);
  const bottomNeighbor = vNeighbors.find((o) => o.y >= rect.y + rect.h - 0.002);

  if (topNeighbor && bottomNeighbor) {
    const gapTopMm = (rect.y - (topNeighbor.y + topNeighbor.h)) * canvas.heightMm;
    const gapBottomMm = (bottomNeighbor.y - (rect.y + rect.h)) * canvas.heightMm;
    if (gapTopMm > 0.5 && Math.abs(gapTopMm - gapBottomMm) <= tolMm) {
      const midX = rect.x + rect.w / 2;
      guides.push({
        axis: 'x',
        position: midX,
        start: topNeighbor.y + topNeighbor.h,
        end: rect.y,
        kind: 'equal-gap',
        label: `${gapTopMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
      guides.push({
        axis: 'x',
        position: midX,
        start: rect.y + rect.h,
        end: bottomNeighbor.y,
        kind: 'equal-gap',
        label: `${gapBottomMm.toFixed(1).replace(/\.0$/, '')} mm`,
      });
    }
  }

  return guides;
}
