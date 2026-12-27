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

/**
 * Column layout: each column has a width weight and a stack of row weights.
 * Unequal column widths / row splits give masonry-style variety while staying
 * a clean non-overlapping partition with exact gutters.
 */
function makeColumns(
  canvas: CanvasConfig,
  cols: Array<{ weight: number; rows: number[] }>
): TemplateSlot[] {
  const b = innerBounds(canvas);
  const sumW = cols.reduce((a, c) => a + c.weight, 0);
  const availW = Math.max(0.05, b.w - b.gx * (cols.length - 1));
  const slots: TemplateSlot[] = [];
  let x = b.mx;
  for (const col of cols) {
    const w = availW * (col.weight / sumW);
    const sumR = col.rows.reduce((a, r) => a + r, 0);
    const availH = Math.max(0.05, b.h - b.gy * (col.rows.length - 1));
    let y = b.my;
    for (const rw of col.rows) {
      const h = availH * (rw / sumR);
      slots.push({ x, y, w, h });
      y += h + b.gy;
    }
    x += w + b.gx;
  }
  return slots;
}

/** Row layout: each row has a height weight and a set of column weights. */
function makeRows(
  canvas: CanvasConfig,
  rows: Array<{ weight: number; cols: number[] }>
): TemplateSlot[] {
  const b = innerBounds(canvas);
  const sumH = rows.reduce((a, r) => a + r.weight, 0);
  const availH = Math.max(0.05, b.h - b.gy * (rows.length - 1));
  const slots: TemplateSlot[] = [];
  let y = b.my;
  for (const row of rows) {
    const h = availH * (row.weight / sumH);
    const sumC = row.cols.reduce((a, c) => a + c, 0);
    const availW = Math.max(0.05, b.w - b.gx * (row.cols.length - 1));
    let x = b.mx;
    for (const cw of row.cols) {
      const w = availW * (cw / sumC);
      slots.push({ x, y, w, h });
      x += w + b.gx;
    }
    y += h + b.gy;
  }
  return slots;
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
  // ---- Added variety pack (non-overlapping; overlap stays a manual move) ----
  {
    id: 'duo-uneven',
    name: 'Uneven Duo',
    category: 'Editorial',
    frameCount: 2,
    description: 'Dominant hero beside a narrow companion column',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.9, rows: [1] },
        { weight: 1, rows: [1] },
      ]),
  },
  {
    id: 'triple-stack',
    name: 'Triple Stack',
    category: 'Classic',
    frameCount: 3,
    description: 'Three wide frames stacked for portrait pages',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [1] },
        { weight: 1, cols: [1] },
        { weight: 1, cols: [1] },
      ]),
  },
  {
    id: 'film-strip-4',
    name: 'Film Strip',
    category: 'Editorial',
    frameCount: 4,
    description: 'Four frames in a centered band with breathing room above and below',
    build: (c) => {
      const b = innerBounds(c);
      const bandH = b.h * 0.62;
      const y = b.my + (b.h - bandH) / 2;
      const colW = (b.w - 3 * b.gx) / 4;
      return [0, 1, 2, 3].map((i) => ({
        x: b.mx + i * (colW + b.gx),
        y,
        w: colW,
        h: bandH,
      }));
    },
  },
  {
    id: 'hero-corner-5',
    name: 'Hero Corner 5',
    category: 'Editorial',
    frameCount: 5,
    description: 'Small top trio anchored by a large bottom-right hero',
    build: (c) =>
      makeRows(c, [
        { weight: 0.72, cols: [1, 1, 1] },
        { weight: 1.28, cols: [0.62, 1.5] },
      ]),
  },
  {
    id: 'center-column-5',
    name: 'Center Column 5',
    category: 'Editorial',
    frameCount: 5,
    description: 'Tall central hero flanked by stacked pairs',
    build: (c) =>
      makeColumns(c, [
        { weight: 1, rows: [1, 1] },
        { weight: 1.45, rows: [1] },
        { weight: 1, rows: [1, 1] },
      ]),
  },
  {
    id: 'wide-narrow-6',
    name: 'Wide / Narrow 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Alternating wide and narrow rows for rhythm',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [2.2, 1] },
        { weight: 1, cols: [1, 2.2] },
        { weight: 1, cols: [2.2, 1] },
      ]),
  },
  {
    id: 'offset-columns-6',
    name: 'Offset Columns 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Three columns with staggered splits, no two seams line up',
    build: (c) =>
      makeColumns(c, [
        { weight: 1, rows: [1.55, 1] },
        { weight: 1, rows: [1, 1.55] },
        { weight: 1, rows: [1.55, 1] },
      ]),
  },
  {
    id: 'masonry-7',
    name: 'Masonry 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Unequal columns and stacks, scrapbook-style but tidy',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.18, rows: [1.45, 1] },
        { weight: 0.84, rows: [1, 1, 1] },
        { weight: 1, rows: [1, 1.45] },
      ]),
  },
  {
    id: 'gallery-frame-7',
    name: 'Gallery Frame 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Central hero bordered by six smaller tiles',
    build: (c) =>
      makeRows(c, [
        { weight: 0.52, cols: [1, 1] },
        { weight: 1.45, cols: [0.55, 1.45, 0.55] },
        { weight: 0.52, cols: [1, 1] },
      ]),
  },
  {
    id: 'editorial-7',
    name: 'Editorial 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Hero pair over a trio over a closing pair',
    build: (c) =>
      makeRows(c, [
        { weight: 1.3, cols: [1.6, 1] },
        { weight: 1, cols: [1, 1, 1] },
        { weight: 0.85, cols: [1, 1] },
      ]),
  },
  {
    id: 'calendar-month-8',
    name: 'Calendar Month 8',
    category: 'Grid',
    frameCount: 8,
    description: 'Banner photo over rows of three and four, a month page',
    build: (c) =>
      makeRows(c, [
        { weight: 0.85, cols: [1] },
        { weight: 1, cols: [1, 1, 1] },
        { weight: 1, cols: [1, 1, 1, 1] },
      ]),
  },
  {
    id: 'calendar-12',
    name: 'Calendar 12',
    category: 'Grid',
    frameCount: 12,
    description: 'Twelve frames, grid orientation follows the page',
    build: (c) =>
      c.widthMm >= c.heightMm ? makeGrid(4, 3, c) : makeGrid(3, 4, c),
  },
  {
    id: 'grid-4x4',
    name: '4 × 4 Grid',
    category: 'Grid',
    frameCount: 16,
    description: 'Sixteen uniform frames, each cell keeps the page ratio',
    build: (c) => makeGrid(4, 4, c),
  },
  {
    id: 'grid-5x4',
    name: '5 × 4 Grid',
    category: 'Grid',
    frameCount: 20,
    description: 'Twenty uniform frames, grid orientation follows the page',
    build: (c) =>
      c.widthMm >= c.heightMm ? makeGrid(5, 4, c) : makeGrid(4, 5, c),
  },
  // ---- Phone-ratio experiments -------------------------------------------
  // Tuned for A4 portrait with phone photos: mostly 4:3 / 3:4 / 16:9 /
  // 9:16 / 1:1 slots (the ratios phone cameras actually produce), with an
  // occasional squarish or slimmer "trim" slot for a cropped photo.
  // Weights are chosen so slot ratios land near those targets; exact
  // ratios depend on page size and gutter.
  {
    id: 'phone-trio-3',
    name: 'Phone Trio 3',
    category: 'Editorial',
    frameCount: 3,
    description: '16:9 banner over two 9:16 portraits',
    build: (c) =>
      makeRows(c, [
        { weight: 1.15, cols: [1] },
        { weight: 1.85, cols: [1, 1] },
      ]),
  },
  {
    id: 'phone-hero-4',
    name: 'Phone Hero 4',
    category: 'Editorial',
    frameCount: 4,
    description: '4:3 hero over three portrait trims',
    build: (c) =>
      makeRows(c, [
        { weight: 1.25, cols: [1] },
        { weight: 1, cols: [1, 1, 1] },
      ]),
  },
  {
    id: 'phone-mix-4',
    name: 'Phone Mix 4',
    category: 'Editorial',
    frameCount: 4,
    description: 'Two 3:4 portraits beside a 9:16 and a squarish trim',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.05, rows: [1, 1] },
        { weight: 0.95, rows: [1.5, 1] },
      ]),
  },
  {
    id: 'phone-mix-6',
    name: 'Phone Mix 6',
    category: 'Editorial',
    frameCount: 6,
    description: '4:3 pair, 3:4 trio, 16:9 banner',
    build: (c) =>
      makeRows(c, [
        { weight: 0.78, cols: [1, 1] },
        { weight: 0.9, cols: [1, 1, 1] },
        { weight: 1.18, cols: [1] },
      ]),
  },
  {
    id: 'trim-mix-6',
    name: 'Trim Mix 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Mostly phone ratios with squarish and slim trim slots',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [1.6, 1] },
        { weight: 1, cols: [1, 1.6] },
        { weight: 0.8, cols: [1, 1] },
      ]),
  },
  {
    id: 'phone-mix-8',
    name: 'Phone Mix 8',
    category: 'Grid',
    frameCount: 8,
    description: 'Portrait trios around a squarish pair',
    build: (c) =>
      makeRows(c, [
        { weight: 0.75, cols: [1, 1, 1] },
        { weight: 1.1, cols: [1, 1] },
        { weight: 0.75, cols: [1, 1, 1] },
      ]),
  },
  // ---- Landscape-page phone pack -----------------------------------------
  // Tuned for landscape A4/A3 (same √2 page ratio): slots land near
  // 4:3 / 3:4 / 16:9 / 1:1 with occasional squarish/slim trims.
  {
    id: 'land-trio-3',
    name: 'Landscape Trio 3',
    category: 'Editorial',
    frameCount: 3,
    description: 'Squarish hero beside two wide frames (landscape page)',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.5, rows: [1] },
        { weight: 1, rows: [1, 1] },
      ]),
  },
  {
    id: 'land-mix-5',
    name: 'Landscape Mix 5',
    category: 'Editorial',
    frameCount: 5,
    description: 'Square trio over a 3:2 pair (landscape page)',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [1, 1, 1] },
        { weight: 1, cols: [1, 1] },
      ]),
  },
  {
    id: 'land-mix-6',
    name: 'Landscape Mix 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Square columns and a 3:4 column (landscape page)',
    build: (c) =>
      makeColumns(c, [
        { weight: 1, rows: [1, 1] },
        { weight: 1, rows: [1, 1] },
        { weight: 0.7, rows: [1, 1] },
      ]),
  },
  {
    id: 'land-hero-6',
    name: 'Landscape Hero 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Wide pair over four squarish frames (landscape page)',
    build: (c) =>
      makeRows(c, [
        { weight: 1.3, cols: [1, 1] },
        { weight: 1, cols: [1, 1, 1, 1] },
      ]),
  },
  {
    id: 'land-phone-7',
    name: 'Landscape Phone 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Squarish trio over four 3:4 portraits (landscape page)',
    build: (c) =>
      makeRows(c, [
        { weight: 1.1, cols: [1.4, 1, 1] },
        { weight: 1, cols: [1, 1, 1, 1] },
      ]),
  },
  {
    id: 'land-grid-8',
    name: 'Landscape Grid 8',
    category: 'Grid',
    frameCount: 8,
    description: 'Eight portrait frames in two rows (landscape page)',
    build: (c) => makeGrid(4, 2, c),
  },
  // ---- 16:9 story pack ---------------------------------------------------
  // Approved 2026-12-27: 2-4 heroes carry the month, smaller frames tell
  // the rest; mixed landscape/portrait slots, bigger size variance,
  // counts 7-10. Tuned for 16:9 landscape pages (story- prefix below).
  {
    id: 'story-twin-peaks-7',
    name: 'Twin Peaks 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Two landscape heroes on top, alternating portrait/landscape trail below',
    build: (c) =>
      makeRows(c, [
        { weight: 1.35, cols: [1.25, 1] },
        { weight: 0.85, cols: [0.62, 1, 0.62, 1, 0.62] },
      ]),
  },
  {
    id: 'story-bookends-7',
    name: 'Bookends 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Full-height portrait hero, two stacked landscape heroes, four small landscapes',
    build: (c) =>
      makeColumns(c, [
        { weight: 0.95, rows: [1] },
        { weight: 1.55, rows: [1, 1] },
        { weight: 0.8, rows: [1, 1, 1, 1] },
      ]),
  },
  {
    id: 'story-three-chapters-9',
    name: 'Three Chapters 9',
    category: 'Editorial',
    frameCount: 9,
    description: 'Three heroes as three moments of the month, six small frames underneath',
    build: (c) =>
      makeRows(c, [
        { weight: 1.25, cols: [1.2, 0.85, 1.05] },
        { weight: 0.95, cols: [0.6, 1, 0.6, 1, 0.6, 1] },
      ]),
  },
  {
    id: 'story-staircase-9',
    name: 'Staircase 9',
    category: 'Editorial',
    frameCount: 9,
    description: 'Sizes step down left to right, seams never line up, portraits at the right edge',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.45, rows: [1.5, 0.9] },
        { weight: 1.1, rows: [0.9, 1.5] },
        { weight: 0.8, rows: [1, 1, 1] },
        { weight: 0.62, rows: [1, 1] },
      ]),
  },
  {
    id: 'story-center-stage-8',
    name: 'Center Stage 8',
    category: 'Editorial',
    frameCount: 8,
    description: 'Big landscape flanked by two portrait heroes, five supporting frames as a base strip',
    build: (c) =>
      makeRows(c, [
        { weight: 1.55, cols: [0.75, 1.9, 0.75] },
        { weight: 0.75, cols: [0.65, 1, 0.65, 1, 0.65] },
      ]),
  },
  {
    id: 'story-mosaic-month-9',
    name: 'Mosaic Month 9',
    category: 'Editorial',
    frameCount: 9,
    description: 'Scrapbook rhythm, tidy partition, portrait pair at the right',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.4, rows: [1.4, 1] },
        { weight: 0.85, rows: [1, 1, 1] },
        { weight: 1.15, rows: [1, 1.4] },
        { weight: 0.85, rows: [1, 1] },
      ]),
  },
  {
    id: 'story-film-stills-10',
    name: 'Film + Stills 10',
    category: 'Editorial',
    frameCount: 10,
    description: 'Two heroes plus a portrait still on top, seven small stills below, for packed months',
    build: (c) =>
      makeRows(c, [
        { weight: 1.15, cols: [1.4, 1.1, 0.7] },
        { weight: 0.85, cols: [0.65, 1, 0.65, 1, 0.65, 1, 0.65] },
      ]),
  },
  {
    id: 'story-quartet-trail-9',
    name: 'Quartet + Trail 9',
    category: 'Editorial',
    frameCount: 9,
    description: 'Four near-equal heroes, none demoted, trail below',
    build: (c) =>
      makeRows(c, [
        { weight: 1.3, cols: [1.15, 0.85, 1.15, 0.85] },
        { weight: 0.8, cols: [0.62, 1, 0.62, 1, 0.62] },
      ]),
  },
  {
    id: 'story-panorama-rail-7',
    name: 'Panorama Rail 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Two wide cinematic heroes stacked left, rail of smaller frames right',
    build: (c) =>
      makeColumns(c, [
        { weight: 2.0, rows: [1, 1] },
        { weight: 0.8, rows: [1, 1, 1] },
        { weight: 0.65, rows: [1, 1] },
      ]),
  },
  // ---- 16:9 phone-ratio pack ---------------------------------------------
  // Approved 2026-12-27: nearly every slot is 4:3 / 3:4 as shot on a
  // 320x180 page, 0-2 padding frames absorb the remainder. Hero position
  // deliberately varies across the set (Mathieu: hero always top-left
  // gets repetitive over the months) — several specs are mirrored /
  // flipped from the mockup round, ratios unchanged.
  {
    id: 'phone169-heroes-8',
    name: 'Phone Heroes 8',
    category: 'Editorial',
    frameCount: 8,
    description: 'Sliver pad and trail lead to a 3:4 + 4:3 hero pair top-right (16:9 phone ratios)',
    build: (c) =>
      makeRows(c, [
        { weight: 1.63, cols: [1.04, 1, 1.78] },
        { weight: 1, cols: [0.69, 1, 1.78, 1, 1.78] },
      ]),
  },
  {
    id: 'phone169-portrait-anchor-6',
    name: 'Portrait Anchor 6',
    category: 'Editorial',
    frameCount: 6,
    description: 'Pad rail left, two stacked 4:3 heroes, full-height 3:4 hero right (16:9 phone ratios)',
    build: (c) =>
      makeColumns(c, [
        { weight: 1, rows: [1.4, 1, 1] },
        { weight: 1.85, rows: [1, 1] },
        { weight: 2.08, rows: [1] },
      ]),
  },
  {
    id: 'phone169-sliver-trail-8',
    name: 'Sliver Trail 8',
    category: 'Editorial',
    frameCount: 8,
    description: 'Trail row over three heroes 3:4-4:3-3:4 along the bottom (16:9 phone ratios)',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [2.5, 1.41, 2.5, 1] },
        { weight: 1.22, cols: [1.88, 3.34, 1.88, 1] },
      ]),
  },
  {
    id: 'phone169-quartet-7',
    name: 'Quartet Phone 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Four near-equal heroes weighted to the bottom row, squarish pad top-left (16:9 phone ratios)',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [1.17, 1, 1.78, 1] },
        { weight: 1.08, cols: [1.78, 1, 1.78] },
      ]),
  },
  {
    id: 'phone169-trail-columns-10',
    name: 'Trail Columns 10',
    category: 'Editorial',
    frameCount: 10,
    description: 'Packed month, no padding: 4:3 hero pair left, small 4:3 column, 3:4 pairs (16:9 phone ratios)',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.85, rows: [1, 1] },
        { weight: 0.93, rows: [1, 1, 1, 1] },
        { weight: 1.04, rows: [1, 1] },
        { weight: 1.12, rows: [1, 1] },
      ]),
  },
  {
    id: 'phone169-square-pad-7',
    name: 'Square Pad 7',
    category: 'Editorial',
    frameCount: 7,
    description: 'Alternating trail over a square pad and 4:3/3:4 heroes bottom-right (16:9 phone ratios)',
    build: (c) =>
      makeRows(c, [
        { weight: 1, cols: [1, 1.78, 1, 1.78] },
        { weight: 1.38, cols: [1.33, 1.78, 1] },
      ]),
  },
  {
    id: 'phone169-grid-8',
    name: 'Phone Grid 8',
    category: 'Grid',
    frameCount: 8,
    description: 'Even and calm, no padding: 3:4 pair, central 4:3 hero pair, 3:4 pairs (16:9 phone ratios)',
    build: (c) =>
      makeColumns(c, [
        { weight: 1.04, rows: [1, 1] },
        { weight: 1.85, rows: [1, 1] },
        { weight: 1.04, rows: [1, 1] },
        { weight: 1, rows: [1, 1] },
      ]),
  },
  {
    id: 'phone169-banner-trail-7',
    name: 'Banner Trail 7',
    category: 'Editorial',
    frameCount: 7,
    description: '4:3 + 3:4 hero pair top-left, wide banner pad opening the trail (16:9 phone ratios)',
    build: (c) =>
      makeRows(c, [
        { weight: 1.63, cols: [1.78, 1, 1.04] },
        { weight: 1, cols: [2.38, 1.78, 1, 1.09] },
      ]),
  },
  // ---- Packed 13-16 pack -------------------------------------------------
  // Approved 2026-12-27: packed months, 13-16 frames on 16:9 landscape
  // pages. Hero hierarchy survives the count (variance 3.2-5.6x), heroes
  // distributed (not always top-left), mixed L/P/square slots.
  // packed- prefix = landscape-tuned, transposes on portrait pages.
  {
    id: 'packed-chapters-13',
    name: 'Packed Chapters 13',
    category: 'Editorial',
    frameCount: 13,
    description: 'Three chapters: wide heroes top-centre and bottom-left, portrait bookends, landscape middle row',
    build: (c) =>
      makeRows(c, [
        { weight: 1.4, cols: [0.7, 1, 2.1, 0.7] },
        { weight: 1, cols: [1, 1, 1, 1, 1] },
        { weight: 0.95, cols: [0.7, 1.7, 1, 0.7] },
      ]),
  },
  {
    id: 'packed-right-anchor-14',
    name: 'Right Anchor 14',
    category: 'Editorial',
    frameCount: 14,
    description: 'Hero stack right of centre, slim portrait strips, landscape column left, square rail right',
    build: (c) =>
      makeColumns(c, [
        { weight: 0.6, rows: [1, 1] },
        { weight: 1, rows: [1, 1, 1, 1] },
        { weight: 0.6, rows: [1, 1] },
        { weight: 1.7, rows: [1.7, 1, 1] },
        { weight: 0.85, rows: [1, 1, 1] },
      ]),
  },
  {
    id: 'packed-center-film-15',
    name: 'Center Film 15',
    category: 'Editorial',
    frameCount: 15,
    description: 'Film-strip squares top and bottom framing one big central hero',
    build: (c) =>
      makeRows(c, [
        { weight: 0.9, cols: [1, 1, 1, 1, 1, 1] },
        { weight: 1.35, cols: [0.65, 1, 2.2, 0.65] },
        { weight: 0.9, cols: [1, 1, 1, 1, 1] },
      ]),
  },
  {
    id: 'packed-hero-column-15',
    name: 'Hero Column 15',
    category: 'Editorial',
    frameCount: 15,
    description: 'Two-slot hero column in the middle, portrait bookends, landscape stacks both flanks',
    build: (c) =>
      makeColumns(c, [
        { weight: 0.55, rows: [1, 1] },
        { weight: 0.9, rows: [1, 1, 1, 1, 1] },
        { weight: 1.55, rows: [1.35, 1] },
        { weight: 0.55, rows: [1, 1] },
        { weight: 0.9, rows: [1, 1, 1, 1] },
      ]),
  },
  {
    id: 'packed-mosaic-16',
    name: 'Packed Mosaic 16',
    category: 'Editorial',
    frameCount: 16,
    description: 'Square-heavy mosaic, two landscape heroes top-centre and bottom-left',
    build: (c) =>
      makeRows(c, [
        { weight: 1.25, cols: [0.65, 2.1, 1, 0.65] },
        { weight: 0.9, cols: [1, 1, 1, 1, 1, 1] },
        { weight: 1, cols: [1.7, 1, 0.65, 1, 0.65, 1] },
      ]),
  },
  {
    id: 'packed-trail-columns-16',
    name: 'Trail Columns 16',
    category: 'Editorial',
    frameCount: 16,
    description: 'Landscape columns separated by portrait dividers, hero stack right of centre',
    build: (c) =>
      makeColumns(c, [
        { weight: 1, rows: [1, 1, 1, 1] },
        { weight: 0.6, rows: [1, 1] },
        { weight: 0.75, rows: [1, 1, 1, 1, 1] },
        { weight: 1.4, rows: [1.5, 1, 1] },
        { weight: 0.6, rows: [1, 1] },
      ]),
  },
];


