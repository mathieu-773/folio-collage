import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp, { type Sharp } from 'sharp';
import type { PhotoItem } from '../shared/types';
import { classifyOrientation, extractPhotoMetadata } from './metadata';

const execFileAsync = promisify(execFile);

export const SUPPORTED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.heif',
  '.avif',
]);

/** Image formats Folio cannot decode — reported, not silently skipped. */
export const UNSUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.bmp', '.gif', '.jxl', '.svg', '.ico', '.psd', '.apng', '.cr2', '.cr3',
  '.nef', '.arw', '.dng', '.orf', '.rw2', '.raf', '.pef', '.srw', '.erf',
  '.kdc', '.mrw', '.x3f', '.iiq',
]);

export function unsupportedFormatReason(ext: string): string {
  return `unsupported format ${ext || '(no extension)'} (supported: JPG, PNG, WebP, TIFF, HEIC, AVIF)`;
}

export const CACHE_ROOT = path.resolve(process.cwd(), '.cache', 'folio-collage');
export const UPLOAD_DIR = path.join(CACHE_ROOT, 'uploads');
/** Bump when PhotoItem metadata extraction changes; old entries re-inspect. */
const META_CACHE_VERSION = 2;

export type CacheTier = 'thumb' | 'preview' | 'hi';

const TIER_MAX_DIM: Record<CacheTier, number> = {
  thumb: 380,
  preview: 1600,
  hi: 3200,
};

let heifConvertChecked = false;
let heifConvertAvailable = false;

async function hasHeifConvert(): Promise<boolean> {
  if (heifConvertChecked) return heifConvertAvailable;
  heifConvertChecked = true;
  try {
    await execFileAsync('heif-convert', ['--version'], { timeout: 5000 });
    heifConvertAvailable = true;
  } catch {
    heifConvertAvailable = false;
  }
  return heifConvertAvailable;
}

export function isHeicFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.heic' || ext === '.heif' || ext === '.avif';
}

export async function ensureCacheDirs(): Promise<void> {
  await fs.mkdir(path.join(CACHE_ROOT, 'thumb'), { recursive: true });
  await fs.mkdir(path.join(CACHE_ROOT, 'preview'), { recursive: true });
  await fs.mkdir(path.join(CACHE_ROOT, 'hi'), { recursive: true });
  await fs.mkdir(path.join(CACHE_ROOT, 'decoded'), { recursive: true });
  await fs.mkdir(path.join(CACHE_ROOT, 'meta'), { recursive: true });
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
}

export async function computeFileHash(filePath: string): Promise<string> {
  const stat = await fs.stat(filePath);
  return crypto
    .createHash('sha1')
    .update(`${path.resolve(filePath)}|${stat.size}|${stat.mtimeMs}`)
    .digest('hex')
    .slice(0, 20);
}

/**
 * Decode a HEIC/HEIF file to a canonical upright sRGB PNG buffer via:
 * 1) native `heif-convert` CLI (libheif + libde265)
 * 2) `libheif-js` WASM fallback
 *
 * Orientation note: `heif-convert` applies HEIF `irot`/`imir` transforms to the output PNG
 * pixels directly, so we do NOT apply EXIF `.rotate()` again on the decoded PNG (avoiding
 * double-rotation). Color profiles embedded by `heif-convert` are converted to sRGB by sharp.
 */
