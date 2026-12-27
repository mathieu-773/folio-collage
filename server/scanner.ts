import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PhotoItem } from '../shared/types';
import {
  SUPPORTED_EXTENSIONS,
  UNSUPPORTED_IMAGE_EXTENSIONS,
  inspectPhotoFile,
  unsupportedFormatReason,
} from './imagePipeline';

export interface ScanResult {
  folder: string;
  recursive: boolean;
  photos: PhotoItem[];
  skipped: number;
  errors: Array<{ file: string; error: string }>;
}

async function collectFiles(
  dir: string,
  recursive: boolean,
  acc: string[],
  errors: Array<{ file: string; error: string }>
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) {
        await collectFiles(full, true, acc, errors);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SUPPORTED_EXTENSIONS.has(ext)) {
        acc.push(full);
      } else if (UNSUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
        errors.push({ file: entry.name, error: unsupportedFormatReason(ext) });
      }
    }
  }
}

export async function scanFolder(folderPath: string, recursive: boolean): Promise<ScanResult> {
  const resolved = path.resolve(folderPath);
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${resolved}`);
  }

  const files: string[] = [];
  const errors: Array<{ file: string; error: string }> = [];
  await collectFiles(resolved, recursive, files, errors);

  const photos: PhotoItem[] = [];

  // Process in small concurrent batches for snappy folder loads
  const batchSize = 6;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const settled = await Promise.allSettled(
      batch.map((f) => inspectPhotoFile(f, resolved))
    );
    settled.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        photos.push(res.value);
      } else {
        errors.push({
          file: path.basename(batch[idx]),
          error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        });
      }
    });
  }

  return {
    folder: resolved,
    recursive,
    photos,
    skipped: errors.length,
    errors,
  };
}

export interface DirectoryListing {
  currentPath: string;
  parentPath: string | null;
  directories: Array<{ name: string; path: string; imageCount?: number }>;
  imageCountHere: number;
  shortcuts: Array<{ label: string; path: string }>;
}

export function getSamplePhotosDir(): string {
  return path.resolve(process.cwd(), 'sample-photos');
}

export async function listDirectory(targetPath?: string): Promise<DirectoryListing> {
  const home = os.homedir();
  const sampleDir = getSamplePhotosDir();
  const startPath = targetPath ? path.resolve(targetPath) : process.cwd();
  const resolved = path.resolve(startPath);

  const entries = await fs.readdir(resolved, { withFileTypes: true });
  const directories: Array<{ name: string; path: string }> = [];
  let imageCountHere = 0;

  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.cache') continue;
    if (e.name.startsWith('.')) continue;
    const full = path.join(resolved, e.name);
    if (e.isDirectory()) {
      directories.push({ name: e.name, path: full });
    } else if (e.isFile() && SUPPORTED_EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
      imageCountHere++;
    }
  }
  directories.sort((a, b) => a.name.localeCompare(b.name));

  const parent = path.dirname(resolved);
  const shortcuts: Array<{ label: string; path: string }> = [];
  try {
    await fs.access(sampleDir);
    shortcuts.push({ label: 'Sample Library', path: sampleDir });
  } catch {
    // ignore
  }
  shortcuts.push({ label: 'Workspace', path: process.cwd() });
  if (home !== process.cwd()) {
    shortcuts.push({ label: 'Home', path: home });
  }

  return {
    currentPath: resolved,
    parentPath: parent === resolved ? null : parent,
    directories,
    imageCountHere,
    shortcuts,
  };
}
