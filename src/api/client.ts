import type { AgentIdState, CanvasConfig, CollageDocument, CollagePage, ExportOptions, PhotoItem, ProjectFile } from '@shared/types';
import { computeImageTransform } from '@shared/geometry';
import { canvasToPixels } from '@shared/presets';
import { usedPhotoIds } from '@shared/projectExport';
import { convertFileSrc, invoke as tauriInvoke } from '@tauri-apps/api/core';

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
export function getCacheDirValue(): string | null {
  return cacheDir;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return tauriInvoke<T>(cmd, args);
}

function assetUrl(path: string): string {
  return convertFileSrc(path);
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
        mirror: Boolean(frame.image.mirror),
      }];
    });
  return { widthPx, heightPx, background: hexToRgba(document.canvas.backgroundColor), frames };
}

function stripPageAgentIds<T extends object>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete copy.agentId;
  delete copy.agentFrameNext;
  const frames = (copy.frames as Array<Record<string, unknown>> | undefined) ||
    ((copy.document as Record<string, unknown> | undefined)?.frames as Array<Record<string, unknown>> | undefined);
  if (frames) for (const f of frames) delete f.agentId;
  return copy as T;
}

function buildProjectFile(payload: {
  document: CollageDocument; pages?: CollagePage[]; activePageId?: string; pageSetup?: CanvasConfig;
  photos: PhotoItem[]; sourceFolders: Array<{ path: string; recursive: boolean }>; filePath?: string;
  agentIds?: AgentIdState;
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
    document: stripPageAgentIds(payload.document),
    pageSetup: payload.pageSetup,
    pages: payload.pages?.map((pg) => ({ ...stripPageAgentIds(pg), document: stripPageAgentIds(pg.document) })),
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


export interface ScanErrorItem {
  file: string;
  error: string;
}

export interface ScanResponse {
  folder: string;
  recursive: boolean;
  photos: PhotoItem[];
  skipped: number;
  errors: ScanErrorItem[];
  cancelled?: boolean;
  /** Photos that needed a full pixel decode in this scan. */
  fullDecodes?: number;
  /** Photos refreshed from header metadata only (no decode). */
  metadataRefreshes?: number;
}

export interface ScanProgressEvent {
  scanId: string;
  phase: 'discovering' | 'scanning' | 'done';
  discovered: number;
  processed: number;
  total: number;
  currentFile: string;
  cancelled: boolean;
}

export interface ScanBatchEvent {
  scanId: string;
  photos: PhotoItem[];
  cacheDir: string;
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

export async function cancelScanApi(scanId: string): Promise<void> {
  if (!isTauri || !scanId) return;
  try {
    await invoke('cancel_scan', { scanId });
  } catch {
    // ignore if scan already finished
  }
}

export async function scanFolderStreamApi(
  folder: string,
  recursive: boolean,
  opts: {
    scanId: string;
    /** Rescan: EXIF/stars/dates from headers only, no pixel decode
     *  for unchanged files. */
    metadataOnly?: boolean;
    onProgress?: (ev: ScanProgressEvent) => void;
    onBatch?: (ev: ScanBatchEvent) => void;
  }
): Promise<ScanResponse> {
  if (!isTauri) {
    return scanFolderApi(folder, recursive);
  }
  const { listen } = await import('@tauri-apps/api/event');
  const unProgress = await listen<ScanProgressEvent>('scan:progress', (e) => {
    if (e.payload.scanId === opts.scanId) opts.onProgress?.(e.payload);
  });
  const unBatch = await listen<ScanBatchEvent>('scan:batch', (e) => {
    if (e.payload.scanId === opts.scanId) {
      setCacheDir(e.payload.cacheDir);
      opts.onBatch?.(e.payload);
    }
  });
  try {
    const data = await invoke<ScanResponse & { cacheDir?: string }>('scan_folder', {
      folder,
      recursive,
      scanId: opts.scanId,
      metadataOnly: opts.metadataOnly ?? false,
    });
    setCacheDir(data.cacheDir);
    return data;
  } finally {
    unProgress();
    unBatch();
  }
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

export interface ExportProgressEvent {
  exportId: string;
  stage: 'rendering' | 'encoding' | 'packaging';
  completedFrames: number;
  totalFrames: number;
  currentPage: number;
  totalPages: number;
  pageName: string;
}

export async function exportCollageApi(
  document: CollageDocument,
  photos: PhotoItem[],
  options: ExportOptions,
  onProgress?: (ev: ExportProgressEvent) => void
): Promise<{ blob?: Blob; filename?: string; savedPath?: string; widthPx?: number; heightPx?: number }> {
  if (isTauri) {
    const dpi = options.dpi && options.dpi > 0 ? options.dpi : document.canvas.dpi;
    const plan = buildRenderPlan(document, photos, dpi);
    const extMap: Record<string, string> = { jpeg: 'jpg', png: 'png', tiff: 'tif', webp: 'webp', pdf: 'pdf' };
    const baseName = (options.filename || document.title || 'collage')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
      .trim() || 'collage';
    const outPath = options.saveToPath?.trim() || (await pickSavePath(`${baseName}.${extMap[options.format]}`));
    if (!outPath) throw new Error('Export cancelled');
    const exportId = `exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = onProgress
      ? await listen<ExportProgressEvent>('export-progress', (e) => {
          if (e.payload.exportId === exportId) onProgress(e.payload);
        })
      : null;
    try {
      const res = await invoke<{ savedPath: string; widthPx: number; heightPx: number }>('export_plan', {
        plan, outPath, format: options.format, quality: options.quality, dpi,
        pageWidthMm: document.canvas.widthMm, pageHeightMm: document.canvas.heightMm,
        chromaSubsampling: options.chromaSubsampling,
        exportId,
      });
      return { savedPath: res.savedPath, filename: res.savedPath.split('/').pop(), widthPx: res.widthPx, heightPx: res.heightPx };
    } finally {
      unlisten?.();
    }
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

export async function cacheSizeApi(): Promise<{ bytes: number } | null> {
  if (isTauri) return invoke('cache_size');
  return null;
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
  options: ExportOptions,
  onProgress?: (ev: ExportProgressEvent) => void
): Promise<{ blob?: Blob; filename?: string; savedPath?: string; pageCount?: number }> {
  if (isTauri) {
    const dpi = options.dpi && options.dpi > 0 ? options.dpi : pages[0]?.document.canvas.dpi ?? 300;
    const plans = pages.map((p) => ({
      name: p.name,
      pageWidthMm: p.document.canvas.widthMm,
      pageHeightMm: p.document.canvas.heightMm,
      plan: buildRenderPlan(p.document, photos, dpi),
    }));
    const safeBase = (options.filename || '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const defaultZip = safeBase ? `${safeBase}-pages.zip` : 'collage-pages.zip';
    const outPath = options.saveToPath?.trim() || (await pickSavePath(defaultZip));
    if (!outPath) throw new Error('Export cancelled');
    const first = pages[0]?.document.canvas;
    const exportId = `exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = onProgress
      ? await listen<ExportProgressEvent>('export-progress', (e) => {
          if (e.payload.exportId === exportId) onProgress(e.payload);
        })
      : null;
    try {
      const res = await invoke<{ savedPath: string; pageCount: number }>('export_batch', {
        plans, outPath, format: options.format, quality: options.quality, dpi,
        pageWidthMm: first?.widthMm ?? 297, pageHeightMm: first?.heightMm ?? 210,
        chromaSubsampling: options.chromaSubsampling,
        exportId,
      });
      return { savedPath: res.savedPath, filename: res.savedPath.split('/').pop(), pageCount: res.pageCount };
    } finally {
      unlisten?.();
    }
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


// --- Project storage + bundle export/import ------------------------------
// A stored project is the full editor state for one project. In the
// desktop app each record lives as JSON under app-data/projects/<id>.json
// (Rust: projects_list / project_write / project_delete). In a plain
// browser (dev) records live in localStorage under folio.projects.v1.
//
// A bundle (.folio.zip, desktop only) packages project.json plus the
// original image files under images/, with photo paths in the bundled
// JSON rewritten to those relative entries, so a project can move to
// another machine. Import always assigns a fresh id and timestamps, so
// importing never overwrites an existing project.

export interface StoredProjectState {
  pages: CollagePage[];
  activePageId: string;
  pageSetup?: CanvasConfig;
  photos: PhotoItem[];
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  agentIds?: AgentIdState;
}

export interface StoredProjectRecord {
  id: string;
  title: string;
  createdAt: string;
  modifiedAt: string;
  /** Monotonic/unique write token stamped by this app process so own-write
   * detection doesn't rely solely on float string formatting. */
  writeId?: string;
  /** Attribution for the disk watcher: 'gui'/'agent-live' = this app
   * process, 'agent' = headless CLI/MCP. Absent on older records. */
  lastWriter?: 'gui' | 'agent-live' | 'agent';
  state: StoredProjectState;
}

const PROJECTS_STORAGE_KEY = 'folio.projects.v1';

function newProjectId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `project-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function isStoredProjectRecord(value: unknown): value is StoredProjectRecord {
  const rec = asRecord(value);
  const state = rec ? asRecord(rec.state) : null;
  return Boolean(
    rec &&
      typeof rec.id === 'string' &&
      typeof rec.title === 'string' &&
      state &&
      Array.isArray(state.pages)
  );
}

function recordBytes(record: StoredProjectRecord): number {
  return new TextEncoder().encode(JSON.stringify(record)).length;
}

function sortByModifiedDesc<T extends { record: StoredProjectRecord }>(entries: T[]): T[] {
  return entries.sort((a, b) =>
    String(b.record.modifiedAt ?? '').localeCompare(String(a.record.modifiedAt ?? ''))
  );
}

function readBrowserProjectRecords(): StoredProjectRecord[] {
  try {
    const raw = localStorage.getItem(PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isStoredProjectRecord) : [];
  } catch {
    return [];
  }
}

function writeBrowserProjectRecords(records: StoredProjectRecord[]): void {
  try {
    localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(records));
  } catch (e) {
    throw new Error(
      `Failed to save project in browser storage: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export interface CorruptProjectFile {
  filename: string;
  path: string;
  error: string;
}

export async function listProjectRecordsWithWarningsApi(): Promise<{
  entries: Array<{ record: StoredProjectRecord; bytes: number; totalPhotoCount?: number }>;
  warnings: CorruptProjectFile[];
}> {
  if (isTauri) {
    try {
      setCacheDir(await invoke<string>('get_cache_dir'));
    } catch {
      // older backend fallback
    }
    const raw = await invoke<
      | {
          entries: Array<{ record: unknown; bytes: number; totalPhotoCount?: number }>;
          warnings?: CorruptProjectFile[];
        }
      | Array<{ record: unknown; bytes: number; totalPhotoCount?: number }>
    >('projects_list');
    const rawEntries = Array.isArray(raw) ? raw : raw.entries;
    const warnings = Array.isArray(raw) ? [] : (raw.warnings ?? []);
    return {
      entries: sortByModifiedDesc(
        rawEntries
          .filter((e) => isStoredProjectRecord(e.record))
          .map((e) => ({
            record: e.record as StoredProjectRecord,
            bytes: e.bytes,
            totalPhotoCount: e.totalPhotoCount,
          }))
      ),
      warnings,
    };
  }
  return {
    entries: sortByModifiedDesc(
      readBrowserProjectRecords().map((record) => ({
        record,
        bytes: recordBytes(record),
        totalPhotoCount: record.state.photos?.length ?? 0,
      }))
    ),
    warnings: [],
  };
}

export async function listProjectRecordsApi(): Promise<
  Array<{ record: StoredProjectRecord; bytes: number }>
> {
  return (await listProjectRecordsWithWarningsApi()).entries;
}

export interface ProjectFileStat {
  mtimeSecs: number;
  mtimeNanos: number;
  bytes: number;
}

export async function statProjectRecordApi(id: string): Promise<ProjectFileStat | null> {
  if (!isTauri) return null;
  return invoke<ProjectFileStat | null>('project_stat', { id });
}

export async function readProjectRecordApi(
  id: string
): Promise<{ record: StoredProjectRecord; bytes: number } | null> {
  if (!isTauri) return null;
  const entry = await invoke<{ record: unknown; bytes: number } | null>('project_read', { id });
  if (!entry || !isStoredProjectRecord(entry.record)) return null;
  return { record: entry.record as StoredProjectRecord, bytes: entry.bytes };
}

export async function writeProjectRecordApi(
  record: StoredProjectRecord
): Promise<ProjectFileStat | null> {
  if (isTauri) {
    return invoke<ProjectFileStat | null>('project_write', { record });
  }
  const records = readBrowserProjectRecords();
  const idx = records.findIndex((r) => r.id === record.id);
  if (idx >= 0) records[idx] = record;
  else records.push(record);
  writeBrowserProjectRecords(records);
  return null;
}

export async function deleteProjectRecordApi(id: string): Promise<void> {
  if (isTauri) {
    await invoke('project_delete', { id });
    return;
  }
  writeBrowserProjectRecords(readBrowserProjectRecords().filter((r) => r.id !== id));
}

// --- Bundle export ---

/** Filename-safe title: strip path-hostile characters, keep the rest. */
function sanitizeTitleForFilename(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned || 'project';
}

/** Zip-entry-safe component: letters/digits (incl. umlauts), dot, dash, underscore. */
function sanitizeEntryComponent(value: string, fallback: string): string {
  const cleaned = value.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export interface ProjectExportOptions {
  /** Bundle only photos placed on a page (default). */
  includeAllLibrary?: boolean;
  /** Exclusive alternative: plain .folio.json, paths only, no images. */
  projectFileOnly?: boolean;
}

export async function exportProjectBundleApi(
  record: StoredProjectRecord,
  options: ProjectExportOptions = {}
): Promise<{ savedPath?: string; blob?: Blob; filename: string; includedCount?: number; skippedCount?: number }> {
  const base = sanitizeTitleForFilename(record.title || 'project');
  if (options.projectFileOnly) {
    const { agentIds: _a, ...cleanState } = record.state;
    const clean: StoredProjectRecord = {
      ...record,
      state: {
        ...cleanState,
        pages: record.state.pages.map((pg) => ({ ...stripPageAgentIds(pg), document: stripPageAgentIds(pg.document) })),
        photos: record.state.photos.map((ph) => { const { agentId: _x, ...rest } = ph; return rest as PhotoItem; }),
      },
    };
    const contents = JSON.stringify(clean, null, 2);
    if (!isTauri) {
      return { blob: new Blob([contents], { type: 'application/json' }), filename: `${base}.folio.json` };
    }
    const { save } = await import('@tauri-apps/plugin-dialog');
    const picked = await save({
      defaultPath: `${base}.folio.json`,
      filters: [{ name: 'Folio project file', extensions: ['json'] }],
    });
    if (!picked) throw new Error('Export cancelled');
    const outPath = /\.json$/i.test(picked) ? picked : `${picked}.json`;
    await invoke('export_project_file', { path: outPath, contents });
    return { savedPath: outPath, filename: outPath.split(/[\\/]/).pop() || `${base}.folio.json` };
  }
  if (!isTauri) {
    // Dev-mode caveat: the browser cannot read the original image files
    // off disk, so this is project JSON only — photo paths still point at
    // the original locations and no images are bundled. Use the desktop
    // app for a self-contained .folio.zip bundle.
    const filename = `${base}.folio.json`;
    return {
      blob: new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }),
      filename,
    };
  }

  // Rewrite each photo to images/<photoId>-<filename> inside the bundle,
  // deduping photos that share a source file (and entry-name collisions).
  const entryBySource = new Map<string, string>();
  const sourceByEntry = new Map<string, string>();
  const files: Array<{ sourcePath: string; entryName: string }> = [];
  const used = usedPhotoIds(record.state.pages);
  const library = options.includeAllLibrary
    ? record.state.photos
    : record.state.photos.filter((ph) => used.has(ph.id));
  const photos = library.map((photo) => {
    const sourcePath = photo.absolutePath;
    if (!sourcePath) return photo;
    let entryName = entryBySource.get(sourcePath);
    if (!entryName) {
      const rawName =
        photo.filename || sourcePath.split(/[\\/]/).pop() || `${photo.id}.jpg`;
      const safeId = sanitizeEntryComponent(photo.id, 'photo');
      const safeName = sanitizeEntryComponent(rawName, `${safeId}.jpg`);
      entryName = `images/${safeId}-${safeName}`;
      for (let n = 2; sourceByEntry.has(entryName); n++) {
        const dot = safeName.lastIndexOf('.');
        const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
        const ext = dot > 0 ? safeName.slice(dot) : '';
        entryName = `images/${safeId}-${stem}-${n}${ext}`;
      }
      entryBySource.set(sourcePath, entryName);
      sourceByEntry.set(entryName, sourcePath);
      files.push({ sourcePath, entryName });
    }
    return { ...photo, absolutePath: entryName, relativePath: entryName };
  });
  const { agentIds: _agentIds, ...cleanState } = record.state;
  const bundled: StoredProjectRecord = {
    ...record,
    state: {
      ...cleanState,
      pages: record.state.pages.map((pg) => ({ ...stripPageAgentIds(pg), document: stripPageAgentIds(pg.document) })),
      photos: photos.map((ph) => { const { agentId: _a, ...rest } = ph; return rest as PhotoItem; }),
    },
  };

  const { save } = await import('@tauri-apps/plugin-dialog');
  const picked = await save({
    defaultPath: `${base}.folio.zip`,
    filters: [{ name: 'Folio project bundle', extensions: ['zip'] }],
  });
  if (!picked) throw new Error('Export cancelled');
  const outPath = /\.zip$/i.test(picked) ? picked : `${picked}.zip`;
  const res = await invoke<{ savedPath: string; includedCount: number; skippedCount: number }>(
    'export_project_bundle',
    { outPath, projectJson: JSON.stringify(bundled, null, 2), files }
  );
  return {
    savedPath: res.savedPath,
    filename: res.savedPath.split(/[\\/]/).pop() || `${base}.folio.zip`,
    includedCount: res.includedCount,
    skippedCount: res.skippedCount,
  };
}

// --- Import ---

function normalizeImportedPhoto(value: unknown): PhotoItem | null {
  const p = asRecord(value);
  if (!p || typeof p.id !== 'string') return null;
  const width = typeof p.width === 'number' ? p.width : 0;
  const height = typeof p.height === 'number' ? p.height : 0;
  const aspectRatio =
    typeof p.aspectRatio === 'number' && p.aspectRatio > 0
      ? p.aspectRatio
      : height > 0
        ? width / height
        : 1;
  const defaults: PhotoItem = {
    id: p.id,
    filename: typeof p.filename === 'string' ? p.filename : '',
    relativePath: typeof p.relativePath === 'string' ? p.relativePath : '',
    absolutePath: typeof p.absolutePath === 'string' ? p.absolutePath : '',
    subfolder: typeof p.subfolder === 'string' ? p.subfolder : '',
    width,
    height,
    aspectRatio,
    orientationType:
      aspectRatio > 1.08 ? 'landscape' : aspectRatio < 1 / 1.08 ? 'portrait' : 'square',
    captureDate: typeof p.captureDate === 'string' ? p.captureDate : new Date(0).toISOString(),
    dateSource: 'file',
    rating: typeof p.rating === 'number' ? p.rating : 0,
    format: typeof p.format === 'string' ? p.format : '',
    colorSpace: typeof p.colorSpace === 'string' ? p.colorSpace : 'srgb',
    hasEmbeddedProfile: p.hasEmbeddedProfile === true,
    fileSize: typeof p.fileSize === 'number' ? p.fileSize : 0,
    hash: typeof p.hash === 'string' ? p.hash : '',
  };
  // Stored photos keep every field they were saved with; the defaults
  // only fill gaps (legacy photoRefs lack aspectRatio/orientationType).
  return { ...defaults, ...(p as Partial<PhotoItem>), id: p.id, width, height, aspectRatio };
}

function normalizeSourceFolders(value: unknown): Array<{ path: string; recursive: boolean }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const folder = asRecord(entry);
    return folder && typeof folder.path === 'string'
      ? [{ path: folder.path, recursive: folder.recursive === true }]
      : [];
  });
}

/**
 * Turn parsed project JSON into a StoredProjectRecord with a fresh id and
 * timestamps. Accepts a stored record (bundle project.json, browser
 * .folio.json) or a legacy ProjectFile (document/pages/photoRefs).
 */
function normalizeImportedProject(parsed: unknown): StoredProjectRecord {
  const root = asRecord(parsed);
  if (!root) throw new Error('Not a Folio project file');
  const now = new Date().toISOString();

  const state = asRecord(root.state);
  if (state) {
    const pages = Array.isArray(state.pages) ? (state.pages as CollagePage[]) : [];
    if (pages.length === 0) throw new Error('Project file contains no pages');
    const activePageId =
      typeof state.activePageId === 'string' &&
      pages.some((page) => page.id === state.activePageId)
        ? state.activePageId
        : pages[0].id;
    return {
      id: newProjectId(),
      title:
        (typeof root.title === 'string' && root.title) ||
        pages[0]?.document?.title ||
        'Untitled project',
      createdAt: now,
      modifiedAt: now,
      state: {
        pages,
        activePageId,
        pageSetup: (state.pageSetup as CanvasConfig | undefined) ?? undefined,
        photos: Array.isArray(state.photos)
          ? state.photos.flatMap((p) => {
              const photo = normalizeImportedPhoto(p);
              return photo ? [photo] : [];
            })
          : [],
        sourceFolders: normalizeSourceFolders(state.sourceFolders),
        agentIds: (state.agentIds as AgentIdState | undefined) ?? undefined,
      },
    };
  }

  // Legacy ProjectFile: pages (or the single document) + photoRefs.
  const document = asRecord(root.document) as CollageDocument | null;
  let pages = Array.isArray(root.pages) ? (root.pages as CollagePage[]) : [];
  if (pages.length === 0 && document) {
    pages = [{ id: 'page-1', name: 'Page 1', document }];
  }
  if (pages.length === 0) throw new Error('Not a Folio project file');
  const activePageId =
    typeof root.activePageId === 'string' &&
    pages.some((page) => page.id === root.activePageId)
      ? root.activePageId
      : pages[0].id;
  return {
    id: newProjectId(),
    title:
      (typeof root.title === 'string' && root.title) ||
      pages[0]?.document?.title ||
      'Untitled project',
    createdAt: now,
    modifiedAt: now,
    state: {
      pages,
      activePageId,
      pageSetup: (root.pageSetup as CanvasConfig | undefined) ?? undefined,
      photos: Array.isArray(root.photoRefs)
        ? root.photoRefs.flatMap((ref) => {
            const photo = normalizeImportedPhoto(ref);
            return photo ? [photo] : [];
          })
        : [],
      sourceFolders: normalizeSourceFolders(root.sourceFolders),
      agentIds: (root.agentIds as AgentIdState | undefined) ?? undefined,
    },
  };
}

function isAbsolutePhotoPath(path: string): boolean {
  return path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

/** Point relative (bundled images/…) photo paths at the extracted files. */
function absolutizeImportedPhotos(
  record: StoredProjectRecord,
  baseDir: string | null | undefined
): StoredProjectRecord {
  if (!baseDir) return record;
  const base = baseDir.replace(/[\\/]+$/, '');
  const photos = record.state.photos.map((photo) => {
    const rel = photo.absolutePath || photo.relativePath;
    if (!rel || isAbsolutePhotoPath(rel)) return photo;
    return { ...photo, absolutePath: `${base}/${rel.replace(/^\.\//, '')}` };
  });
  return { ...record, state: { ...record.state, photos } };
}

function parseImportedProjectJson(text: string): StoredProjectRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Project file is not valid JSON');
  }
  return normalizeImportedProject(parsed);
}

export async function importProjectApi(): Promise<StoredProjectRecord | null> {
  if (isTauri) {
    const path = await pickFile([
      { name: 'Folio project', extensions: ['zip', 'json'] },
    ]);
    if (!path) return null;
    const res = await invoke<{ projectJson: string; baseDir: string | null }>(
      'import_project_bundle',
      { path }
    );
    return absolutizeImportedPhotos(parseImportedProjectJson(res.projectJson), res.baseDir);
  }

  // Browser (dev): JSON only — there is nowhere to extract a bundle to.
  const file = await new Promise<File | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.zip,application/json,application/zip';
    input.style.display = 'none';
    const done = (picked: File | null) => {
      input.remove();
      resolve(picked);
    };
    input.addEventListener('change', () => done(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => done(null));
    document.body.appendChild(input);
    input.click();
  });
  if (!file) return null;
  if (/\.zip$/i.test(file.name) || file.type === 'application/zip') {
    throw new Error(
      'Importing .folio.zip bundles is only supported in the desktop app; ' +
        'in the browser, import a .folio.json project file instead.'
    );
  }
  return parseImportedProjectJson(await file.text());
}

/**
 * Populate the thumbnail/preview cache for a project's photos (e.g. after
 * opening or importing it) and return the resolved photos — files that no
 * longer exist come back flagged `missing`. Browser: photos unchanged.
 */
export async function ensurePhotoCacheApi(
  photos: PhotoItem[],
  sourceFolders: Array<{ path: string; recursive: boolean }> = []
): Promise<PhotoItem[]> {
  if (!isTauri) return photos;
  const resolved = await invoke<{
    photos: PhotoItem[];
    missingCount: number;
    cacheDir?: string;
  }>('resolve_photos', { refs: photos, projectDir: null, sourceFolders });
  setCacheDir(resolved.cacheDir);
  return resolved.photos;
}
