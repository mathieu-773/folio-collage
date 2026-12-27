import type { PhotoItem } from '@shared/types';

export interface VirtualGroupInput {
  key: string;
  year?: string;
  label: string;
  photos: PhotoItem[];
  collapsed: boolean;
}

export type VirtualRow =
  | { kind: 'year'; key: string; year: string; y: number; height: number }
  | { kind: 'group'; key: string; groupKey: string; label: string; count: number; collapsed: boolean; y: number; height: number }
  | { kind: 'row'; key: string; groupKey: string; photos: PhotoItem[]; y: number; height: number };

export interface VirtualLayout {
  cols: number;
  rows: VirtualRow[];
  totalHeight: number;
  photoOffsets: Map<string, number>;
}

export const TRAY_PAD_X = 10;
export const TRAY_GAP = 8;
export const TRAY_MIN_CARD_W = 108;
export const TRAY_YEAR_H = 22;
export const TRAY_GROUP_H = 29;
export const TRAY_GROUP_BOTTOM_GAP = 6;
export const TRAY_META_H = 38;

/** Compute grid column count matching CSS `.tray-grid` (minmax(108px, 1fr), gap 8px, pad 10px). */
export function computeTrayCols(containerWidth: number): number {
  const usable = Math.max(TRAY_MIN_CARD_W, containerWidth - TRAY_PAD_X * 2);
  return Math.max(2, Math.floor((usable + TRAY_GAP) / (TRAY_MIN_CARD_W + TRAY_GAP)));
}

/** Estimate single row height (square 4:3-ish card thumb + metadata + gap). */
export function computeCardRowHeight(containerWidth: number, cols: number): number {
  const usable = Math.max(TRAY_MIN_CARD_W * cols, containerWidth - TRAY_PAD_X * 2);
  const cardW = (usable - TRAY_GAP * (cols - 1)) / cols;
  const thumbH = Math.round(cardW * 0.78);
  return thumbH + TRAY_META_H + TRAY_GAP;
}

export function buildVirtualTrayLayout(
  groups: VirtualGroupInput[],
  containerWidth: number,
  showGroupHeaders: boolean
): VirtualLayout {
  const cols = computeTrayCols(containerWidth);
  const rowH = computeCardRowHeight(containerWidth, cols);
  const rows: VirtualRow[] = [];
  const photoOffsets = new Map<string, number>();

  let y = 0;
  let lastYear: string | undefined;

  for (const grp of groups) {
    if (grp.year && grp.year !== lastYear) {
      lastYear = grp.year;
      rows.push({ kind: 'year', key: `yr:${grp.year}`, year: grp.year, y, height: TRAY_YEAR_H });
      y += TRAY_YEAR_H;
    }
    if (showGroupHeaders) {
      rows.push({
        kind: 'group',
        key: `gh:${grp.key}`,
        groupKey: grp.key,
        label: grp.label,
        count: grp.photos.length,
        collapsed: grp.collapsed,
        y,
        height: TRAY_GROUP_H,
      });
      y += TRAY_GROUP_H + (grp.collapsed ? 0 : 4);
    }
    if (!grp.collapsed) {
      for (let i = 0; i < grp.photos.length; i += cols) {
        const slice = grp.photos.slice(i, i + cols);
        for (const ph of slice) photoOffsets.set(ph.id, y);
        rows.push({
          kind: 'row',
          key: `r:${grp.key}:${i}`,
          groupKey: grp.key,
          photos: slice,
          y,
          height: rowH,
        });
        y += rowH;
      }
      y += TRAY_GROUP_BOTTOM_GAP;
    }
  }

  return { cols, rows, totalHeight: y, photoOffsets };
}

/** Binary-search visible rows overlapping [scrollTop - overscan, scrollTop + viewportHeight + overscan]. */
export function sliceVisibleRows(
  rows: VirtualRow[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 600
): VirtualRow[] {
  if (rows.length === 0) return [];
  const minY = Math.max(0, scrollTop - overscan);
  const maxY = scrollTop + Math.max(1, viewportHeight) + overscan;

  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].y + rows[mid].height < minY) lo = mid + 1;
    else hi = mid;
  }
  const out: VirtualRow[] = [];
  for (let i = lo; i < rows.length; i++) {
    if (rows[i].y > maxY) break;
    out.push(rows[i]);
  }
  return out;
}

/** Find the group header row currently pinned at or above `scrollTop`. */
export function activeStickyGroupRow(
  rows: VirtualRow[],
  scrollTop: number
): Extract<VirtualRow, { kind: 'group' }> | null {
  if (scrollTop <= 0) return null;
  let lo = 0, hi = rows.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].y <= scrollTop) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  for (let i = idx; i >= 0; i--) {
    const r = rows[i];
    if (r.kind === 'group') return r;
  }
  return null;
}
