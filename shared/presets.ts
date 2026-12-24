import type { AspectPresetId, CanvasConfig, RatioComboPreset, Unit } from './types';

export interface CanvasPreset {
  id: string;
  name: string;
  category: 'Print' | 'ISO Paper' | 'Aspect Ratio';
  widthMm: number;
  heightMm: number;
  defaultDpi: number;
  label: string;
}

export const CANVAS_PRESETS: CanvasPreset[] = [
  { id: '10x15', name: '10 × 15 cm', category: 'Print', widthMm: 150, heightMm: 100, defaultDpi: 300, label: '4×6 Photo' },
  { id: '13x18', name: '13 × 18 cm', category: 'Print', widthMm: 180, heightMm: 130, defaultDpi: 300, label: '5×7 Print' },
  { id: '15x20', name: '15 × 20 cm', category: 'Print', widthMm: 200, heightMm: 150, defaultDpi: 300, label: '6×8 Print' },
  { id: '20x30', name: '20 × 30 cm', category: 'Print', widthMm: 300, heightMm: 200, defaultDpi: 300, label: '8×12 Poster' },
  { id: '10x17', name: '10 × 17 cm', category: 'Print', widthMm: 170, heightMm: 100, defaultDpi: 300, label: 'Panorama Card' },
  { id: '20x20', name: '20 × 20 cm', category: 'Print', widthMm: 200, heightMm: 200, defaultDpi: 300, label: 'Square Print' },
  { id: 'a4', name: 'A4', category: 'ISO Paper', widthMm: 297, heightMm: 210, defaultDpi: 300, label: '210 × 297 mm' },
  { id: 'a3', name: 'A3', category: 'ISO Paper', widthMm: 420, heightMm: 297, defaultDpi: 300, label: '297 × 420 mm' },
  { id: 'ratio-3x2', name: '3:2 Classic', category: 'Aspect Ratio', widthMm: 270, heightMm: 180, defaultDpi: 300, label: '27 × 18 cm' },
  { id: 'ratio-4x3', name: '4:3 Standard', category: 'Aspect Ratio', widthMm: 240, heightMm: 180, defaultDpi: 300, label: '24 × 18 cm' },
  { id: 'ratio-16x9', name: '16:9 Wide', category: 'Aspect Ratio', widthMm: 320, heightMm: 180, defaultDpi: 300, label: '32 × 18 cm' },
  { id: 'ratio-1x1', name: '1:1 Square', category: 'Aspect Ratio', widthMm: 210, heightMm: 210, defaultDpi: 300, label: '21 × 21 cm' },
];

export const DEFAULT_CANVAS: CanvasConfig = {
  id: '10x15',
  name: '10 × 15 cm',
  widthMm: 150,
  heightMm: 100,
  dpi: 300,
  backgroundColor: '#f7f5f0',
  gutterMm: 2.5,
  outerMarginMm: 2.5,
  linkMargins: true,
};

export interface AspectPreset {
  id: AspectPresetId;
  label: string;
  ratio: number | null; // W / H, null means free or photo
}

export const FRAME_ASPECT_PRESETS: AspectPreset[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: 'photo', label: 'Photo', ratio: null },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:4', label: '3:4', ratio: 3 / 4 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '2:3', label: '2:3', ratio: 2 / 3 },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
  { id: '5:4', label: '5:4', ratio: 5 / 4 },
  { id: '4:5', label: '4:5', ratio: 4 / 5 },
];

export const BACKGROUND_SWATCHES = [
  { label: 'Warm White', value: '#f7f5f0' },
  { label: 'Pure White', value: '#ffffff' },
  { label: 'Soft Sand', value: '#ede7dc' },
  { label: 'Cool Mist', value: '#e8ecf0' },
  { label: 'Slate Gray', value: '#4a5058' },
  { label: 'Deep Charcoal', value: '#1e2024' },
  { label: 'Gallery Black', value: '#101113' },
  { label: 'Forest', value: '#263832' },
];

export const DPI_OPTIONS = [150, 200, 250, 300, 350, 600];

export const RATIO_COMBO_PRESETS: RatioComboPreset[] = [
  {
    id: 'classic-43',
    name: 'Classic 4:3 Trio',
    description: 'Balanced pairs and trios of 4:3, 3:4, and 1:1 anchor tiles',
    ratios: [4 / 3, 3 / 4, 1],
    labels: ['4:3', '3:4', '1:1'],
  },
  {
    id: 'phone-43',
    name: 'Phone 4:3 Mix',
    description: 'Phone camera ratios: 4:3 / 3:4 stills, 16:9 / 9:16 video crops, square',
    ratios: [4 / 3, 3 / 4, 16 / 9, 9 / 16, 1],
    labels: ['4:3', '3:4', '16:9', '9:16', '1:1'],
  },
  {
    id: 'film-32',
    name: '35mm 3:2 Mix',
    description: 'Classic camera aspect ratios tailored for travel & street photography',
    ratios: [3 / 2, 2 / 3],
    labels: ['3:2', '2:3'],
  },
  {
    id: 'square-wide',
    name: 'Square & Wide',
    description: 'Modern editorial contrast combining square anchors and 16:9 panoramas',
    ratios: [1, 16 / 9, 4 / 3],
    labels: ['1:1', '16:9', '4:3'],
  },
  {
    id: 'editorial-mix',
    name: 'Editorial Mix',
    description: 'Rich magazine cadence blending portrait 4:5, square, and 3:2 frames',
    ratios: [3 / 2, 4 / 5, 1, 3 / 4],
    labels: ['3:2', '4:5', '1:1', '3:4'],
  },
];

