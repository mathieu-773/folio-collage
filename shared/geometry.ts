import type {
  CanvasConfig,
  ComputedImageTransform,
  Frame,
  FrameImage,
  Rotation90,
} from './types';

export const DEG_TO_RAD = Math.PI / 180;
export const MIN_ZOOM_UNLOCKED = 0.2;
export const MAX_ZOOM = 8;

export function clamp(val: number, min: number, max: number): number {
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

export function normalizeAngle(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a;
}

export function stepRotation90(current: Rotation90, delta: 90 | -90): Rotation90 {
  const next = (((current + delta) % 360) + 360) % 360;
  return next as Rotation90;
}

export function totalRotationDeg(image: Pick<FrameImage, 'rotation90' | 'fineRotationDeg'>): number {
  return image.rotation90 + image.fineRotationDeg;
}

export function createDefaultFrameImage(photoId: string, coverLock = true): FrameImage {
  return {
    photoId,
    panX: 0,
    panY: 0,
    zoom: 1,
    rotation90: 0,
    fineRotationDeg: 0,
    coverLock,
  };
}

/**
 * Exact rotated-corner Cover-Lock geometry used identically by preview and full-res export.
 *
 * Frame physical dims: Fw = frame.w * canvas.widthMm, Fh = frame.h * canvas.heightMm.
 * Source image dims: Iw = imgW, Ih = imgH (already EXIF-orientation normalized).
 * Total rotation: theta = (rotation90 + fineRotationDeg) in radians.
 *
 * A rotated image centered at offset (dx, dy) from frame center covers all 4 frame corners
 * iff the 4 frame corners transformed into image-local coordinates lie inside
 * [-S*Iw/2, +S*Iw/2] x [-S*Ih/2, +S*Ih/2].
 *
 * Half-extents of the axis-aligned frame rotated into image-local axes:
 *   Bw = (Fw/2)*|cos(theta)| + (Fh/2)*|sin(theta)|
 *   Bh = (Fw/2)*|sin(theta)| + (Fh/2)*|cos(theta)|
 *
 * Minimum scale (mm per source pixel) guaranteeing 100% frame coverage:
 *   S_cover(theta) = max(2*Bw / Iw, 2*Bh / Ih)
 *
 * Image-local pan vector (u, v) = R(-theta) * (panX*Fw, panY*Fh) must satisfy:
 *   |u| <= max(0, S*Iw/2 - Bw)
 *   |v| <= max(0, S*Ih/2 - Bh)
 * Rotating (u, v) back by R(+theta) yields exact clamped (panX, panY).
 */
export function computeImageTransform(
  frame: Pick<Frame, 'w' | 'h' | 'image'>,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>,
  imgW: number,
  imgH: number
): ComputedImageTransform {
  const image = frame.image ?? createDefaultFrameImage('');
  const Fw = Math.max(0.001, frame.w * canvas.widthMm);
  const Fh = Math.max(0.001, frame.h * canvas.heightMm);
  const Iw = Math.max(1, imgW);
  const Ih = Math.max(1, imgH);

  const angleDeg = totalRotationDeg(image);
  const theta = angleDeg * DEG_TO_RAD;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const absCos = Math.abs(cosT);
  const absSin = Math.abs(sinT);

  const Bw = (Fw / 2) * absCos + (Fh / 2) * absSin;
  const Bh = (Fw / 2) * absSin + (Fh / 2) * absCos;

  const coverMmPerPixel = Math.max((2 * Bw) / Iw, (2 * Bh) / Ih);
  const minZoom = image.coverLock ? 1 : MIN_ZOOM_UNLOCKED;
  const zoom = clamp(Number.isFinite(image.zoom) ? image.zoom : 1, minZoom, MAX_ZOOM);

  const mmPerPixel = coverMmPerPixel * zoom;
  const imgWmm = Iw * mmPerPixel;
  const imgHmm = Ih * mmPerPixel;

  const rawDxMm = (Number.isFinite(image.panX) ? image.panX : 0) * Fw;
  const rawDyMm = (Number.isFinite(image.panY) ? image.panY : 0) * Fh;

  // Frame-local -> Image-local rotation: R(-theta)
  // Using standard screen coords (x right, y down, positive theta clockwise):
  //   u =  dx*cos + dy*sin
  //   v = -dx*sin + dy*cos
  let u = rawDxMm * cosT + rawDyMm * sinT;
  let v = -rawDxMm * sinT + rawDyMm * cosT;

  const maxU = Math.max(0, imgWmm / 2 - Bw);
  const maxV = Math.max(0, imgHmm / 2 - Bh);

  // When coverLock is enabled, strictly clamp inside rotated bounds.
  // When coverLock is disabled, allow generous panning up to 1.2x half-frame + half-image.
  let clampedU = u;
  let clampedV = v;
  if (image.coverLock) {
    clampedU = clamp(u, -maxU, maxU);
    clampedV = clamp(v, -maxV, maxV);
  } else {
    const looseU = imgWmm / 2 + Bw * 0.85;
    const looseV = imgHmm / 2 + Bh * 0.85;
    clampedU = clamp(u, -looseU, looseU);
    clampedV = clamp(v, -looseV, looseV);
  }

  // Rotate back by R(+theta):
  //   dx = u*cos - v*sin
  //   dy = u*sin + v*cos
  const clampedDxMm = clampedU * cosT - clampedV * sinT;
  const clampedDyMm = clampedU * sinT + clampedV * cosT;

  const panX = clampedDxMm / Fw;
  const panY = clampedDyMm / Fh;

  // Check exact corner coverage tolerance (1e-4 mm)
  const eps = 1e-4;
  const coversFrame =
    imgWmm / 2 - Bw >= -eps &&
    imgHmm / 2 - Bh >= -eps &&
    Math.abs(u) <= maxU + eps &&
    Math.abs(v) <= maxV + eps;

  const effectiveDpi = mmPerPixel > 0 ? 25.4 / mmPerPixel : 0;

  return {
    displayWNorm: imgWmm / Math.max(0.001, canvas.widthMm),
    displayHNorm: imgHmm / Math.max(0.001, canvas.heightMm),
    mmPerPixel,
    panX,
    panY,
    zoom,
    minZoom,
    angleDeg,
    effectiveDpi,
    frameWidthMm: Fw,
    frameHeightMm: Fh,
    coversFrame,
    coverMmPerPixel,
    maxPanX: maxU / Fw,
    maxPanY: maxV / Fh,
  };
}

/**
 * Clamp a FrameImage's pan/zoom in place after user interaction.
 */
export function clampFrameImage(
  frame: Frame,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>,
  imgW: number,
  imgH: number
): Frame {
  if (!frame.image) return frame;
  const t = computeImageTransform(frame, canvas, imgW, imgH);
  return {
    ...frame,
    image: {
      ...frame.image,
      panX: t.panX,
      panY: t.panY,
      zoom: t.zoom,
    },
  };
}

/**
 * Helper used in tests and diagnostics: returns whether all 4 frame corners
 * lie inside the rotated source image rectangle.
 */
export function allFrameCornersInsideImage(
  frame: Pick<Frame, 'w' | 'h' | 'image'>,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>,
  imgW: number,
  imgH: number,
  toleranceMm = 1e-3
): boolean {
  const t = computeImageTransform(frame, canvas, imgW, imgH);
  const Fw = t.frameWidthMm;
  const Fh = t.frameHeightMm;
  const imgWmm = imgW * t.mmPerPixel;
  const imgHmm = imgH * t.mmPerPixel;
  const dx = t.panX * Fw;
  const dy = t.panY * Fh;
  const theta = t.angleDeg * DEG_TO_RAD;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  const corners: Array<[number, number]> = [
    [-Fw / 2, -Fh / 2],
    [Fw / 2, -Fh / 2],
    [Fw / 2, Fh / 2],
    [-Fw / 2, Fh / 2],
  ];

  for (const [cx, cy] of corners) {
    // Vector from image center to frame corner in screen coordinates:
    const rx = cx - dx;
    const ry = cy - dy;
    // Transform into image-local coordinates via R(-theta):
    const lx = rx * cosT + ry * sinT;
    const ly = -rx * sinT + ry * cosT;
    if (Math.abs(lx) > imgWmm / 2 + toleranceMm || Math.abs(ly) > imgHmm / 2 + toleranceMm) {
      return false;
    }
  }
  return true;
}

/**
 * Convert a screen-space pan delta (dxFramePx, dyFramePx) into normalized frame pan delta.
 */
export function deltaPxToPanDelta(
  dxPx: number,
  dyPx: number,
  frameWidthPx: number,
  frameHeightPx: number
): { dPanX: number; dPanY: number } {
  return {
    dPanX: frameWidthPx > 0 ? dxPx / frameWidthPx : 0,
    dPanY: frameHeightPx > 0 ? dyPx / frameHeightPx : 0,
  };
}

/**
 * Check if a frame's physical aspect ratio should be resized to match a preset
 * while keeping the frame center fixed and staying inside canvas bounds.
 */
export function resizeFrameToAspect(
  frame: Frame,
  targetRatio: number,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>
): Frame {
  const safeRatio = clamp(targetRatio, 0.2, 5);
  const curWmm = frame.w * canvas.widthMm;
  const curHmm = frame.h * canvas.heightMm;
  const areaMm2 = curWmm * curHmm;

  // Keep approximate area while adopting target ratio
  let newWmm = Math.sqrt(areaMm2 * safeRatio);
  let newHmm = newWmm / safeRatio;

  // Shrink uniformly if larger than canvas
  if (newWmm > canvas.widthMm) {
    const s = canvas.widthMm / newWmm;
    newWmm *= s;
    newHmm *= s;
  }
  if (newHmm > canvas.heightMm) {
    const s = canvas.heightMm / newHmm;
    newWmm *= s;
    newHmm *= s;
  }

  const newW = newWmm / canvas.widthMm;
  const newH = newHmm / canvas.heightMm;
  const cx = frame.x + frame.w / 2;
  const cy = frame.y + frame.h / 2;
  // Anchor on frame center without clamping into the canvas, so changing
  // ratio and back restores the exact position (frames may hang off-page).
  const x = cx - newW / 2;
  const y = cy - newH / 2;

  return {
    ...frame,
    x,
    y,
    w: newW,
    h: newH,
  };
}

/**
 * Swap frame physical width and height (e.g. 4:3 -> 3:4), centered in place.
 */
export function flipFrameOrientation(
  frame: Frame,
  canvas: Pick<CanvasConfig, 'widthMm' | 'heightMm'>
): Frame {
  const curWmm = frame.w * canvas.widthMm;
  const curHmm = frame.h * canvas.heightMm;
  let newWmm = curHmm;
  let newHmm = curWmm;
  if (newWmm > canvas.widthMm) {
    const s = canvas.widthMm / newWmm;
    newWmm *= s;
    newHmm *= s;
  }
  if (newHmm > canvas.heightMm) {
    const s = canvas.heightMm / newHmm;
    newWmm *= s;
    newHmm *= s;
  }
  const newW = newWmm / canvas.widthMm;
  const newH = newHmm / canvas.heightMm;
  const cx = frame.x + frame.w / 2;
  const cy = frame.y + frame.h / 2;
  return {
    ...frame,
    x: cx - newW / 2,
    y: cy - newH / 2,
    w: newW,
    h: newH,
  };
}

export function getDpiStatus(
  effectiveDpi: number,
  warnThreshold = 150,
  infoThreshold = 200
): 'ok' | 'info' | 'warning' {
  if (effectiveDpi < warnThreshold) return 'warning';
  if (effectiveDpi < infoThreshold) return 'info';
  return 'ok';
}
