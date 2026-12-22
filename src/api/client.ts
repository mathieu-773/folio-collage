import type { CollageDocument, CollagePage, ExportOptions, PhotoItem, ProjectFile } from '@shared/types';
import { computeImageTransform } from '@shared/geometry';
import { canvasToPixels } from '@shared/presets';

// --- Tauri bridge -------------------------------------------------------
// In the desktop app there is no HTTP server: commands go to Rust via
// invoke(), images are served from the Rust-generated cache through the
// asset protocol. In a plain browser (dev), the Express API is used.
export const isTauri =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

let cacheDir: string | null = null;
export function setCacheDir(dir: string | undefined) {
  if (dir) cacheDir = dir;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core');
  return tauriInvoke<T>(cmd, args);
}

function assetUrl(path: string): string {
  // convertFileSrc is synchronous once imported; cache the module fn.
  return assetUrlFn ? assetUrlFn(path) : path;
}
let assetUrlFn: ((path: string) => string) | null = null;
if (isTauri) {
  void import('@tauri-apps/api/core').then((m) => {
    assetUrlFn = m.convertFileSrc;
  });
}

export async function pickFolder(): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const res = await open({ directory: true, multiple: false });
  return typeof res === 'string' ? res : null;
}
export async function pickFile(filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const res = await open({ directory: false, multiple: false, filters });
  return typeof res === 'string' ? res : null;
}
export async function pickSavePath(defaultName: string): Promise<string | null> {
  const { save } = await import('@tauri-apps/plugin-dialog');
  return save({ defaultPath: defaultName });
}

function hexToRgba(hex: string): [number, number, number, number] {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    return [parseInt(clean[0] + clean[0], 16), parseInt(clean[1] + clean[1], 16), parseInt(clean[2] + clean[2], 16), 255];
  }
  return [parseInt(clean.slice(0, 2), 16) || 255, parseInt(clean.slice(2, 4), 16) || 255, parseInt(clean.slice(4, 6), 16) || 255, 255];
}

/** Pixel-space render plan: geometry stays in TS, Rust executes pixels. */
export function buildRenderPlan(document: CollageDocument, photos: PhotoItem[], dpi: number) {
  const { widthPx, heightPx } = canvasToPixels({ widthMm: document.canvas.widthMm, heightMm: document.canvas.heightMm, dpi });
  const byId = new Map(photos.map((p) => [p.id, p]));
  const frames = [...document.frames]
    .sort((a, b) => a.zIndex - b.zIndex)
    .flatMap((frame) => {
      if (!frame.image) return [];
      const photo = byId.get(frame.image.photoId);
      if (!photo || photo.missing) return [];
      const t = computeImageTransform(frame, document.canvas, photo.width, photo.height);
      return [{
        sourcePath: photo.absolutePath,
        left: Math.round(frame.x * widthPx),
        top: Math.round(frame.y * heightPx),
        width: Math.max(1, Math.round(frame.w * widthPx)),
        height: Math.max(1, Math.round(frame.h * heightPx)),
        scaledWidth: Math.max(1, Math.round(t.displayWNorm * widthPx)),
        scaledHeight: Math.max(1, Math.round(t.displayHNorm * heightPx)),
        angleDeg: t.angleDeg,
        panX: t.panX,
        panY: t.panY,
        cornerRadiusPx: (frame.cornerRadiusMm / 25.4) * dpi,
      }];
    });
  return { widthPx, heightPx, background: hexToRgba(document.canvas.backgroundColor), frames };
}

function buildProjectFile(payload: {
  document: CollageDocument; pages?: CollagePage[]; activePageId?: string;
  photos: PhotoItem[]; sourceFolders: Array<{ path: string; recursive: boolean }>; filePath?: string;
}): ProjectFile {
  const projectDir = payload.filePath ? payload.filePath.replace(/\/[^\/]*$/, '') : undefined;
  const rel = (from: string, to: string) => {
    const a = from.split('/').filter(Boolean); const b = to.split('/').filter(Boolean);
    let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
  };
  return {
    version: 1,
    title: payload.document.title,
    savedAt: new Date().toISOString(),
    projectDir,
    sourceFolders: payload.sourceFolders,
    document: payload.document,
    pages: payload.pages,
    activePageId: payload.activePageId,
    photoRefs: payload.photos.map((p) => ({
      id: p.id, filename: p.filename,
      relativePath: projectDir ? rel(projectDir, p.absolutePath) : p.relativePath,
      absolutePath: p.absolutePath, subfolder: p.subfolder,
      width: p.width, height: p.height, captureDate: p.captureDate,
      dateSource: p.dateSource, rating: p.rating, format: p.format,
      colorSpace: p.colorSpace, hasEmbeddedProfile: p.hasEmbeddedProfile,
      fileSize: p.fileSize, hash: p.hash,
    })),
  };
}


export interface ScanResponse {
  folder: string;
  recursive: boolean;
  photos: PhotoItem[];
  skipped: number;
  errors: Array<{ file: string; error: string }>;
}

