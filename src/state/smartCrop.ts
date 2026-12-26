// Smart crop bridge: YuNet faces -> D-FINE fallback -> centre (locked
// 2026-12-25). Detection/solver run in Rust (src-tauri/src/smart);
// this module only moves JSON and converts the solver window to the
// frame image pan/zoom model. No signal = centre crop exactly.
import { invoke } from '@tauri-apps/api/core';
import { getCacheDirValue, isTauri } from '../api/client';
import type { CanvasConfig, Frame, PhotoItem } from '@shared/types';

export interface SmartBox { x: number; y: number; w: number; h: number }
export interface SmartFace { bbox: SmartBox; eyes: [[number, number], [number, number]]; conf: number }
export interface SmartObject { class: string; conf: number; bbox: SmartBox }
export interface SmartDetections {
  faces: SmartFace[];
  objects: SmartObject[];
  pipelineVersion: number;
  classes?: string[]; // Subject | Maybe | Background, from last solve
}
export interface SmartSolveResult {
  window: SmartBox;
  reason: string;
  headsKept: number;
  headsTotal: number;
  marginAchieved: number | null;
  zoom: number;
  classes: string[];
}

export async function smartStatus(): Promise<{ available: boolean; reason: string | null }> {
  if (!isTauri) return { available: false, reason: 'web' };
  try {
    return await invoke('smart_status');
  } catch {
    return { available: false, reason: 'unavailable' };
  }
}

export async function smartIndex(
  photos: PhotoItem[]
): Promise<Record<string, SmartDetections>> {
  if (!isTauri || photos.length === 0) return {};
  const cacheDir = getCacheDirValue() ?? '';
  const res = await invoke<{ results: Record<string, SmartDetections>; available: boolean }>(
    'smart_index',
    {
      photos: photos.map((p) => ({ id: p.id, path: p.absolutePath, hash: p.hash || p.id })),
      cacheDir,
    }
  );
  return res.available ? res.results : {};
}

export async function smartSolve(
  det: SmartDetections,
  aspect: number,
  pins: boolean[] | null
): Promise<SmartSolveResult | null> {
  if (!isTauri) return null;
  try {
    return await invoke<SmartSolveResult>('smart_solve', {
      faces: det.faces,
      objects: det.objects,
      aspect,
      pins,
    });
  } catch {
    return null;
  }
}

/** Cover window (zoom=1) for photo aspect into frame aspect. */
export function coverWindow(photoAspect: number, frameAspect: number): SmartBox {
  if (photoAspect > frameAspect) {
    const w = frameAspect / photoAspect;
    return { x: (1 - w) / 2, y: 0, w, h: 1 };
  }
  const h = photoAspect / frameAspect;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

/** Solver window -> frame image pan/zoom. Centre window = pan 0, zoom 1. */
export function windowToPanZoom(
  win: SmartBox,
  photoAspect: number,
  frameAspect: number
): { panX: number; panY: number; zoom: number } {
  const cover = coverWindow(photoAspect, frameAspect);
  const zoom = cover.w / Math.max(1e-6, win.w);
  const cx = win.x + win.w / 2;
  const cy = win.y + win.h / 2;
  return {
    panX: (0.5 - cx) / win.w,
    panY: (0.5 - cy) / win.h,
    zoom,
  };
}

/** Current visible photo window for a frame (debug overlay mapping). */
export function currentWindow(
  frame: Frame,
  canvas: CanvasConfig,
  photo: PhotoItem
): SmartBox {
  const frameAspect = (frame.w * canvas.widthMm) / Math.max(1e-6, frame.h * canvas.heightMm);
  const photoAspect = photo.width / Math.max(1, photo.height);
  const cover = coverWindow(photoAspect, frameAspect);
  const zoom = frame.image?.zoom ?? 1;
  const w = cover.w / zoom;
  const h = cover.h / zoom;
  const cx = 0.5 - (frame.image?.panX ?? 0) * w;
  const cy = 0.5 - (frame.image?.panY ?? 0) * h;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

export function frameAspect(frame: Frame, canvas: CanvasConfig): number {
  return (frame.w * canvas.widthMm) / Math.max(1e-6, frame.h * canvas.heightMm);
}
