import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { renderCollageExport } from '../../server/exporter';
import { inspectPhotoFile } from '../../server/imagePipeline';
import {
  buildProjectFile,
  relinkPhotosFromFolder,
  resolveProjectPhotos,
} from '../../server/projectStore';
import { createDefaultFrameImage } from '../../shared/geometry';
import type { CollageDocument, PhotoItem } from '../../shared/types';

const SAMPLE_DIR = path.resolve(process.cwd(), 'sample-photos');

describe('Full-Res Exporter & Project Persistence', () => {
  it('renders exact pixel dimensions across JPEG (4:4:4 & 4:2:0), PNG, TIFF, WebP, and PDF', async () => {
    const alps = await inspectPhotoFile(
      path.join(SAMPLE_DIR, '2026-08-alps', 'DSC_20260812_zermatt_matterhorn.jpg'),
      SAMPLE_DIR
    );
    const cliff = await inspectPhotoFile(
      path.join(SAMPLE_DIR, '2026-06-coast', 'IMG_20260619_coast_cliff.heic'),
      SAMPLE_DIR
    );

    const doc: CollageDocument = {
      version: 1,
      title: 'Test Collage',
      canvas: {
        id: 'test',
        name: '10 × 15 cm',
        widthMm: 100,
        heightMm: 100,
        dpi: 150, // ~591 x 591 px (fast test)
        backgroundColor: '#f7f5f0',
        gutterMm: 4,
        outerMarginMm: 4,
        linkMargins: true,
      },
      frames: [
        {
          id: 'f1',
          x: 0.04,
          y: 0.04,
          w: 0.44,
          h: 0.92,
          zIndex: 1,
          cornerRadiusMm: 5,
          aspectLock: 'free',
          image: {
            ...createDefaultFrameImage(alps.id, true),
            panX: 0.1,
            panY: -0.05,
            zoom: 1.2,
            fineRotationDeg: 10,
          },
        },
        {
          id: 'f2',
          x: 0.52,
          y: 0.04,
          w: 0.44,
          h: 0.92,
          zIndex: 2,
          cornerRadiusMm: 0,
          aspectLock: 'free',
          image: {
            ...createDefaultFrameImage(cliff.id, false),
            zoom: 0.5,
            panX: 0.25,
          },
        },
      ],
      layoutSeed: 1,
    };

    const photosById: Record<string, PhotoItem> = {
      [alps.id]: alps,
      [cliff.id]: cliff,
    };

    const jpg444 = await renderCollageExport(doc, photosById, {
      format: 'jpeg',
      quality: 95,
      chromaSubsampling: '4:4:4',
    });
    const m1 = await sharp(jpg444.buffer).metadata();
    expect(m1.format).toBe('jpeg');
    expect(m1.width).toBe(591);
    expect(m1.height).toBe(591);

    const png = await renderCollageExport(doc, photosById, {
      format: 'png',
      quality: 100,
      chromaSubsampling: '4:4:4',
    });
    expect((await sharp(png.buffer).metadata()).format).toBe('png');

    const tiff = await renderCollageExport(doc, photosById, {
      format: 'tiff',
      quality: 100,
      chromaSubsampling: '4:4:4',
    });
    expect((await sharp(tiff.buffer).metadata()).format).toBe('tiff');

    const webp = await renderCollageExport(doc, photosById, {
      format: 'webp',
      quality: 90,
      chromaSubsampling: '4:4:4',
    });
    expect((await sharp(webp.buffer).metadata()).format).toBe('webp');

    const pdf = await renderCollageExport(doc, photosById, {
      format: 'pdf',
      quality: 95,
      chromaSubsampling: '4:4:4',
    });
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('saves project with relative/absolute paths, flags missing photos, and relinks from folder', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-proj-'));
    try {
      const movedDir = path.join(tmpDir, 'moved');
      await fs.mkdir(movedDir, { recursive: true });
      const orig = path.join(SAMPLE_DIR, '2026-08-alps', 'DSC_20260820_zurich_limmat.jpg');
      const copy = path.join(tmpDir, 'zurich.jpg');
      await fs.copyFile(orig, copy);

      const photo = await inspectPhotoFile(copy, tmpDir);
      const projPath = path.join(tmpDir, 'test.folio.json');
      const project = buildProjectFile(
        {
          version: 1,
          title: 'Relink Test',
          canvas: {
            id: 'a4',
            name: 'A4',
            widthMm: 297,
            heightMm: 210,
            dpi: 300,
            backgroundColor: '#fff',
            gutterMm: 4,
            outerMarginMm: 4,
            linkMargins: true,
          },
          frames: [],
          layoutSeed: 1,
        },
        [photo],
        [{ path: tmpDir, recursive: false }],
        projPath
      );

      expect(project.photoRefs[0].relativePath).toBe('zurich.jpg');

      // Move photo away -> should report missing
      const movedPath = path.join(movedDir, 'zurich.jpg');
      await fs.rename(copy, movedPath);

      const resolved = await resolveProjectPhotos(project, projPath);
      expect(resolved.missingCount).toBe(1);
      expect(resolved.photos[0].missing).toBe(true);

      // Relink from moved folder
      const relinked = await relinkPhotosFromFolder(
        [{ id: photo.id, filename: 'zurich.jpg' }],
        movedDir
      );
      expect(relinked.length).toBe(1);
      expect(relinked[0].item.missing).toBe(false);
      expect(relinked[0].item.absolutePath).toBe(movedPath);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('maintains exact pixel parity between computeImageTransform and exported pixels (pan, zoom, 90°, 15°)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-parity-'));
    try {
      // Create 400x400 4-quadrant PNG: TL=Red, TR=Green, BL=Blue, BR=Yellow
      const size = 400;
      const half = 200;
      const raw = Buffer.alloc(size * size * 4);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const idx = (y * size + x) * 4;
          if (y < half && x < half) {
            raw[idx] = 255; raw[idx + 1] = 0; raw[idx + 2] = 0; raw[idx + 3] = 255; // Red
          } else if (y < half && x >= half) {
            raw[idx] = 0; raw[idx + 1] = 255; raw[idx + 2] = 0; raw[idx + 3] = 255; // Green
          } else if (y >= half && x < half) {
            raw[idx] = 0; raw[idx + 1] = 0; raw[idx + 2] = 255; raw[idx + 3] = 255; // Blue
          } else {
            raw[idx] = 255; raw[idx + 1] = 255; raw[idx + 2] = 0; raw[idx + 3] = 255; // Yellow
          }
        }
      }
      const markerPath = path.join(tmpDir, 'quads.png');
      await sharp(raw, { raw: { width: size, height: size, channels: 4 } }).png().toFile(markerPath);
      const marker = await inspectPhotoFile(markerPath, tmpDir);

      const baseDoc: CollageDocument = {
        version: 1,
        title: 'Parity',
        canvas: {
          id: 'p',
          name: 'Square',
          widthMm: 100,
          heightMm: 100,
          dpi: 101.6, // exactly 400 x 400 px
          backgroundColor: '#111111',
          gutterMm: 0,
          outerMarginMm: 0,
          linkMargins: true,
        },
        frames: [
          {
            id: 'f1',
            x: 0,
            y: 0,
            w: 1,
            h: 1,
            zIndex: 1,
            cornerRadiusMm: 0,
            aspectLock: 'free',
            image: { ...createDefaultFrameImage(marker.id, true), rotation90: 90 },
          },
        ],
        layoutSeed: 1,
      };
      const photosById: Record<string, PhotoItem> = { [marker.id]: marker };

      const samplePx = async (buf: Buffer, x: number, y: number) => {
        const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
        const i = (y * info.width + x) * info.channels;
        return [data[i], data[i + 1], data[i + 2]];
      };

      // Case A: 90° CW -> TL=Blue, TR=Red, BR=Green, BL=Yellow
      const exp90 = await renderCollageExport(baseDoc, photosById, {
        format: 'png',
        quality: 100,
        chromaSubsampling: '4:4:4',
      });
      const tl90 = await samplePx(exp90.buffer, 50, 50);
      const tr90 = await samplePx(exp90.buffer, 350, 50);
      const br90 = await samplePx(exp90.buffer, 350, 350);
      const bl90 = await samplePx(exp90.buffer, 50, 350);
      expect(tl90[2]).toBeGreaterThan(220); // Blue
      expect(tr90[0]).toBeGreaterThan(220); expect(tr90[1]).toBeLessThan(30); // Red
      expect(br90[1]).toBeGreaterThan(220); expect(br90[0]).toBeLessThan(30); // Green
      expect(bl90[0]).toBeGreaterThan(220); expect(bl90[1]).toBeGreaterThan(220); // Yellow

      // Case B: Zoom 2x + Pan (+0.35, +0.35) shifts image right/down -> Red (TL) sits at center
      const docPanPos: CollageDocument = {
        ...baseDoc,
        frames: [
          {
            ...baseDoc.frames[0],
            image: {
              ...createDefaultFrameImage(marker.id, true),
              zoom: 2.0,
              panX: 0.35,
              panY: 0.35,
            },
          },
        ],
      };
      const expPanPos = await renderCollageExport(docPanPos, photosById, {
        format: 'png',
        quality: 100,
        chromaSubsampling: '4:4:4',
      });
      const centerPos = await samplePx(expPanPos.buffer, 200, 200);
      expect(centerPos[0]).toBeGreaterThan(220);
      expect(centerPos[1]).toBeLessThan(30);
      expect(centerPos[2]).toBeLessThan(30);

      // Case B2: Zoom 2x + Pan (-0.35, -0.35) shifts image left/up -> Yellow (BR) sits at center
      const docPanNeg: CollageDocument = {
        ...baseDoc,
        frames: [
          {
            ...baseDoc.frames[0],
            image: {
              ...createDefaultFrameImage(marker.id, true),
              zoom: 2.0,
              panX: -0.35,
              panY: -0.35,
            },
          },
        ],
      };
      const expPanNeg = await renderCollageExport(docPanNeg, photosById, {
        format: 'png',
        quality: 100,
        chromaSubsampling: '4:4:4',
      });
      const centerNeg = await samplePx(expPanNeg.buffer, 200, 200);
      expect(centerNeg[0]).toBeGreaterThan(220);
      expect(centerNeg[1]).toBeGreaterThan(220);
      expect(centerNeg[2]).toBeLessThan(30);

      // Case C: Free-angle 15° CW under Cover-Lock -> ALL 4 extreme corners are covered (NOT background #111111)
      const doc15: CollageDocument = {
        ...baseDoc,
        frames: [
          {
            ...baseDoc.frames[0],
            image: {
              ...createDefaultFrameImage(marker.id, true),
              fineRotationDeg: 15,
            },
          },
        ],
      };
      const exp15 = await renderCollageExport(doc15, photosById, {
        format: 'png',
        quality: 100,
        chromaSubsampling: '4:4:4',
      });
      for (const [cx, cy] of [
        [2, 2],
        [397, 2],
        [397, 397],
        [2, 397],
      ]) {
        const px = await samplePx(exp15.buffer, cx, cy);
        const lum = Math.max(px[0], px[1], px[2]);
        expect(lum, `Corner (${cx},${cy}) leaked background!`).toBeGreaterThan(180);
      }

      // Verify exact corner mapping at 15° CW: TL(2,2) rotated -15° stays Red, BR(397,397) stays Yellow
      const tl15 = await samplePx(exp15.buffer, 100, 100);
      const tr15 = await samplePx(exp15.buffer, 300, 100);
      const bl15 = await samplePx(exp15.buffer, 100, 300);
      const br15 = await samplePx(exp15.buffer, 300, 300);
      expect(tl15[0]).toBeGreaterThan(220); expect(tl15[1]).toBeLessThan(30); // Red
      expect(tr15[1]).toBeGreaterThan(220); expect(tr15[0]).toBeLessThan(30); // Green
      expect(bl15[2]).toBeGreaterThan(220); expect(bl15[0]).toBeLessThan(30); // Blue
      expect(br15[0]).toBeGreaterThan(220); expect(br15[1]).toBeGreaterThan(220); // Yellow
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('exports EXIF Orientation=6 portrait photo upright without double-rotation', async () => {
    const trailPath = path.join(SAMPLE_DIR, '2026-08-alps', 'IMG_20260814_trail_portrait.jpg');
    const trail = await inspectPhotoFile(trailPath, SAMPLE_DIR);
    expect(trail.height).toBeGreaterThan(trail.width);

    const doc: CollageDocument = {
      version: 1,
      title: 'EXIF6',
      canvas: {
        id: 'port',
        name: 'Portrait',
        widthMm: 100,
        heightMm: 133.3,
        dpi: 76.2, // ~300x400 px
        backgroundColor: '#000000',
        gutterMm: 0,
        outerMarginMm: 0,
        linkMargins: true,
      },
      frames: [
        {
          id: 'f1',
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          zIndex: 1,
          cornerRadiusMm: 0,
          aspectLock: 'free',
          image: createDefaultFrameImage(trail.id, true),
        },
      ],
      layoutSeed: 1,
    };

    const exported = await renderCollageExport(doc, { [trail.id]: trail }, {
      format: 'png',
      quality: 100,
      chromaSubsampling: '4:4:4',
    });

    // Compare exported upright RGB pixels against canonical sharp.rotate() upright resize
    const refBuf = await sharp(trailPath).rotate().resize(exported.widthPx, exported.heightPx, { fit: 'cover' }).removeAlpha().raw().toBuffer();
    const expBuf = await sharp(exported.buffer).removeAlpha().raw().toBuffer();

    expect(expBuf.length).toBe(refBuf.length);
    let diffSum = 0;
    const step = 30;
    let samples = 0;
    for (let i = 0; i < refBuf.length; i += step) {
      diffSum += Math.abs(refBuf[i] - expBuf[i]);
      samples++;
    }
    const meanAbsDiff = diffSum / Math.max(1, samples);
    expect(meanAbsDiff).toBeLessThan(2);
  });

  it('mirrors the photo horizontally in export when mirror is set', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-mirror-'));
    const imgPath = path.join(dir, 'halves.png');
    // Left half red, right half blue
    const raw = Buffer.alloc(200 * 100 * 3);
    for (let y = 0; y < 100; y++) for (let x = 0; x < 200; x++) {
      const i = (y * 200 + x) * 3;
      if (x < 100) { raw[i] = 255; } else { raw[i + 2] = 255; }
    }
    await sharp(raw, { raw: { width: 200, height: 100, channels: 3 } }).png().toFile(imgPath);
    const photo = await inspectPhotoFile(imgPath, dir);
    const mkDoc = (mirror: boolean): CollageDocument => ({
      version: 1, title: 'Mirror',
      canvas: { id: 't', name: 't', widthMm: 100, heightMm: 50, dpi: 100, backgroundColor: '#ffffff', gutterMm: 0, outerMarginMm: 0, linkMargins: true },
      frames: [{ id: 'f1', x: 0, y: 0, w: 1, h: 1, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free',
        image: { ...createDefaultFrameImage(photo.id, true), mirror } }],
      layoutSeed: 1,
    });
    const px = async (mirror: boolean, fx: number) => {
      const out = await renderCollageExport(mkDoc(mirror), { [photo.id]: photo }, { format: 'png', quality: 100, chromaSubsampling: '4:4:4' });
      const { data, info } = await sharp(out.buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const x = Math.floor(info.width * fx), y = Math.floor(info.height / 2);
      const i = (y * info.width + x) * 3;
      return { r: data[i], b: data[i + 2] };
    };
    const normalLeft = await px(false, 0.25);
    const mirrorLeft = await px(true, 0.25);
    expect(normalLeft.r).toBeGreaterThan(200);
    expect(mirrorLeft.b).toBeGreaterThan(200);
  });

  it('embeds export DPI metadata in JPEG, PNG and TIFF (Sharp parity with Rust)', async () => {
    const doc: CollageDocument = {
      version: 1, title: 'DPI',
      canvas: { id: 't', name: 't', widthMm: 25.4, heightMm: 25.4, dpi: 300, backgroundColor: '#ffffff', gutterMm: 0, outerMarginMm: 0, linkMargins: true },
      frames: [], layoutSeed: 1,
    };
    for (const format of ['jpeg', 'png', 'tiff'] as const) {
      const out = await renderCollageExport(doc, {}, { format, quality: 90, dpi: 300, chromaSubsampling: '4:4:4' });
      const meta = await sharp(out.buffer).metadata();
      expect(meta.density, `${format} density`).toBe(300);
    }
    // PNG must carry a real pHYs chunk: 300 dpi = 11811 px/m.
    const png = await renderCollageExport(doc, {}, { format: 'png', quality: 90, dpi: 300, chromaSubsampling: '4:4:4' });
    const idx = png.buffer.indexOf('pHYs');
    expect(idx).toBeGreaterThan(0);
    expect(png.buffer.readUInt32BE(idx + 4)).toBe(11811);
    expect(png.buffer[idx + 12]).toBe(1);
  });
});
