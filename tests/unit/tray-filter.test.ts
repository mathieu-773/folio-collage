import { describe, expect, it } from 'vitest';
import type { MediaFilterState, PhotoItem } from '@shared/types';
import {
  buildPhotoIndex,
  filterAndSortPhotos,
  getAvailableYearsFromIndex,
} from '../../src/state/trayFilter';

const BASE_FILTERS: MediaFilterState = {
  search: '',
  hideUsed: false,
  usageFilter: 'all',
  orientation: 'all',
  aspect: 'all',
  minRating: 0,
  year: 'all',
  month: 'all',
  dateFrom: '',
  dateTo: '',
  groupBy: 'month',
  sortBy: 'rating-desc',
};

function makePhoto(overrides: Partial<PhotoItem> & { id: string }): PhotoItem {
  const width = overrides.width ?? 4000;
  const height = overrides.height ?? 3000;
  return {
    filename: `${overrides.id}.jpg`,
    relativePath: `${overrides.id}.jpg`,
    absolutePath: `/photos/${overrides.id}.jpg`,
    subfolder: '',
    width,
    height,
    aspectRatio: width / height,
    orientationType: width > height ? 'landscape' : width < height ? 'portrait' : 'square',
    captureDate: '2026-06-14T12:00:00.000Z',
    dateSource: 'exif',
    rating: 0,
    format: 'jpg',
    colorSpace: 'srgb',
    hasEmbeddedProfile: false,
    fileSize: 1000,
    hash: `h-${overrides.id}`,
    ...overrides,
  };
}

describe('trayFilter', () => {
  const sample: PhotoItem[] = [
    makePhoto({ id: 'p1', filename: 'alpha.jpg', width: 4000, height: 3000, rating: 5, captureDate: '2026-06-10T10:00:00.000Z', subfolder: 'trips' }),
    makePhoto({ id: 'p2', filename: 'beta.jpg', width: 3000, height: 4000, rating: 3, captureDate: '2025-12-01T10:00:00.000Z' }),
    makePhoto({ id: 'p3', filename: 'gamma.jpg', width: 1920, height: 1080, rating: 0, captureDate: '2026-08-20T10:00:00.000Z' }),
    makePhoto({ id: 'p4', filename: 'delta.jpg', width: 2000, height: 2000, rating: 4, captureDate: '2026-06-15T10:00:00.000Z' }),
    makePhoto({ id: 'p5', filename: 'pano.jpg', width: 5000, height: 1000, rating: 0, captureDate: 'invalid-date' }),
  ];

  it('extracts available years sorted descending', () => {
    const idx = buildPhotoIndex(sample);
    expect(getAvailableYearsFromIndex(idx)).toEqual(['2026', '2025']);
  });

  it('filters across orientation, aspect, rating, year, month, date range, search, and usage', () => {
    const idx = buildPhotoIndex(sample);
    const usage = { p1: 1, p4: 2 };

    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, orientation: 'portrait' }, '', usage).map((p) => p.id)).toEqual(['p2']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, aspect: '16:9' }, '', usage).map((p) => p.id)).toEqual(['p3']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, aspect: 'other' }, '', usage).map((p) => p.id)).toEqual(['p5']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, minRating: 4 }, '', usage).map((p) => p.id)).toEqual(['p1', 'p4']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, year: '2025' }, '', usage).map((p) => p.id)).toEqual(['p2']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, month: '6' }, '', usage).map((p) => p.id)).toEqual(['p1', 'p4']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, dateFrom: '2026-06-12', dateTo: '2026-08-31' }, '', usage).map((p) => p.id)).toEqual(['p4', 'p3']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, hideUsed: true }, '', usage).map((p) => p.id)).toEqual(['p2', 'p5', 'p3']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, usageFilter: 'used' }, '', usage).map((p) => p.id)).toEqual(['p1', 'p4']);
    expect(filterAndSortPhotos(idx, BASE_FILTERS, 'trips/alp', usage).map((p) => p.id)).toEqual(['p1']);
  });

  it('supports all 5 sort modes', () => {
    const idx = buildPhotoIndex(sample);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, sortBy: 'rating-desc' }, '', {}).map((p) => p.id)).toEqual(['p1', 'p4', 'p2', 'p5', 'p3']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, sortBy: 'date-desc' }, '', {}).map((p) => p.id)).toEqual(['p5', 'p3', 'p4', 'p1', 'p2']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, sortBy: 'date-asc' }, '', {}).map((p) => p.id)).toEqual(['p2', 'p1', 'p4', 'p3', 'p5']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, sortBy: 'filename' }, '', {}).map((p) => p.id)).toEqual(['p1', 'p2', 'p4', 'p3', 'p5']);
    expect(filterAndSortPhotos(idx, { ...BASE_FILTERS, sortBy: 'aspect' }, '', {}).map((p) => p.id)).toEqual(['p5', 'p3', 'p1', 'p4', 'p2']);
  });

  it('filters and sorts 17,000 photos quickly', () => {
    const big = Array.from({ length: 17_000 }, (_, i) =>
      makePhoto({
        id: `b-${i}`,
        filename: `IMG_${String(i).padStart(5, '0')}.jpg`,
        rating: i % 6,
        width: i % 3 === 0 ? 4000 : 3000,
        height: i % 3 === 0 ? 3000 : 4000,
        captureDate: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T12:00:00.000Z`,
      })
    );
    const idx = buildPhotoIndex(big);
    const t0 = performance.now();
    const res = filterAndSortPhotos(
      idx,
      { ...BASE_FILTERS, orientation: 'landscape', minRating: 3, sortBy: 'rating-desc' },
      '',
      {}
    );
    const dt = performance.now() - t0;
    expect(res.length).toBeGreaterThan(2000);
    expect(dt).toBeLessThan(500);
  });
});
