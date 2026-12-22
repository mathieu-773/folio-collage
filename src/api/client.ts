import type { CollageDocument, CollagePage, ExportOptions, PhotoItem, ProjectFile } from '@shared/types';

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
  return `/api/media/image/${encodeURIComponent(photoId)}?tier=${tier}`;
}

export async function fetchHealth(): Promise<{ ok: boolean; sampleDir: string }> {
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
  const res = await fetch('/api/media/sample', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load sample photos');
  return data;
}

export async function uploadPhotosApi(files: FileList | File[]): Promise<{
  photos: PhotoItem[];
  errors: Array<{ file: string; error: string }>;
}> {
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
  const form = new FormData();
  form.append('photoId', photoId);
  form.append('file', file);
  const res = await fetch('/api/project/relink-file', { method: 'POST', body: form });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to relink file');
  return data.photo;
}

export async function clearCacheApi(): Promise<{ clearedBytes: number }> {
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