export interface DirectoryListing {
  currentPath: string;
  parentPath: string | null;
  directories: Array<{ name: string; path: string }>;
  imageCountHere: number;
  shortcuts: Array<{ label: string; path: string }>;
}

export function getImageUrl(photoId: string, tier: 'thumb' | 'preview' | 'hi' = 'preview'): string {
  if (isTauri && cacheDir) {
    const t = tier === 'thumb' ? 'thumb' : 'preview';
    return assetUrl(`${cacheDir}/${photoId}-${t}.jpg`);
  }
  return `/api/media/image/${encodeURIComponent(photoId)}?tier=${tier}`;
}

export async function fetchHealth(): Promise<{ ok: boolean; sampleDir: string }> {
  if (isTauri) return { ok: true, sampleDir: '' };
  const res = await fetch('/api/health');
  if (!res.ok) throw new Error('Backend unavailable');
  return res.json();
}

export async function listFs(targetPath?: string): Promise<DirectoryListing> {
  const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
  const res = await fetch(`/api/fs/list${q}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to list directory');
  return data;
}

export async function scanFolderApi(folder: string, recursive: boolean): Promise<ScanResponse> {
  if (isTauri) {
    const data = await invoke<ScanResponse & { cacheDir?: string }>('scan_folder', { folder, recursive });
    setCacheDir(data.cacheDir);
    return data;
  }
  const res = await fetch('/api/media/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder, recursive }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to scan folder');
  return data;
}

export async function loadSamplePhotosApi(): Promise<ScanResponse> {
  if (isTauri) {
    const data = await invoke<ScanResponse & { cacheDir?: string }>('load_sample_photos');
    setCacheDir(data.cacheDir);
    return data;
  }
  const res = await fetch('/api/media/sample', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load sample photos');
  return data;
}

export async function uploadPhotosApi(files: FileList | File[]): Promise<{
  photos: PhotoItem[];
  errors: Array<{ file: string; error: string }>;
}> {
  if (isTauri) {
    const photos: PhotoItem[] = [];
    const errors: Array<{ file: string; error: string }> = [];
    for (const f of Array.from(files)) {
      try {
        const bytes = Array.from(new Uint8Array(await f.arrayBuffer()));
        const item = await invoke<PhotoItem & { cacheDir?: string }>('save_upload', { name: f.name, bytes });
        setCacheDir(item.cacheDir);
        photos.push(item);
      } catch (e) {
        errors.push({ file: f.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { photos, errors };
  }
  const form = new FormData();
  for (const f of Array.from(files)) {
    form.append('files', f);
  }
  const res = await fetch('/api/media/upload', { method: 'POST', body: form });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Upload failed');
  return data;
}

export async function exportCollageApi(
  document: CollageDocument,
  photos: PhotoItem[],
  options: ExportOptions
): Promise<{ blob?: Blob; filename?: string; savedPath?: string; widthPx?: number; heightPx?: number }> {
  if (isTauri) {
    const dpi = options.dpi && options.dpi > 0 ? options.dpi : document.canvas.dpi;
    const plan = buildRenderPlan(document, photos, dpi);
    const extMap: Record<string, string> = { jpeg: 'jpg', png: 'png', tiff: 'tif', webp: 'webp', pdf: 'pdf' };
    const outPath = options.saveToPath?.trim() || (await pickSavePath(`${document.title || 'collage'}.${extMap[options.format]}`));
    if (!outPath) throw new Error('Export cancelled');
    const res = await invoke<{ savedPath: string; widthPx: number; heightPx: number }>('export_plan', {
      plan, outPath, format: options.format, quality: options.quality, dpi,
      pageWidthMm: document.canvas.widthMm, pageHeightMm: document.canvas.heightMm,
    });
    return { savedPath: res.savedPath, filename: res.savedPath.split('/').pop(), widthPx: res.widthPx, heightPx: res.heightPx };
  }
  const res = await fetch('/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ document, photos, options }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Export failed' }));
    throw new Error(err.error || 'Export failed');
  }
  if (options.saveToPath && options.saveToPath.trim()) {
    return res.json();
  }
  const blob = await res.blob();
  const disp = res.headers.get('Content-Disposition') || '';
  const match = disp.match(/filename="([^"]+)"/);
  const extMap: Record<string, string> = {
    jpeg: 'jpg',
    png: 'png',
    tiff: 'tif',
    webp: 'webp',
    pdf: 'pdf',
  };
  return {
    blob,
    filename: match?.[1] || `${document.title || 'collage'}.${extMap[options.format] || 'jpg'}`,
    widthPx: Number(res.headers.get('X-Export-Width') || 0),
    heightPx: Number(res.headers.get('X-Export-Height') || 0),
  };
}

export async function saveProjectApi(payload: {
  document: CollageDocument;
  pages?: CollagePage[];
  activePageId?: string;
  photos: PhotoItem[];
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  filePath?: string;
}): Promise<{ ok: boolean; savedPath?: string; project: ProjectFile }> {
  if (isTauri) {
    const project = buildProjectFile(payload);
    if (payload.filePath?.trim()) {
      await invoke('write_text_file', { path: payload.filePath.trim(), contents: JSON.stringify(project, null, 2) });
      return { ok: true, savedPath: payload.filePath.trim(), project };
    }
    return { ok: true, project };
  }
  const res = await fetch('/api/project/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save project');
  return data;
}

export async function openProjectApi(payload: {
  filePath?: string;
  project?: ProjectFile;
}): Promise<{
  document: CollageDocument;
  pages?: CollagePage[];
  activePageId?: string;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  photos: PhotoItem[];
  missingCount: number;
  filePath?: string;
}> {
  if (isTauri) {
    let project = payload.project;
    if (!project && payload.filePath?.trim()) {
      const text = await invoke<string>('read_text_file', { path: payload.filePath.trim() });
      project = JSON.parse(text) as ProjectFile;
    }
    if (!project) throw new Error('No project to open');
    const projectDir = payload.filePath ? payload.filePath.replace(/\/[^\/]*$/, '') : project.projectDir;
    const resolved = await invoke<{ photos: PhotoItem[]; missingCount: number; cacheDir?: string }>('resolve_photos', {
      refs: project.photoRefs, projectDir: projectDir ?? null, sourceFolders: project.sourceFolders ?? [],
    });
    setCacheDir(resolved.cacheDir);
    return {
      document: project.document, pages: project.pages, activePageId: project.activePageId,
      sourceFolders: project.sourceFolders ?? [], photos: resolved.photos,
      missingCount: resolved.missingCount, filePath: payload.filePath,
    };
  }
  const res = await fetch('/api/project/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to open project');
  return data;
}

export async function relinkFolderApi(
  missingPhotos: Array<{ id: string; filename: string }>,
  searchFolder: string
): Promise<{ relinked: Array<{ id: string; item: PhotoItem }> }> {
  if (isTauri) {
    const data = await invoke<{ relinked: Array<{ id: string; item: PhotoItem }>; cacheDir?: string }>('relink_folder', { missing: missingPhotos, searchFolder });
    setCacheDir(data.cacheDir);
    return data;
  }
  const res = await fetch('/api/project/relink', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ missingPhotos, searchFolder }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to relink photos');
  return data;
}

export async function relinkSingleFileApi(photoId: string, file: File): Promise<PhotoItem> {
  if (isTauri) {
    const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
    const item = await invoke<PhotoItem & { cacheDir?: string }>('save_upload', { name: file.name, bytes });
    setCacheDir(item.cacheDir);
    return { ...item, id: photoId };
  }
  const form = new FormData();
  form.append('photoId', photoId);
  form.append('file', file);
  const res = await fetch('/api/project/relink-file', { method: 'POST', body: form });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to relink file');
  return data.photo;
}

export async function clearCacheApi(): Promise<{ clearedBytes: number }> {
  if (isTauri) return invoke('clear_cache');
  const res = await fetch('/api/media/cache/clear', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to clear cache');
  return data;
}


export async function exportBatchApi(
  pages: CollagePage[],
  photos: PhotoItem[],
  options: ExportOptions
): Promise<{ blob?: Blob; filename?: string; savedPath?: string; pageCount?: number }> {
  if (isTauri) {
    const dpi = options.dpi && options.dpi > 0 ? options.dpi : pages[0]?.document.canvas.dpi ?? 300;
    const plans = pages.map((p) => ({ name: p.name, plan: buildRenderPlan(p.document, photos, dpi) }));
    const outPath = options.saveToPath?.trim() || (await pickSavePath('collage-pages.zip'));
    if (!outPath) throw new Error('Export cancelled');
    const first = pages[0]?.document.canvas;
    const res = await invoke<{ savedPath: string; pageCount: number }>('export_batch', {
      plans, outPath, format: options.format, quality: options.quality, dpi,
      pageWidthMm: first?.widthMm ?? 297, pageHeightMm: first?.heightMm ?? 210,
    });
    return { savedPath: res.savedPath, filename: res.savedPath.split('/').pop(), pageCount: res.pageCount };
  }
  const res = await fetch('/api/export/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pages, photos, options }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Batch export failed' }));
    throw new Error(err.error || 'Batch export failed');
  }
  if (options.saveToPath && options.saveToPath.trim()) {
    return res.json();
  }
  const disp = res.headers.get('Content-Disposition') || '';
  const match = disp.match(/filename="([^"]+)"/);
  const safeBase = (options.filename || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return {
    blob: await res.blob(),
    filename: match?.[1] || (safeBase ? `${safeBase}-pages.zip` : 'collage-pages.zip'),
  };
}

export async function autosaveWriteApi(contents: string): Promise<void> {
  if (isTauri) await invoke('autosave_write', { contents });
}
export async function autosaveReadApi(): Promise<string | null> {
  if (!isTauri) return null;
  return invoke<string | null>('autosave_read');
}
export async function autosaveClearApi(): Promise<void> {
  if (isTauri) await invoke('autosave_clear');
}
export async function inspectFileApi(path: string): Promise<PhotoItem> {
  const item = await invoke<PhotoItem & { cacheDir?: string }>('inspect_file', { path });
  setCacheDir(item.cacheDir);
  return item;
}
