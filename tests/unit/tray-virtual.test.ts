import { describe, expect, it } from 'vitest';
import type { PhotoItem } from '@shared/types';
import {
  activeStickyGroupRow,
  buildVirtualTrayLayout,
  computeTrayCols,
  sliceVisibleRows,
} from '../../src/state/trayVirtual';

function makePhotos(count: number): PhotoItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `p-${i}`,
    filename: `IMG_${i}.jpg`,
    relativePath: `IMG_${i}.jpg`,
    absolutePath: `/photos/IMG_${i}.jpg`,
    subfolder: '',
    width: 4000,
    height: 3000,
    aspectRatio: 4 / 3,
    orientationType: 'landscape',
    captureDate: '2026-06-14T12:00:00.000Z',
    dateSource: 'exif',
    rating: 0,
    format: 'jpg',
    colorSpace: 'srgb',
    hasEmbeddedProfile: false,
    fileSize: 1000,
    hash: `h${i}`,
  }));
}

describe('trayVirtual', () => {
  it('computes columns matching tray width', () => {
    expect(computeTrayCols(260)).toBe(2);
    expect(computeTrayCols(350)).toBe(2);
    expect(computeTrayCols(360)).toBe(3);
    expect(computeTrayCols(480)).toBe(4);
  });

  it('virtualizes 17,000 photos into a tiny visible slice with exact keyboard offsets', () => {
    const photos = makePhotos(17_000);
    const groups = [
      { key: '2026-06', year: '2026', label: 'June 2026', photos: photos.slice(0, 8_000), collapsed: false },
      { key: '2026-05', year: '2026', label: 'May 2026', photos: photos.slice(8_000), collapsed: false },
    ];
    const layout = buildVirtualTrayLayout(groups, 280, true);
    expect(layout.cols).toBe(2);
    expect(layout.photoOffsets.size).toBe(17_000);
    expect(layout.totalHeight).toBeGreaterThan(500_000);

    const visible = sliceVisibleRows(layout.rows, 0, 800, 300);
    expect(visible.length).toBeLessThan(20);

    const midY = layout.photoOffsets.get('p-10000')!;
    const midVisible = sliceVisibleRows(layout.rows, midY, 800, 300);
    expect(midVisible.some((r) => r.kind === 'row' && r.photos.some((p) => p.id === 'p-10000'))).toBe(true);

    const sticky = activeStickyGroupRow(layout.rows, midY);
    expect(sticky?.groupKey).toBe('2026-05');
  });

  it('handles clamped scrollTop after shrinking list', () => {
    const photos = makePhotos(100);
    const layout = buildVirtualTrayLayout(
      [{ key: '2026-06', year: '2026', label: 'June 2026', photos, collapsed: false }],
      300,
      true
    );
    const clampedTop = Math.min(500_000, Math.max(0, layout.totalHeight - 800));
    const visible = sliceVisibleRows(layout.rows, 0, 800, 300);
    expect(visible.length).toBeGreaterThan(0);
    expect(activeStickyGroupRow(layout.rows, 0)).toBeNull();
    expect(sliceVisibleRows(layout.rows, clampedTop, 800, 300).length).toBeGreaterThan(0);
  });

  it('skips rows for collapsed groups', () => {
    const layout = buildVirtualTrayLayout(
      [{ key: '2026-06', label: 'June 2026', photos: makePhotos(100), collapsed: true }],
      300,
      true
    );
    expect(layout.rows).toHaveLength(1);
    expect(layout.rows[0].kind).toBe('group');
    expect(layout.photoOffsets.size).toBe(0);
  });
});
