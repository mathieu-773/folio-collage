import { createDefaultFrameImage } from './geometry';
import type { CanvasConfig, Frame, LayoutTemplate, PhotoItem, TemplateSlot } from './types';

function makeGrid(
  cols: number,
  rows: number,
  canvas: CanvasConfig,
  colWeights?: number[],
  rowWeights?: number[]
): TemplateSlot[] {
  const mx = canvas.outerMarginMm / Math.max(0.001, canvas.widthMm);
  const my = canvas.outerMarginMm / Math.max(0.001, canvas.heightMm);
  const gx = canvas.gutterMm / Math.max(0.001, canvas.widthMm);
  const gy = canvas.gutterMm / Math.max(0.001, canvas.heightMm);

  const cw = colWeights ?? Array(cols).fill(1);
  const rw = rowWeights ?? Array(rows).fill(1);
  const sumC = cw.reduce((a, b) => a + b, 0);
  const sumR = rw.reduce((a, b) => a + b, 0);

  const availW = Math.max(0.05, 1 - 2 * mx - gx * (cols - 1));
  const availH = Math.max(0.05, 1 - 2 * my - gy * (rows - 1));

  const slots: TemplateSlot[] = [];
  let y = my;
  for (let r = 0; r < rows; r++) {
    const h = availH * (rw[r] / sumR);
    let x = mx;
    for (let c = 0; c < cols; c++) {
      const w = availW * (cw[c] / sumC);
      slots.push({ x, y, w, h });
      x += w + gx;
    }
    y += h + gy;
  }
  return slots;
}

function innerBounds(canvas: CanvasConfig) {
  const mx = canvas.outerMarginMm / Math.max(0.001, canvas.widthMm);
  const my = canvas.outerMarginMm / Math.max(0.001, canvas.heightMm);
  const gx = canvas.gutterMm / Math.max(0.001, canvas.widthMm);
  const gy = canvas.gutterMm / Math.max(0.001, canvas.heightMm);
  return {
    mx,
    my,
    gx,
    gy,
    w: Math.max(0.05, 1 - 2 * mx),
    h: Math.max(0.05, 1 - 2 * my),
  };
}