async function decodeHeicToBuffer(filePath: string): Promise<Buffer> {
  if (await hasHeifConvert()) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-heic-'));
    const tmpOut = path.join(tmpDir, 'out.png');
    try {
      await execFileAsync('heif-convert', ['-q', '100', filePath, tmpOut], {
        timeout: 30000,
      });
      // heif-convert may write out.png or out-1.png for multi-image containers
      let outFile = tmpOut;
      try {
        await fs.access(outFile);
      } catch {
        const entries = await fs.readdir(tmpDir);
        const png = entries.find((e) => e.endsWith('.png'));
        if (!png) throw new Error('heif-convert produced no PNG output');
        outFile = path.join(tmpDir, png);
      }
      const pngBuf = await fs.readFile(outFile);
      // Normalize to sRGB without double-rotating (strip orientation metadata only)
      return await sharp(pngBuf, { failOn: 'none' })
        .toColorspace('srgb')
        .withIccProfile('srgb')
        .png({ compressionLevel: 2 })
        .toBuffer();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  // Fallback: libheif-js WASM decoder
  const libheifMod = (await import('libheif-js')) as unknown as {
    default?: { HeifDecoder: new () => { decode(data: Uint8Array): Array<{ get_width(): number; get_height(): number; display(data: { data: Uint8ClampedArray; width: number; height: number }, cb: (d: unknown) => void): void }> } };
    HeifDecoder?: new () => { decode(data: Uint8Array): Array<{ get_width(): number; get_height(): number; display(data: { data: Uint8ClampedArray; width: number; height: number }, cb: (d: unknown) => void): void }> };
  };
  const lib = libheifMod.default ?? libheifMod;
  const HeifDecoder = lib.HeifDecoder;
  if (!HeifDecoder) {
    throw new Error('No HEIC decoder available (heif-convert missing and libheif-js unavailable)');
  }
  const input = await fs.readFile(filePath);
  const decoder = new HeifDecoder();
  const images = decoder.decode(new Uint8Array(input));
  if (!images || images.length === 0) {
    throw new Error(`libheif-js could not decode ${path.basename(filePath)}`);
  }
  const img = images[0];
  const width = img.get_width();
  const height = img.get_height();
  const rgba = new Uint8ClampedArray(width * height * 4);
  await new Promise<void>((resolve, reject) => {
    img.display({ data: rgba, width, height }, (result) => {
      if (!result) reject(new Error('HEIF WASM display failed'));
      else resolve();
    });
  });
  return await sharp(Buffer.from(rgba.buffer), {
    raw: { width, height, channels: 4 },
  })
    .toColorspace('srgb')
    .withIccProfile('srgb')
    .png({ compressionLevel: 2 })
    .toBuffer();
}

/**
 * Decode any supported photo into a canonical upright, sRGB-converted Sharp instance.
 * Both previews/thumbnails and full-resolution exports go through this exact pipeline,
 * guaranteeing consistent EXIF orientation and Display P3 -> sRGB color management.
 */
export async function loadCanonicalSharp(filePath: string): Promise<{
  pipeline: Sharp;
  width: number;
  height: number;
  format: string;
  colorSpace: string;
  hasEmbeddedProfile: boolean;
}> {
  if (isHeicFile(filePath)) {
    const cacheHash = await computeFileHash(filePath);
    await ensureCacheDirs();
    const cachedPng = path.join(CACHE_ROOT, 'decoded', `${cacheHash}.png`);
    let pngBuf: Buffer;
    try {
      pngBuf = await fs.readFile(cachedPng);
    } catch {
      pngBuf = await decodeHeicToBuffer(filePath);
      await fs.writeFile(cachedPng, pngBuf).catch(() => {});
    }
    const meta = await sharp(pngBuf, { failOn: 'none' }).metadata();
    const rawMeta = await sharp(filePath, { failOn: 'none' }).metadata().catch(() => null);
    return {
      pipeline: sharp(pngBuf, { failOn: 'none' }).toColorspace('srgb').withIccProfile('srgb'),
      width: meta.width ?? 1,
      height: meta.height ?? 1,
      format: path.extname(filePath).slice(1).toLowerCase() || 'heic',
      colorSpace: rawMeta?.space ?? 'srgb',
      hasEmbeddedProfile: Boolean(rawMeta?.icc),
    };
  }

  const rawMeta = await sharp(filePath, { failOn: 'none' }).metadata();
  const orient = rawMeta.orientation ?? 1;
  const swapped = orient >= 5 && orient <= 8;
  const width = (swapped ? rawMeta.height : rawMeta.width) ?? 1;
  const height = (swapped ? rawMeta.width : rawMeta.height) ?? 1;
  const hasEmbeddedProfile = Boolean(rawMeta.icc);

  // `.rotate()` with no arg applies EXIF Orientation 1..8 and strips the tag.
  // `.toColorspace('srgb')` + `.withIccProfile('srgb')` uses libvips + lcms2 to transform
  // Display P3 / AdobeRGB / wide-gamut ICC profiles into standard sRGB pixels.
  let pipeline = sharp(filePath, { failOn: 'none' }).rotate();
  if (hasEmbeddedProfile) {
    pipeline = pipeline.toColorspace('srgb').withIccProfile('srgb');
  } else {
    pipeline = pipeline.toColorspace('srgb');
  }

  return {
    pipeline,
    width,
    height,
    format: rawMeta.format ?? path.extname(filePath).slice(1).toLowerCase(),
    colorSpace: hasEmbeddedProfile ? 'icc-converted-srgb' : rawMeta.space ?? 'srgb',
    hasEmbeddedProfile,
  };
}

/**
 * Inspect a single file and build its PhotoItem descriptor (cached by hash).
 */
export async function inspectPhotoFile(
  filePath: string,
  rootFolder?: string
): Promise<PhotoItem> {
  const absPath = path.resolve(filePath);
  const stat = await fs.stat(absPath);
  const hash = await computeFileHash(absPath);
  await ensureCacheDirs();
  const metaCachePath = path.join(CACHE_ROOT, 'meta', `${hash}.json`);

  const relPath = rootFolder ? path.relative(path.resolve(rootFolder), absPath) : path.basename(absPath);
  const relDir = path.dirname(relPath);
  const subfolder = relDir === '.' ? '' : relDir.split(path.sep).join('/');

  try {
    // Versioned cache: unversioned/old entries are treated as misses so
    // metadata fixes (e.g. filename-date fallback) actually take effect
    // for photos scanned before the fix.
    const raw = JSON.parse(await fs.readFile(metaCachePath, 'utf8')) as {
      version?: number;
      item?: PhotoItem;
    };
    if (raw.version === META_CACHE_VERSION && raw.item) {
      return {
        ...raw.item,
        filename: path.basename(absPath),
        absolutePath: absPath,
        relativePath: relPath.split(path.sep).join('/'),
        subfolder,
        missing: false,
      };
    }
  } catch {
    // Miss — inspect fresh
  }

  const meta = await extractPhotoMetadata(absPath);
  let width = 1;
  let height = 1;
  let format = path.extname(absPath).slice(1).toLowerCase();
  let colorSpace = 'srgb';
  let hasEmbeddedProfile = false;

  if (isHeicFile(absPath)) {
    const loaded = await loadCanonicalSharp(absPath);
    width = loaded.width;
    height = loaded.height;
    format = loaded.format;
    colorSpace = loaded.colorSpace;
    hasEmbeddedProfile = loaded.hasEmbeddedProfile;
  } else {
    const smeta = await sharp(absPath, { failOn: 'none' }).metadata();
    const orient = smeta.orientation ?? meta.exifOrientation ?? 1;
    const swapped = orient >= 5 && orient <= 8;
    width = (swapped ? smeta.height : smeta.width) ?? 1;
    height = (swapped ? smeta.width : smeta.height) ?? 1;
    format = smeta.format ?? format;
    hasEmbeddedProfile = Boolean(smeta.icc);
    colorSpace = hasEmbeddedProfile ? 'wide-gamut/icc' : smeta.space ?? 'srgb';
  }

  const item: PhotoItem = {
    id: `photo_${hash}`,
    filename: path.basename(absPath),
    relativePath: relPath.split(path.sep).join('/'),
    absolutePath: absPath,
    subfolder,
    width,
    height,
    aspectRatio: width / Math.max(1, height),
    orientationType: classifyOrientation(width, height),
    captureDate: meta.captureDate,
    dateSource: meta.dateSource,
    rating: meta.rating,
    format,
    colorSpace,
    hasEmbeddedProfile,
    fileSize: stat.size,
    hash,
    missing: false,
  };

  await fs
    .writeFile(metaCachePath, JSON.stringify({ version: META_CACHE_VERSION, item }))
    .catch(() => {});
  return item;
}

/**
 * Get or generate a cached WebP thumbnail / preview / hi-res image file on disk.
 */
export async function getCachedImagePath(filePath: string, tier: CacheTier): Promise<string> {
  await ensureCacheDirs();
  const hash = await computeFileHash(filePath);
  const outPath = path.join(CACHE_ROOT, tier, `${hash}.webp`);

  try {
    await fs.access(outPath);
    return outPath;
  } catch {
    // Generate
  }

  const maxDim = TIER_MAX_DIM[tier];
  const quality = tier === 'thumb' ? 82 : tier === 'preview' ? 88 : 92;
  const loaded = await loadCanonicalSharp(filePath);

  await loaded.pipeline
    .resize({
      width: maxDim,
      height: maxDim,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality, effort: 3 })
    .toFile(outPath);

  return outPath;
}

export async function clearImageCache(): Promise<{ clearedBytes: number }> {
  let cleared = 0;
  async function measureAndClean(dir: string) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await measureAndClean(full);
        } else {
          const st = await fs.stat(full);
          cleared += st.size;
          await fs.unlink(full);
        }
      }
    } catch {
      // ignore missing
    }
  }
  for (const sub of ['thumb', 'preview', 'hi', 'decoded', 'meta']) {
    await measureAndClean(path.join(CACHE_ROOT, sub));
  }
  return { clearedBytes: cleared };
}