// ---- Orientation awareness ----------------------------------------------
// A template's slots are fractions of the page, so their physical shape
// changes with the page shape. Each template declares the page orientation
// it was tuned for; on the opposite orientation the arrangement transposes
// (rows <-> columns) instead of stretching into slivers, and the picker
// ranks templates by how close their slot shapes are to normal photo
// shapes (4:3, 3:4, 16:9, 9:16, 1:1, ...) on the current page.
export type TemplateOrientation = 'landscape' | 'portrait' | 'any';

const TUNED_FOR: Record<string, TemplateOrientation> = {
  // Keep explicit directional pairs ('duo-horizontal'/'duo-vertical',
  // 'hero-side-duo'/'hero-top-duo', 'triptych'/'triple-stack',
  // 'feature-strip-3'/'feature-side-3') as 'any' so transposing never
  // collapses distinct templates into duplicates.
  'grid-3x2': 'landscape',
  'film-strip-4': 'landscape',
  'center-column-5': 'portrait',
  'wide-narrow-6': 'landscape',
  'calendar-month-8': 'landscape',
};

export function templateTunedFor(tpl: LayoutTemplate): TemplateOrientation {
  if (tpl.id.startsWith('land-') || tpl.id.startsWith('story-') || tpl.id.startsWith('phone169-') || tpl.id.startsWith('packed-')) return 'landscape';
  if (tpl.id.startsWith('phone-') || tpl.id.startsWith('trim-')) return 'portrait';
  return TUNED_FOR[tpl.id] ?? 'any';
}