export const LAYOUT_TEMPLATES: LayoutTemplate[] = [
  {
    id: 'single-full',
    name: 'Full Single',
    category: 'Classic',
    frameCount: 1,
    description: 'Single focal photograph framed by uniform margin',
    build: (c) => makeGrid(1, 1, c),
  },
  {
    id: 'duo-horizontal',
    name: 'Side by Side',
    category: 'Classic',
    frameCount: 2,
    description: 'Balanced 2-column diptych',
    build: (c) => makeGrid(2, 1, c),
  },
  {
    id: 'duo-vertical',
    name: 'Stacked Duo',
    category: 'Classic',
    frameCount: 2,
    description: 'Two wide frames stacked vertically',
    build: (c) => makeGrid(1, 2, c),
  },
  {
    id: 'hero-side-duo',
    name: 'Hero + Side Pair',
    category: 'Editorial',
    frameCount: 3,
    description: 'Large left hero paired with two stacked right frames',
    build: (c) => {
      const b = innerBounds(c);
      const heroW = (b.w - b.gx) * 0.62;
      const sideW = b.w - b.gx - heroW;
      const sideH = (b.h - b.gy) / 2;
      return [
        { x: b.mx, y: b.my, w: heroW, h: b.h },
        { x: b.mx + heroW + b.gx, y: b.my, w: sideW, h: sideH },
        { x: b.mx + heroW + b.gx, y: b.my + sideH + b.gy, w: sideW, h: sideH },
      ];
    },
  },
  {
    id: 'hero-top-duo',
    name: 'Banner + Duo',
    category: 'Editorial',
    frameCount: 3,
    description: 'Panoramic top feature above two equal frames',
    build: (c) => {
      const b = innerBounds(c);
      const topH = (b.h - b.gy) * 0.58;
      const botH = b.h - b.gy - topH;
      const halfW = (b.w - b.gx) / 2;
      return [
        { x: b.mx, y: b.my, w: b.w, h: topH },
        { x: b.mx, y: b.my + topH + b.gy, w: halfW, h: botH },
        { x: b.mx + halfW + b.gx, y: b.my + topH + b.gy, w: halfW, h: botH },
      ];
    },
  },
  {
    id: 'triptych',
    name: 'Triptych',
    category: 'Classic',
    frameCount: 3,
    description: 'Three crisp vertical panels',
    build: (c) => makeGrid(3, 1, c),
  },
  {
    id: 'grid-2x2',
    name: '2 × 2 Grid',
    category: 'Grid',
    frameCount: 4,
    description: 'Classic four-up balanced grid',
    build: (c) => makeGrid(2, 2, c),
  },
  {
    id: 'feature-strip-3',
    name: 'Hero + 3 Strip',
    category: 'Editorial',
    frameCount: 4,
    description: 'Prominent top frame anchored by a bottom triple strip',
    build: (c) => {
      const b = innerBounds(c);
      const topH = (b.h - b.gy) * 0.64;
      const botH = b.h - b.gy - topH;
      const colW = (b.w - 2 * b.gx) / 3;
      return [
        { x: b.mx, y: b.my, w: b.w, h: topH },
        { x: b.mx, y: b.my + topH + b.gy, w: colW, h: botH },
        { x: b.mx + colW + b.gx, y: b.my + topH + b.gy, w: colW, h: botH },
        { x: b.mx + 2 * (colW + b.gx), y: b.my + topH + b.gy, w: colW, h: botH },
      ];
    },
  },
  {
    id: 'feature-side-3',
    name: 'Hero + 3 Column',
    category: 'Editorial',
    frameCount: 4,
    description: 'Wide main image with a vertical strip of three frames',
    build: (c) => {
      const b = innerBounds(c);
      const leftW = (b.w - b.gx) * 0.68;
      const rightW = b.w - b.gx - leftW;
      const rowH = (b.h - 2 * b.gy) / 3;
      return [
        { x: b.mx, y: b.my, w: leftW, h: b.h },
        { x: b.mx + leftW + b.gx, y: b.my, w: rightW, h: rowH },
        { x: b.mx + leftW + b.gx, y: b.my + rowH + b.gy, w: rightW, h: rowH },
        { x: b.mx + leftW + b.gx, y: b.my + 2 * (rowH + b.gy), w: rightW, h: rowH },
      ];
    },
  },
  {
    id: 'editorial-5',
    name: 'Editorial 5',
    category: 'Editorial',
    frameCount: 5,
    description: '2-up upper row over a balanced 3-up lower row',
    build: (c) => {
      const b = innerBounds(c);
      const row1H = (b.h - b.gy) * 0.56;
      const row2H = b.h - b.gy - row1H;
      const w2 = (b.w - b.gx) / 2;
      const w3 = (b.w - 2 * b.gx) / 3;
      return [
        { x: b.mx, y: b.my, w: w2 * 1.15, h: row1H },
        { x: b.mx + w2 * 1.15 + b.gx, y: b.my, w: b.w - b.gx - w2 * 1.15, h: row1H },
        { x: b.mx, y: b.my + row1H + b.gy, w: w3, h: row2H },
        { x: b.mx + w3 + b.gx, y: b.my + row1H + b.gy, w: w3, h: row2H },
        { x: b.mx + 2 * (w3 + b.gx), y: b.my + row1H + b.gy, w: w3, h: row2H },
      ];
    },
  },
  {
    id: 'asymmetric-5',
    name: 'Asymmetric 5',
    category: 'Editorial',
    frameCount: 5,
    description: 'Central hero framed by flanking portrait and detail slots',
    build: (c) => {
      const b = innerBounds(c);
      const colW1 = (b.w - 2 * b.gx) * 0.27;
      const colW2 = (b.w - 2 * b.gx) * 0.46;
      const colW3 = b.w - 2 * b.gx - colW1 - colW2;
      const halfH = (b.h - b.gy) / 2;
      return [
        { x: b.mx + colW1 + b.gx, y: b.my, w: colW2, h: b.h },
        { x: b.mx, y: b.my, w: colW1, h: halfH },
        { x: b.mx, y: b.my + halfH + b.gy, w: colW1, h: halfH },
        { x: b.mx + colW1 + colW2 + 2 * b.gx, y: b.my, w: colW3, h: halfH },
        { x: b.mx + colW1 + colW2 + 2 * b.gx, y: b.my + halfH + b.gy, w: colW3, h: halfH },
      ];
    },
  },
  {
    id: 'grid-3x2',
    name: '3 × 2 Calendar',
    category: 'Grid',
    frameCount: 6,
    description: 'Classic six-photo annual calendar spread',
    build: (c) => makeGrid(3, 2, c),
  },
  {
    id: 'center-hero-6',
    name: 'Center Hero 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Large double-height anchor surrounded by 5 companions',
    build: (c) => {
      const b = innerBounds(c);
      const wCol = (b.w - 2 * b.gx) / 3;
      const hRow = (b.h - 2 * b.gy) / 3;
      return [
        { x: b.mx, y: b.my, w: wCol * 2 + b.gx, h: hRow * 2 + b.gy },
        { x: b.mx + 2 * (wCol + b.gx), y: b.my, w: wCol, h: hRow },
        { x: b.mx + 2 * (wCol + b.gx), y: b.my + hRow + b.gy, w: wCol, h: hRow },
        { x: b.mx, y: b.my + 2 * (hRow + b.gy), w: wCol, h: hRow },
        { x: b.mx + wCol + b.gx, y: b.my + 2 * (hRow + b.gy), w: wCol, h: hRow },
        { x: b.mx + 2 * (wCol + b.gx), y: b.my + 2 * (hRow + b.gy), w: wCol, h: hRow },
      ];
    },
  },
  {
    id: 'overlap-stack',
    name: 'Layered Stack',
    category: 'Overlap',
    frameCount: 4,
    description: 'Overlapping editorial stack showcasing z-index layering',
    build: () => [
      { x: 0.04, y: 0.06, w: 0.54, h: 0.62, zIndex: 1 },
      { x: 0.44, y: 0.09, w: 0.52, h: 0.50, zIndex: 2 },
      { x: 0.14, y: 0.46, w: 0.40, h: 0.48, zIndex: 3 },
      { x: 0.50, y: 0.42, w: 0.46, h: 0.52, zIndex: 4 },
    ],
  },
  {
    id: 'gallery-8',
    name: 'Gallery 8 Mosaic',
    category: 'Editorial',
    frameCount: 8,
    description: 'Two generous hero photos paired with six balanced tiles',
    build: (c) => {
      const b = innerBounds(c);
      const colW = (b.w - 3 * b.gx) / 4;
      const rowH = (b.h - 2 * b.gy) / 3;
      return [
        { x: b.mx, y: b.my, w: colW * 2 + b.gx, h: rowH * 2 + b.gy },
        { x: b.mx + 2 * (colW + b.gx), y: b.my, w: colW, h: rowH },
        { x: b.mx + 3 * (colW + b.gx), y: b.my, w: colW, h: rowH },
        { x: b.mx + 2 * (colW + b.gx), y: b.my + rowH + b.gy, w: colW * 2 + b.gx, h: rowH },
        { x: b.mx, y: b.my + 2 * (rowH + b.gy), w: colW, h: rowH },
        { x: b.mx + colW + b.gx, y: b.my + 2 * (rowH + b.gy), w: colW, h: rowH },
        { x: b.mx + 2 * (colW + b.gx), y: b.my + 2 * (rowH + b.gy), w: colW, h: rowH },
        { x: b.mx + 3 * (colW + b.gx), y: b.my + 2 * (rowH + b.gy), w: colW, h: rowH },
      ];
    },
  },
  {
    id: 'grid-3x3',
    name: '3 × 3 Grid',
    category: 'Grid',
    frameCount: 9,
    description: 'Uniform nine-frame mosaic grid',
    build: (c) => makeGrid(3, 3, c),
  },
];