export function mmToUnit(mm: number, unit: Unit, dpi: number): number {
  switch (unit) {
    case 'mm':
      return mm;
    case 'cm':
      return mm / 10;
    case 'in':
      return mm / 25.4;
    case 'px':
      return (mm / 25.4) * dpi;
  }
}

export function unitToMm(value: number, unit: Unit, dpi: number): number {
  switch (unit) {
    case 'mm':
      return value;
    case 'cm':
      return value * 10;
    case 'in':
      return value * 25.4;
    case 'px':
      return (value / dpi) * 25.4;
  }
}

export function canvasToPixels(canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm' | 'dpi'>): {
  widthPx: number;
  heightPx: number;
} {
  return {
    widthPx: Math.max(1, Math.round((canvas.widthMm / 25.4) * canvas.dpi)),
    heightPx: Math.max(1, Math.round((canvas.heightMm / 25.4) * canvas.dpi)),
  };
}

export function formatLength(mm: number, unit: Unit, dpi: number): string {
  const val = mmToUnit(mm, unit, dpi);
  if (unit === 'px') return `${Math.round(val)} px`;
  if (unit === 'in') return `${val.toFixed(2)} in`;
  if (unit === 'cm') return `${val.toFixed(1)} cm`;
  return `${val.toFixed(1)} mm`;
}

export function getAspectRatioValue(presetId: AspectPresetId, photoRatio?: number): number | null {
  if (presetId === 'free') return null;
  if (presetId === 'photo') return photoRatio && photoRatio > 0 ? photoRatio : null;
  const found = FRAME_ASPECT_PRESETS.find((p) => p.id === presetId);
  return found?.ratio ?? null;
}

export function flipAspectPreset(presetId: AspectPresetId): AspectPresetId {
  switch (presetId) {
    case '4:3':
      return '3:4';
    case '3:4':
      return '4:3';
    case '3:2':
      return '2:3';
    case '2:3':
      return '3:2';
    case '16:9':
      return '9:16';
    case '9:16':
      return '16:9';
    case '5:4':
      return '4:5';
    case '4:5':
      return '5:4';
    default:
      return presetId;
  }
}

function normalizeLegacyPresetId(id: string): string {
  if (id === 'a4-land' || id === 'a4-port') return 'a4';
  if (id === 'a3-land' || id === 'a3-port') return 'a3';
  return id;
}

function dimsMatchUnordered(
  w1: number,
  h1: number,
  w2: number,
  h2: number,
  tolMm = 0.5
): boolean {
  const min1 = Math.min(w1, h1);
  const max1 = Math.max(w1, h1);
  const min2 = Math.min(w2, h2);
  const max2 = Math.max(w2, h2);
  return Math.abs(min1 - min2) <= tolMm && Math.abs(max1 - max2) <= tolMm;
}

/**
 * Match a canvas configuration back to a deduplicated CANVAS_PRESETS entry,
 * ignoring Portrait/Landscape order and mapping legacy a4-land/a4-port IDs.
 */
export function matchCanvasPreset(
  canvas: Pick<CanvasConfig, 'id' | 'widthMm' | 'heightMm'>
): CanvasPreset | null {
  const normId = normalizeLegacyPresetId(canvas.id);
  const byId = CANVAS_PRESETS.find((p) => p.id === normId);
  if (byId && dimsMatchUnordered(canvas.widthMm, canvas.heightMm, byId.widthMm, byId.heightMm)) {
    return byId;
  }
  return (
    CANVAS_PRESETS.find((p) =>
      dimsMatchUnordered(canvas.widthMm, canvas.heightMm, p.widthMm, p.heightMm)
    ) ?? null
  );
}

const KNOWN_RATIOS: Array<[string, number]> = [
  ['1:1', 1],
  ['4:3', 4 / 3],
  ['3:4', 3 / 4],
  ['3:2', 3 / 2],
  ['2:3', 2 / 3],
  ['5:4', 5 / 4],
  ['4:5', 4 / 5],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['16:10', 16 / 10],
  ['10:16', 10 / 16],
  ['2:1', 2],
  ['1:2', 0.5],
  ['5:3', 5 / 3],
  ['3:5', 3 / 5],
  ['7:5', 7 / 5],
  ['5:7', 5 / 7],
  ['21:9', 21 / 9],
  ['9:21', 9 / 21],
];

/** Format a frame's actual physical aspect ratio (simplified if within 1.5% of a common ratio). */
export function formatActualAspectRatio(wMm: number, hMm: number): string {
  const r = wMm / Math.max(0.001, hMm);
  for (const [label, target] of KNOWN_RATIOS) {
    if (Math.abs(r - target) / target < 0.015) return label;
  }
  const trim = (s: string) => s.replace(/\.?0+$/, '');
  return r >= 1 ? `${trim(r.toFixed(2))}:1` : `1:${trim((1 / r).toFixed(2))}`;
}