export function pageOrientation(
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>
): TemplateOrientation {
  const r = canvas.widthMm / Math.max(1, canvas.heightMm);
  if (r > 1.15) return 'landscape';
  if (r < 1 / 1.15) return 'portrait';
  return 'any';
}

/** True when the template will be transposed for this page. */
export function templateAdapts(
  tpl: LayoutTemplate,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>,
  autoAdapt = true
): boolean {
  if (!autoAdapt) return false;
  const tuned = templateTunedFor(tpl);
  const page = pageOrientation(canvas);
  return tuned !== 'any' && page !== 'any' && tuned !== page;
}

/**
 * Build slots for a page, transposing the arrangement when the template was
 * tuned for the opposite page orientation (unless autoAdapt is false).
 * Builds on the swapped canvas so gutter/margin stay physical, then transposes back.
 */
export function buildTemplateSlots(
  tpl: LayoutTemplate,
  canvas: CanvasConfig,
  autoAdapt = true
): TemplateSlot[] {
  if (!templateAdapts(tpl, canvas, autoAdapt)) return tpl.build(canvas);
  const swapped: CanvasConfig = {
    ...canvas,
    widthMm: canvas.heightMm,
    heightMm: canvas.widthMm,
  };
  return tpl.build(swapped).map((s) => ({ ...s, x: s.y, y: s.x, w: s.h, h: s.w }));
}

