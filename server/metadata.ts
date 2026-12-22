import fs from 'node:fs/promises';
import path from 'node:path';
import exifr from 'exifr';
import type { DateSource, OrientationType } from '../shared/types';

export interface ParsedPhotoMeta {
  captureDate: string; // ISO string
  dateSource: DateSource;
  rating: number; // 0..5
  exifOrientation: number;
  width?: number;
  height?: number;
  colorSpace?: string;
}

function normalizeRating(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const r = Math.round(raw);
    if (r < 0) return 0; // Adobe rejected (-1) treated as unrated
    return Math.min(5, r);
  }
  if (typeof raw === 'string') {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return normalizeRating(n);
  }
  return 0;
}

function ratingFromPercent(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  if (raw <= 0) return 0;
  if (raw <= 1) return 1;
  if (raw <= 25) return 2;
  if (raw <= 50) return 3;
  if (raw <= 75) return 4;
  return 5;
}

function parseExifDate(raw: unknown): Date | null {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    // Handle EXIF format "YYYY:MM:DD HH:MM:SS"
    const m = raw.trim().match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (m) {
      const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
      const d = new Date(iso);
      if (!Number.isNaN(d.getTime())) return d;
    }
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

/**
 * Date embedded in common camera/phone filenames, e.g.
 * IMG_20260619_coast.heic, DSC_20260812_..., IMG-20260619-WA0001.jpg,
 * PXL_20260619_123456789.jpg, Screenshot_2026-06-19-12-34-56.png.
 * Used between EXIF and file mtime: mtime is meaningless after a git clone,
 * a copy, or a download, while the filename date usually survives all three.
 */
export function parseFilenameDate(filename: string): Date | null {
  const base = path.basename(filename);
  const m =
    base.match(/(?:^|[^\d])(19\d{2}|20\d{2})[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12]\d|3[01])(?:[-_]([01]\d|2[0-3])[-_]?([0-5]\d)(?:[-_]?([0-5]\d))?)?/) ??
    base.match(/(?:^|[^\d])(19\d{2}|20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:[-_]([01]\d|2[0-3])([0-5]\d)([0-5]\d)?)?/);
  if (!m) return null;
  const [, y, mo, d, hh = '12', mm = '00', ss = '00'] = m;
  const date = new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss));
  // Reject overflow dates like 2026-02-31 rolling into March
  if (
    date.getUTCFullYear() !== +y ||
    date.getUTCMonth() !== +mo - 1 ||
    date.getUTCDate() !== +d
  ) {
    return null;
  }
  return date;
}

export function classifyOrientation(width: number, height: number): OrientationType {
  if (height <= 0) return 'square';
  const ratio = width / height;
  if (ratio > 1.08) return 'landscape';
  if (ratio < 1 / 1.08) return 'portrait';
  return 'square';
}

/**
 * Fallback XMP parser scanning raw bytes for <xmp:Rating> or xmp:Rating="..."
 * for containers where exifr skips XMP blocks (e.g. certain HEIC files).
 */
function scanRawXmpRating(buffer: Buffer): number {
  const text = buffer.toString('latin1');
  const elem = text.match(/<xmp:Rating>\s*(-?\d+)\s*<\/xmp:Rating>/i);
  if (elem) return normalizeRating(elem[1]);
  const attr = text.match(/xmp:Rating=["'](-?\d+)["']/i);
  if (attr) return normalizeRating(attr[1]);
  return 0;
}

/**
 * Extract EXIF DateTimeOriginal/CreateDate/ModifyDate, Orientation, and XMP Rating.
 * Falls back cleanly to file modification time (dateSource: 'file') when missing.
 */
export async function extractPhotoMetadata(filePath: string): Promise<ParsedPhotoMeta> {
  const stat = await fs.stat(filePath);
  const ext = path.extname(filePath).toLowerCase();

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await exifr.parse(filePath, {
      exif: true,
      xmp: true,
      tiff: true,
      iptc: false,
      icc: false,
      jfif: false,
      translateValues: false,
      translateKeys: true,
      mergeOutput: true,
    })) as Record<string, unknown> | null;
  } catch {
    parsed = null;
  }

  let dateObj: Date | null = null;
  if (parsed) {
    dateObj =
      parseExifDate(parsed.DateTimeOriginal) ??
      parseExifDate(parsed.CreateDate) ??
      parseExifDate(parsed.DateTimeDigitized) ??
      parseExifDate(parsed.ModifyDate);
  }

  const filenameDate = dateObj ? null : parseFilenameDate(filePath);
  const dateSource: DateSource = dateObj ? 'exif' : filenameDate ? 'filename' : 'file';
  const captureDate = (dateObj ?? filenameDate ?? stat.mtime).toISOString();

  let rating = 0;
  if (parsed) {
    if (parsed.Rating !== undefined) {
      rating = normalizeRating(parsed.Rating);
    } else if (parsed.RatingPercent !== undefined) {
      rating = ratingFromPercent(parsed.RatingPercent);
    }
  }
  if (rating === 0 && (ext === '.jpg' || ext === '.jpeg' || ext === '.heic' || ext === '.heif')) {
    try {
      const fh = await fs.open(filePath, 'r');
      const head = Buffer.alloc(Math.min(stat.size, 262144));
      await fh.read(head, 0, head.length, 0);
      await fh.close();
      rating = scanRawXmpRating(head);
    } catch {
      // Ignore raw scan errors
    }
  }

  const rawOrientation = parsed?.Orientation;
  const exifOrientation =
    typeof rawOrientation === 'number' && rawOrientation >= 1 && rawOrientation <= 8
      ? rawOrientation
      : 1;

  return {
    captureDate,
    dateSource,
    rating,
    exifOrientation,
  };
}
