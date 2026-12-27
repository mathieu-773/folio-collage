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

// Month search: a recognised month word in the tray search is a hard month
// filter (so "january" shows the January section, not every filename whose
// letters happen to contain j-a-n-u-a-r-y as a subsequence). English and
// German full names, common abbreviations, and >=3-letter prefixes of a full
// name ("janu", "febr", "sept") all count. Remaining tokens keep fuzzy
// filename/folder matching, so "january trips" and "Januar 2026" compose.
// A bare number is NOT a month (too ambiguous with filenames); numeric forms
// need context: "2026-01", "01/2026", "month 1", "Monat 1".
const MONTH_NAMES: ReadonlyArray<readonly string[]> = [
  ['january', 'januar', 'jan'],
  ['february', 'februar', 'feb'],
  ['march', 'marz', 'maerz', 'mar', 'mrz'],
  ['april', 'apr'],
  ['may', 'mai'],
  ['june', 'juni', 'jun'],
  ['july', 'juli', 'jul'],
  ['august', 'aug'],
  ['september', 'sep', 'sept'],
  ['october', 'oktober', 'oct', 'okt'],
  ['november', 'nov'],
  ['december', 'dezember', 'dec', 'dez'],
];

function normalizeSearchToken(token: string): string {
  return token
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/** Month 1-12 for a search token, or null if it is not a month word. */
export function monthFromSearchToken(token: string): number | null {
  const t = normalizeSearchToken(token);
  if (t.length < 3) return null;
  for (let m = 0; m < MONTH_NAMES.length; m++) {
    for (const name of MONTH_NAMES[m]) {
      if (t === name) return m + 1;
      // Prefix of a full name while typing ("janu" -> January). Only full
      // names (>=5 letters) so abbreviations don't swallow longer words.
      if (name.length >= 5 && t.length >= 3 && name.startsWith(t)) return m + 1;
    }
  }
  return null;
}

export interface ParsedTraySearch {
  /** Remaining fuzzy filename/folder query (month/year tokens removed). */
  text: string;
  month: number | null;
  year: string | null;
}

export function parseTraySearch(search: string): ParsedTraySearch {
  const q = search.trim();
  if (!q) return { text: '', month: null, year: null };

  // Numeric year-month forms: 2026-01, 2026/1, 01.2026, 1/2026.
  const ym = q.match(/^(\d{4})[-/.](\d{1,2})$/) ?? q.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (ym) {
    const yearFirst = ym[1].length === 4;
    const month = Number(yearFirst ? ym[2] : ym[1]);
    if (month >= 1 && month <= 12) {
      return { text: '', month, year: yearFirst ? ym[1] : ym[2] };
    }
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  let month: number | null = null;
  let year: string | null = null;
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const norm = normalizeSearchToken(token);
    // "month 1" / "Monat 1" numeric month with explicit context.
    if ((norm === 'month' || norm === 'monat') && month === null) {
      const next = tokens[i + 1] ? Number(normalizeSearchToken(tokens[i + 1])) : NaN;
      if (Number.isInteger(next) && next >= 1 && next <= 12) {
        month = next;
        i++;
        continue;
      }
    }
    if (month === null) {
      const m = monthFromSearchToken(token);
      if (m !== null) {
        month = m;
        continue;
      }
    }
    // A 4-digit year next to a month word filters the year ("Januar 2026");
    // without a month it stays fuzzy text (filenames contain years too).
    if (month !== null && year === null && /^(19|20)\d{2}$/.test(norm)) {
      year = norm;
      continue;
    }
    rest.push(token);
  }
  // Year token may precede the month ("2026 January"): second pass.
  if (month !== null && year === null) {
    const yi = rest.findIndex((t) => /^(19|20)\d{2}$/.test(normalizeSearchToken(t)));
    if (yi !== -1) {
      year = normalizeSearchToken(rest[yi]);
      rest.splice(yi, 1);
    }
  }
  return { text: rest.join(' '), month, year };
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
  const parsed = parseTraySearch(search);
  const q = parsed.text;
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
    if (parsed.month !== null && (!item.validDate || item.monthStr !== String(parsed.month))) continue;
    if (parsed.year !== null && item.yearStr !== parsed.year) continue;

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
