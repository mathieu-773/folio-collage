import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { computeImageTransform } from '../shared/geometry';
import { canvasToPixels } from '../shared/presets';
import { buildSquircleSvgPath } from '../shared/squircle';
import type { CollageDocument, ExportOptions, Frame, PhotoItem } from '../shared/types';
import { loadCanonicalSharp } from './imagePipeline';

export interface ExportResult {
  buffer: Buffer;
  contentType: string;
  extension: string;
  widthPx: number;
  heightPx: number;
  savedPath?: string;
}

function parseHexToRgba(hex: string): { r: number; g: number; b: number; alpha: number } {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return { r: r || 0, g: g || 0, b: b || 0, alpha: 1 };
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return { r: Number.isNaN(r) ? 255 : r, g: Number.isNaN(g) ? 255 : g, b: Number.isNaN(b) ? 255 : b, alpha: 1 };
  }
  return { r: 255, g: 255, b: 255, alpha: 1 };
}

/**
 * Render one frame from its original full-resolution source file using the exact
 * same `computeImageTransform` math as the live preview canvas.
 */
async function renderFrameBuffer(
  frame: Frame,
  doc: CollageDocument,
  photo: PhotoItem,
  canvasWpx: number,
  canvasHpx: number,
  dpi: number
): Promise<{ buffer: Buffer; left: number; top: number } | null> {
  if (!frame.image || photo.missing) return null;

  const left = Math.round(frame.x * canvasWpx);
  const top = Math.round(frame.y * canvasHpx);
  const fw = Math.max(1, Math.round(frame.w * canvasWpx));
  const fh = Math.max(1, Math.round(frame.h * canvasHpx));

  const loaded = await loadCanonicalSharp(photo.absolutePath);
  const t = computeImageTransform(frame, doc.canvas, loaded.width, loaded.height);

  // Target pre-rotation pixel size of the placed image on the export canvas
  const scaledW = Math.max(1, Math.round(t.displayWNorm * canvasWpx));
  const scaledH = Math.max(1, Math.round(t.displayHNorm * canvasHpx));

  // Step 1: Resize original full-resolution source to exact placed pixel dimensions
  let pipeline = loaded.pipeline;
  if (frame.image.mirror) pipeline = pipeline.flop();
  let imgBuf = await pipeline
    .resize(scaledW, scaledH, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .ensureAlpha()
    .png({ compressionLevel: 1 })
    .toBuffer();

  // Step 2: Rotate around center with transparent background, reading ACTUAL rotated dimensions
  let rotW = scaledW;
  let rotH = scaledH;
  if (Math.abs(t.angleDeg) > 0.001) {
    const rotResult = await sharp(imgBuf)
      .rotate(t.angleDeg, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 1 })
      .toBuffer({ resolveWithObject: true });
    imgBuf = rotResult.data;
    rotW = rotResult.info.width;
    rotH = rotResult.info.height;
  }

  // Step 3: Extract frame crop aligned around (rotW/2 - panX*fw, rotH/2 - panY*fh).
  // Safely intersect with [0, rotW] x [0, rotH] so Cover-Lock OFF (intentional whitespace)
  // never throws a sharp extract bounds error!
  const desiredLeft = Math.round(rotW / 2 - t.panX * fw - fw / 2);
  const desiredTop = Math.round(rotH / 2 - t.panY * fh - fh / 2);

  const srcLeft = Math.max(0, desiredLeft);
  const srcTop = Math.max(0, desiredTop);
  const srcRight = Math.min(rotW, desiredLeft + fw);
  const srcBottom = Math.min(rotH, desiredTop + fh);

  let frameBuf: Buffer;
  if (srcRight <= srcLeft || srcBottom <= srcTop) {
    // Entire image panned outside frame (coverLock: false) -> transparent frame
    frameBuf = await sharp({
      create: { width: fw, height: fh, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
  } else {
    const extractW = srcRight - srcLeft;
    const extractH = srcBottom - srcTop;
    const slice = await sharp(imgBuf)
      .extract({ left: srcLeft, top: srcTop, width: extractW, height: extractH })
      .png({ compressionLevel: 1 })
      .toBuffer();

    if (extractW === fw && extractH === fh && srcLeft === desiredLeft && srcTop === desiredTop) {
      frameBuf = slice;
    } else {
      const destLeft = srcLeft - desiredLeft;
      const destTop = srcTop - desiredTop;
      frameBuf = await sharp({
        create: { width: fw, height: fh, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      })
        .composite([{ input: slice, left: destLeft, top: destTop }])
        .png({ compressionLevel: 1 })
        .toBuffer();
    }
  }

  // Step 4: Apply anti-aliased continuous squircle corner mask if cornerRadiusMm > 0
  if (frame.cornerRadiusMm > 0.01) {
    const rPx = (frame.cornerRadiusMm / 25.4) * dpi;
    const pathD = buildSquircleSvgPath(fw, fh, rPx);
    const maskSvg = Buffer.from(
      `<svg width="${fw}" height="${fh}" xmlns="http://www.w3.org/2000/svg">` +
        `<path d="${pathD}" fill="#ffffff"/>` +
        `</svg>`
    );
    frameBuf = await sharp(frameBuf)
      .composite([{ input: maskSvg, blend: 'dest-in' }])
      .png({ compressionLevel: 1 })
      .toBuffer();
  }

  // Step 5: Clip overhanging frames cleanly to [0, canvasWpx] x [0, canvasHpx]
  const visLeft = Math.max(0, left);
  const visTop = Math.max(0, top);
  const visRight = Math.min(canvasWpx, left + fw);
  const visBottom = Math.min(canvasHpx, top + fh);
  if (visRight <= visLeft || visBottom <= visTop) {
    return null;
  }
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;
  if (visW < fw || visH < fh) {
    frameBuf = await sharp(frameBuf)
      .extract({ left: visLeft - left, top: visTop - top, width: visW, height: visH })
      .png({ compressionLevel: 1 })
      .toBuffer();
  }

  return { buffer: frameBuf, left: visLeft, top: visTop };
}

export async function renderCollageExport(
  doc: CollageDocument,
  photosById: Record<string, PhotoItem>,
  options: ExportOptions
): Promise<ExportResult> {
  const dpi = options.dpi && options.dpi > 0 ? options.dpi : doc.canvas.dpi;
  const { widthPx, heightPx } = canvasToPixels({
    widthMm: doc.canvas.widthMm,
    heightMm: doc.canvas.heightMm,
    dpi,
  });

  // Render in ascending zIndex order
  const sortedFrames = [...doc.frames].sort((a, b) => a.zIndex - b.zIndex);
  const overlays: Array<{ input: Buffer; left: number; top: number }> = [];

  for (const frame of sortedFrames) {
    if (!frame.image) continue;
    const photo = photosById[frame.image.photoId];
    if (!photo || photo.missing) continue;
    const rendered = await renderFrameBuffer(frame, doc, photo, widthPx, heightPx, dpi);
    if (rendered) {
      overlays.push({ input: rendered.buffer, left: rendered.left, top: rendered.top });
    }
  }

  const bg = parseHexToRgba(doc.canvas.backgroundColor);
  const base = sharp({
    create: {
      width: widthPx,
      height: heightPx,
      channels: 4,
      background: bg,
    },
  });

  const composited =
    overlays.length > 0 ? base.composite(overlays) : base;

  const quality = Math.max(70, Math.min(100, Math.round(options.quality || 95)));
  const srgbBase = composited.toColorspace('srgb').withIccProfile('srgb').withMetadata({ density: dpi });

  let buffer: Buffer;
  let contentType: string;
  let extension: string;

  switch (options.format) {
    case 'jpeg': {
      buffer = await srgbBase
        .flatten({ background: bg })
        .jpeg({
          quality,
          chromaSubsampling: options.chromaSubsampling === '4:4:4' ? '4:4:4' : '4:2:0',
          mozjpeg: options.chromaSubsampling !== '4:4:4',
        })
        .toBuffer();
      contentType = 'image/jpeg';
      extension = 'jpg';
      break;
    }
    case 'png': {
      buffer = await srgbBase
        .flatten({ background: bg })
        .png({ compressionLevel: 6 })
        .toBuffer();
      contentType = 'image/png';
      extension = 'png';
      break;
    }
    case 'tiff': {
      buffer = await srgbBase
        .flatten({ background: bg })
        .tiff({
          compression: 'lzw',
          xres: dpi / 25.4,
          yres: dpi / 25.4,
          resolutionUnit: 'cm',
        })
        .toBuffer();
      contentType = 'image/tiff';
      extension = 'tif';
      break;
    }
    case 'webp': {
      buffer = await srgbBase
        .flatten({ background: bg })
        .webp({ quality, lossless: quality === 100 })
        .toBuffer();
      contentType = 'image/webp';
      extension = 'webp';
      break;
    }
    case 'pdf': {
      // Embed high-quality sRGB JPEG (4:4:4 for crisp print text/edges) into exact physical mm PDF page
      const jpegBuf = await srgbBase
        .flatten({ background: bg })
        .jpeg({ quality: Math.max(92, quality), chromaSubsampling: '4:4:4' })
        .toBuffer();
      const pdfDoc = await PDFDocument.create();
      pdfDoc.setTitle(doc.title || 'Folio Collage');
      pdfDoc.setCreator('Folio Collage Editor');
      // PDF points = 72 pt per inch; 1 mm = 72 / 25.4 pt
      const ptW = (doc.canvas.widthMm / 25.4) * 72;
      const ptH = (doc.canvas.heightMm / 25.4) * 72;
      const page = pdfDoc.addPage([ptW, ptH]);
      const embedded = await pdfDoc.embedJpg(jpegBuf);
      page.drawImage(embedded, { x: 0, y: 0, width: ptW, height: ptH });
      const pdfBytes = await pdfDoc.save();
      buffer = Buffer.from(pdfBytes);
      contentType = 'application/pdf';
      extension = 'pdf';
      break;
    }
    default:
      throw new Error(`Unsupported export format: ${String(options.format)}`);
  }

  let savedPath: string | undefined;
  if (options.saveToPath && options.saveToPath.trim()) {
    const resolved = path.resolve(options.saveToPath.trim());
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, buffer);
    savedPath = resolved;
  }

  return {
    buffer,
    contentType,
    extension,
    widthPx,
    heightPx,
    savedPath,
  };
}
