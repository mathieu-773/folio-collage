import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { getCachedImagePath, inspectPhotoFile, loadCanonicalSharp } from '../../server/imagePipeline';
import { scanFolder } from '../../server/scanner';

const SAMPLE_DIR = path.resolve(process.cwd(), 'sample-photos');

describe('Image Pipeline, HEIC, EXIF Orientation, XMP & Display P3 ICC', () => {
  it('scans all 9 sample photos recursively with accurate metadata', async () => {
    const scan = await scanFolder(SAMPLE_DIR, true);
    expect(scan.photos.length).toBe(9);
    expect(scan.errors.length).toBe(0);

    const zermatt = scan.photos.find((p) => p.filename.includes('zermatt'))!;
    expect(zermatt.rating).toBe(5);
    expect(zermatt.dateSource).toBe('exif');
    expect(zermatt.captureDate.startsWith('2026-08-12')).toBe(true);
    expect(zermatt.orientationType).toBe('landscape');

    const whatsapp = scan.photos.find((p) => p.filename === 'whatsapp_chat_photo.jpg')!;
    expect(whatsapp.rating).toBe(0);
    expect(whatsapp.dateSource).toBe('file');
    expect(whatsapp.width).toBe(640);
    expect(whatsapp.height).toBe(480);
  });

  it('normalizes EXIF Orientation=6 to upright portrait without double-rotation', async () => {
    const trailPath = path.join(SAMPLE_DIR, '2026-08-alps', 'IMG_20260814_trail_portrait.jpg');
    const item = await inspectPhotoFile(trailPath, SAMPLE_DIR);
    expect(item.height).toBeGreaterThan(item.width);
    expect(item.orientationType).toBe('portrait');

    const loaded = await loadCanonicalSharp(trailPath);
    const buf = await loaded.pipeline.png().toBuffer();
    const meta = await sharp(buf).metadata();
    expect(meta.height!).toBeGreaterThan(meta.width!);
    expect(meta.orientation ?? 1).toBe(1);
  });

  it('decodes real .heic photo into cached thumb and preview WebP', async () => {
    const heicPath = path.join(SAMPLE_DIR, '2026-06-coast', 'IMG_20260619_coast_cliff.heic');
    const item = await inspectPhotoFile(heicPath, SAMPLE_DIR);
    expect(item.format).toBe('heic');
    expect(item.height).toBeGreaterThan(item.width);

    const thumbPath = await getCachedImagePath(heicPath, 'thumb');
    const thumbMeta = await sharp(thumbPath).metadata();
    expect(thumbMeta.format).toBe('webp');
    expect(thumbMeta.height!).toBeGreaterThan(thumbMeta.width!);
  });

  it('converts embedded Display P3 ICC profile pixels cleanly to sRGB', async () => {
    const { execFileSync } = await import('node:child_process');
    const p3Path = path.join(SAMPLE_DIR, '2026-06-coast', 'IMG_20260618_coast_sunset_p3.jpg');
    const item = await inspectPhotoFile(p3Path, SAMPLE_DIR);
    expect(item.hasEmbeddedProfile).toBe(true);

    // Read truly unconverted JPEG pixel bytes via Pillow (does not auto-apply ICC)
    const rawUnconverted = execFileSync(
      'python3',
      ['-c', `import sys; from PIL import Image; sys.stdout.buffer.write(Image.open(${JSON.stringify(p3Path)}).convert("RGB").tobytes())`],
      { maxBuffer: 20 * 1024 * 1024 }
    );
    const loaded = await loadCanonicalSharp(p3Path);
    const pngBuf = await loaded.pipeline.toColorspace('srgb').png().toBuffer();
    const pngMeta = await sharp(pngBuf).metadata();
    expect(pngMeta.space).toBe('srgb');

    // Reading back the PNG must NOT double-convert colors
    const convertedBuf = await sharp(pngBuf).raw().toBuffer();
    let diffCount = 0;
    let maxDiff = 0;
    for (let i = 0; i < Math.min(rawUnconverted.length, convertedBuf.length); i += 300) {
      const d = Math.abs(rawUnconverted[i] - convertedBuf[i]);
      if (d > 2) diffCount++;
      if (d > maxDiff) maxDiff = d;
    }
    expect(diffCount).toBeGreaterThan(500);
    expect(maxDiff).toBeGreaterThan(10);
  });
});
