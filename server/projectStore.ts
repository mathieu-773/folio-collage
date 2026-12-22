import fs from 'node:fs/promises';
import path from 'node:path';
import type { CollageDocument, CollagePage, PhotoItem, ProjectFile } from '../shared/types';
import { SUPPORTED_EXTENSIONS, inspectPhotoFile } from './imagePipeline';

export function buildProjectFile(
  doc: CollageDocument,
  photos: PhotoItem[],
  sourceFolders: Array<{ path: string; recursive: boolean }>,
  projectFilePath?: string,
  pages?: CollagePage[],
  activePageId?: string
): ProjectFile {
  const projectDir = projectFilePath ? path.dirname(path.resolve(projectFilePath)) : undefined;

  return {
    version: 1,
    title: doc.title,
    savedAt: new Date().toISOString(),
    projectDir,
    sourceFolders: sourceFolders.map((sf) => ({
      path: path.resolve(sf.path),
      recursive: sf.recursive,
    })),
    document: doc,
    pages,
    activePageId,
    photoRefs: photos.map((p) => {
      const relPath = projectDir
        ? path.relative(projectDir, p.absolutePath).split(path.sep).join('/')
        : p.relativePath;
      return {
        id: p.id,
        filename: p.filename,
        relativePath: relPath,
        absolutePath: p.absolutePath,
        subfolder: p.subfolder,
        width: p.width,
        height: p.height,
        captureDate: p.captureDate,
        dateSource: p.dateSource,
        rating: p.rating,
        format: p.format,
        colorSpace: p.colorSpace,
        hasEmbeddedProfile: p.hasEmbeddedProfile,
        fileSize: p.fileSize,
        hash: p.hash,
      };
    }),
  };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve every photo reference inside a saved .folio.json project file.
 * Order:
 *  1) Relative path against project file directory (if provided)
 *  2) Absolute fallback path
 *  3) Same filename found inside project's saved sourceFolders
 *  4) Otherwise return item marked `missing: true` for clean relink UI
 */
export async function resolveProjectPhotos(
  project: ProjectFile,
  projectFilePath?: string
): Promise<{ photos: PhotoItem[]; missingCount: number }> {
  const baseDir = projectFilePath
    ? path.dirname(path.resolve(projectFilePath))
    : project.projectDir;

  // Build quick filename index of sourceFolders only if needed
  let folderIndex: Map<string, string> | null = null;
  async function findByFilename(name: string): Promise<string | null> {
    if (!folderIndex) {
      folderIndex = new Map();
      async function walk(dir: string, recursive: boolean) {
        try {
          const entries = await fs.readdir(dir, { withFileTypes: true });
          for (const e of entries) {
            if (e.name.startsWith('.')) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory() && recursive) {
              await walk(full, true);
            } else if (e.isFile() && SUPPORTED_EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
              if (!folderIndex!.has(e.name.toLowerCase())) {
                folderIndex!.set(e.name.toLowerCase(), full);
              }
            }
          }
        } catch {
          // ignore unreadable dirs
        }
      }
      for (const sf of project.sourceFolders ?? []) {
        await walk(sf.path, sf.recursive);
      }
    }
    return folderIndex.get(name.toLowerCase()) ?? null;
  }

  const photos: PhotoItem[] = [];
  let missingCount = 0;

  for (const ref of project.photoRefs) {
    let foundPath: string | null = null;
    if (baseDir && ref.relativePath && !path.isAbsolute(ref.relativePath)) {
      const candidate = path.resolve(baseDir, ref.relativePath);
      if (await fileExists(candidate)) foundPath = candidate;
    }
    if (!foundPath && ref.absolutePath && (await fileExists(ref.absolutePath))) {
      foundPath = ref.absolutePath;
    }
    if (!foundPath) {
      foundPath = await findByFilename(ref.filename);
    }

    if (foundPath) {
      try {
        const fresh = await inspectPhotoFile(foundPath, baseDir);
        photos.push({
          ...fresh,
          id: ref.id, // Preserve stable photoId so frames stay linked!
          rating: fresh.rating || ref.rating,
          missing: false,
        });
        continue;
      } catch {
        // Fall through to missing
      }
    }

    missingCount++;
    photos.push({
      id: ref.id,
      filename: ref.filename,
      relativePath: ref.relativePath,
      absolutePath: ref.absolutePath,
      subfolder: ref.subfolder,
      width: ref.width,
      height: ref.height,
      aspectRatio: ref.width / Math.max(1, ref.height),
      orientationType:
        ref.width / Math.max(1, ref.height) > 1.08
          ? 'landscape'
          : ref.width / Math.max(1, ref.height) < 1 / 1.08
            ? 'portrait'
            : 'square',
      captureDate: ref.captureDate,
      dateSource: ref.dateSource,
      rating: ref.rating,
      format: ref.format,
      colorSpace: ref.colorSpace,
      hasEmbeddedProfile: ref.hasEmbeddedProfile,
      fileSize: ref.fileSize,
      hash: ref.hash,
      missing: true,
    });
  }

  return { photos, missingCount };
}

/**
 * Scan a user-selected directory to relink one or more missing photos by matching filename.
 */
export async function relinkPhotosFromFolder(
  missingPhotos: Array<{ id: string; filename: string }>,
  searchFolder: string
): Promise<Array<{ id: string; item: PhotoItem }>> {
  const index = new Map<string, string>();
  async function walk(dir: string) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full);
        } else if (e.isFile() && SUPPORTED_EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
          if (!index.has(e.name.toLowerCase())) {
            index.set(e.name.toLowerCase(), full);
          }
        }
      }
    } catch {
      // ignore
    }
  }
  await walk(path.resolve(searchFolder));

  const relinked: Array<{ id: string; item: PhotoItem }> = [];
  for (const mp of missingPhotos) {
    const match = index.get(mp.filename.toLowerCase());
    if (match) {
      const fresh = await inspectPhotoFile(match, searchFolder);
      relinked.push({
        id: mp.id,
        item: { ...fresh, id: mp.id, missing: false },
      });
    }
  }
  return relinked;
}