const STANDARD_RATIOS = [16 / 9, 3 / 2, 4 / 3, 5 / 4, 1, 4 / 5, 3 / 4, 2 / 3, 9 / 16];

export interface TemplateFit {
  /** % of slots within ~10% of a standard photo shape on this page. */
  fitPercent: number;
  /** Slots thinner/flatter than ~3.2:1 (heavy crop for any photo). */
  slivers: number;
  tunedFor: TemplateOrientation;
  adapted: boolean;
}

export function templateFit(
  tpl: LayoutTemplate,
  canvas: CanvasConfig,
  autoAdapt = true
): TemplateFit {
  const slots = buildTemplateSlots(tpl, canvas, autoAdapt);
  let ok = 0;
  let slivers = 0;
  for (const s of slots) {
    const r = (s.w * canvas.widthMm) / Math.max(0.001, s.h * canvas.heightMm);
    if (STANDARD_RATIOS.some((x) => Math.abs(Math.log(r / x)) < 0.10)) ok++;
    if (r > 3.2 || r < 1 / 3.2) slivers++;
  }
  return {
    fitPercent: slots.length ? Math.round((ok / slots.length) * 100) : 0,
    slivers,
    tunedFor: templateTunedFor(tpl),
    adapted: templateAdapts(tpl, canvas, autoAdapt),
  };
}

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
  const placed = existingFrames
    .filter((f) => f.image !== null)
    .map((f) => ({
      image: f.image!,
      slotRatio: (f.w * canvas.widthMm) / Math.max(0.001, f.h * canvas.heightMm),
    }));
  const placedImages = placed.map((p) => p.image);

  // Pan/zoom are composition for the old slot shape. Keep them when the new
  // slot is similar; reset when the shape changes drastically (wide banner
  // -> tall column), where carrying a 3x zoom/pan over is just a surprise.
  // Rotation and Cover-Lock are photo properties and always carry over.
  const adaptImage = (idx: number, newSlotRatio: number) => {
    const img = placedImages[idx];
    const shapeChange = Math.abs(Math.log(newSlotRatio / Math.max(0.001, placed[idx].slotRatio)));
    return shapeChange > Math.log(1.6)
      ? { ...img, panX: 0, panY: 0, zoom: 1 }
      : { ...img };
  };
  const newSlotRatio = (i: number) =>
    (newSlots[i].w * canvas.widthMm) / Math.max(0.001, newSlots[i].h * canvas.heightMm);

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
      frames[i].image = adaptImage(i, newSlotRatio(i));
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
      frames[si].image = adaptImage(pi, slotRatios[si]);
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
