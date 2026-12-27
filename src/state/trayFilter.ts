import { fuzzyMatch } from '@shared/fuzzy';
import type { MediaFilterState, PhotoItem } from '@shared/types';

export type AspectBucket = '4:3' | '3:4' | '3:2' | '2:3' | '16:9' | '9:16' | '1:1' | 'other';

export interface IndexedPhoto {
  photo: PhotoItem;
  yearStr: string;
  monthStr: string;
  dayStr: string;
  validDate: boolean;
  aspectBucket: AspectBucket;
  hay: string;
  sortRating: number;
  filenameLower: string;
}

const ASPECT_TARGETS: ReadonlyArray<readonly [Exclude<AspectBucket, 'other'>, number]> = [
  ['4:3', 4 / 3],
  ['3:4', 3 / 4],
  ['3:2', 3 / 2],
  ['2:3', 2 / 3],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['1:1', 1],
];

function classifyAspect(width: number, height: number): AspectBucket {
  const r = width / Math.max(1, height);
  for (const [label, target] of ASPECT_TARGETS) {
    if (Math.abs(Math.log(r / target)) < 0.06) return label;
  }
  return 'other';
}

export function buildPhotoIndex(photos: PhotoItem[]): IndexedPhoto[] {
  const out = new Array<IndexedPhoto>(photos.length);
  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    const d = new Date(photo.captureDate);
    const validDate = !Number.isNaN(d.getTime());
    let yearStr = '';
    let monthStr = '';
    let dayStr = '';
    if (validDate) {
      const y = d.getFullYear();
      const m = d.getMonth() + 1;
      const day = d.getDate();
      yearStr = String(y);
      monthStr = String(m);
      dayStr = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    out[i] = {
      photo,
      yearStr,
      monthStr,
      dayStr,
      validDate,
      aspectBucket: classifyAspect(photo.width, photo.height),
      hay: `${photo.subfolder ? `${photo.subfolder}/` : ''}${photo.filename}`,
      sortRating: photo.rating > 0 ? photo.rating : -1,
      filenameLower: photo.filename.toLowerCase(),
    };
  }
  return out;
}

export function getAvailableYearsFromIndex(index: IndexedPhoto[]): string[] {
  const yrs = new Set<string>();
  for (let i = 0; i < index.length; i++) {
    const y = index[i].yearStr;
    if (y) yrs.add(y);
  }
  return Array.from(yrs).sort((a, b) => Number(b) - Number(a));
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function filterAndSortPhotos(
  index: IndexedPhoto[],
  filters: MediaFilterState,
  search: string,
  usageCounts: Record<string, number>
): PhotoItem[] {
  const q = search.trim();
  const checkUsage = filters.hideUsed || filters.usageFilter !== 'all';
  const checkOrient = filters.orientation !== 'all';
  const checkMinRating = filters.minRating > 0;
  const checkYear = filters.year !== 'all';
  const checkMonth = filters.month !== 'all';
  const checkAspect = filters.aspect !== 'all';
  const checkFrom = Boolean(filters.dateFrom);
  const checkTo = Boolean(filters.dateTo);

  const list: Array<{ item: IndexedPhoto; score: number }> = [];
  for (let i = 0; i < index.length; i++) {
    const item = index[i];
    const p = item.photo;
    if (checkUsage) {
      const used = usageCounts[p.id] || 0;
      if (filters.hideUsed && used > 0) continue;
      if (filters.usageFilter === 'unused' && used > 0) continue;
      if (filters.usageFilter === 'used' && used === 0) continue;
    }
    if (checkOrient && p.orientationType !== filters.orientation) continue;
    if (checkMinRating && p.rating < filters.minRating) continue;
    if (checkYear && item.yearStr !== filters.year) continue;
    if (checkMonth && (!item.validDate || item.monthStr !== filters.month)) continue;
    if (checkAspect && item.aspectBucket !== filters.aspect) continue;
    if (checkFrom && (!item.validDate || item.dayStr < filters.dateFrom)) continue;
    if (checkTo && (!item.validDate || item.dayStr > filters.dateTo)) continue;

    if (q) {
      const m = fuzzyMatch(q, item.hay);
      if (!m.matches) continue;
      list.push({ item, score: m.score });
    } else {
      list.push({ item, score: 0 });
    }
  }

  const sortBy = filters.sortBy;
  list.sort((a, b) => {
    if (q && Math.abs(b.score - a.score) > 5) {
      return b.score - a.score;
    }
    const ia = a.item;
    const ib = b.item;
    switch (sortBy) {
      case 'rating-desc':
        if (ib.sortRating !== ia.sortRating) return ib.sortRating - ia.sortRating;
        return cmpStr(ib.photo.captureDate, ia.photo.captureDate);
      case 'date-desc':
        return cmpStr(ib.photo.captureDate, ia.photo.captureDate);
      case 'date-asc':
        return cmpStr(ia.photo.captureDate, ib.photo.captureDate);
      case 'filename':
        return cmpStr(ia.filenameLower, ib.filenameLower) || cmpStr(ia.photo.filename, ib.photo.filename);
      case 'aspect':
        return ib.photo.aspectRatio - ia.photo.aspectRatio;
    }
  });

  const out = new Array<PhotoItem>(list.length);
  for (let i = 0; i < list.length; i++) out[i] = list[i].item.photo;
  return out;
}