let frameIdSeq = 1;
export function createFrameId(): string {
  return `frame_${Date.now().toString(36)}_${(frameIdSeq++).toString(36)}`;
}

export function slotsToFrames(slots: TemplateSlot[], existingIds?: string[]): Frame[] {
  return slots.map((s, idx) => ({
    id: existingIds?.[idx] ?? createFrameId(),
    x: s.x,
    y: s.y,
    w: s.w,
    h: s.h,
    zIndex: s.zIndex ?? idx + 1,
    cornerRadiusMm: s.cornerRadiusMm ?? 0,
    aspectLock: 'free',
    image: null,
  }));
}

/**
 * Applies a new set of template slots while preserving already-placed photos
 * (and their rotation/crop settings when kept). If autoMatchOrientation is true,
 * solves minimum-crop assignment pairing landscape photos to landscape slots
 * and portrait photos to portrait slots.
 */
export function applyLayoutPreservingPhotos(
  newSlots: TemplateSlot[],
  existingFrames: Frame[],
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>,
  photosById: Record<string, PhotoItem | undefined>,
  autoMatchOrientation = false,
  preserveFrameIds = false
): Frame[] {
  const placedImages = existingFrames
    .filter((f) => f.image !== null)
    .map((f) => f.image!);

  const frames: Frame[] = newSlots.map((s, idx) => ({
    id: preserveFrameIds && existingFrames[idx] ? existingFrames[idx].id : createFrameId(),
    x: s.x,
    y: s.y,
    w: s.w,
    h: s.h,
    zIndex: s.zIndex ?? idx + 1,
    cornerRadiusMm: s.cornerRadiusMm ?? existingFrames[idx]?.cornerRadiusMm ?? 0,
    aspectLock: 'free',
    image: null,
  }));

  if (placedImages.length === 0) return frames;

  if (!autoMatchOrientation || placedImages.length === 1 || frames.length === 1) {
    for (let i = 0; i < Math.min(frames.length, placedImages.length); i++) {
      frames[i].image = { ...placedImages[i] };
    }
    return frames;
  }

  // Optimal assignment minimizing sum of |ln(photoRatio / slotRatio)|
  // Use exact Hungarian/DP for <= 10 items, greedy optimal fallback above 10.
  const nSlots = frames.length;
  const nPhotos = Math.min(placedImages.length, nSlots);

  const slotRatios = frames.map(
    (f) => (f.w * canvas.widthMm) / Math.max(0.001, f.h * canvas.heightMm)
  );
  const photoRatios = placedImages.slice(0, nPhotos).map((img) => {
    const p = photosById[img.photoId];
    if (!p) return 1;
    const isRotated = img.rotation90 === 90 || img.rotation90 === 270;
    return isRotated ? p.height / Math.max(1, p.width) : p.width / Math.max(1, p.height);
  });

  const cost = (pi: number, si: number) => Math.abs(Math.log(photoRatios[pi] / slotRatios[si]));

  const assignment = assignMinCost(nPhotos, nSlots, cost);
  for (let pi = 0; pi < assignment.length; pi++) {
    const si = assignment[pi];
    if (si >= 0 && si < frames.length) {
      frames[si].image = { ...placedImages[pi] };
    }
  }
  return frames;
}

/**
 * Hungarian algorithm (Kuhn-Munkres) for rectangular min-cost assignment (rows <= cols).
 * Returns column index assigned to each row.
 */
function assignMinCost(nRows: number, nCols: number, costFn: (r: number, c: number) => number): number[] {
  const n = Math.max(nRows, nCols);
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (!used[j]) {
          const cij = i0 <= nRows && j <= nCols ? costFn(i0 - 1, j - 1) : 0;
          const cur = cij - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const res = new Array<number>(nRows).fill(-1);
  for (let j = 1; j <= n; j++) {
    if (p[j] >= 1 && p[j] <= nRows && j <= nCols) {
      res[p[j] - 1] = j - 1;
    }
  }
  return res;
}
