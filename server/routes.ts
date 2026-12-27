import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import type { CollageDocument, CollagePage, ExportOptions, PhotoItem, ProjectFile } from '../shared/types';
import { renderCollageExport } from './exporter';
import {
  SUPPORTED_EXTENSIONS,
  UPLOAD_DIR,
  clearImageCache,
  ensureCacheDirs,
  getCachedImagePath,
  inspectPhotoFile,
  unsupportedFormatReason,
  type CacheTier,
} from './imagePipeline';
import {
  buildProjectFile,
  relinkPhotosFromFolder,
  resolveProjectPhotos,
} from './projectStore';
import { getSamplePhotosDir, listDirectory, scanFolder } from './scanner';
import { createZip } from './zip';

/**
 * In-memory registry mapping photoId -> absolutePath so image thumbnail/preview requests
 * never accept arbitrary unvalidated filesystem paths from query strings alone.
 */
const registeredPhotos = new Map<string, PhotoItem>();

export function registerPhoto(photo: PhotoItem): void {
  registeredPhotos.set(photo.id, photo);
}

export function getRegisteredPhoto(id: string): PhotoItem | undefined {
  return registeredPhotos.get(id);
}

const uploadStorage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    try {
      await ensureCacheDirs();
      cb(null, UPLOAD_DIR);
    } catch (err) {
      cb(err as Error, UPLOAD_DIR);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    const base = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 64);
    const id = crypto.randomBytes(4).toString('hex');
    cb(null, `${base}_${id}${ext}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 120 * 1024 * 1024, files: 100 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (SUPPORTED_EXTENSIONS.has(ext)) {
      cb(null, true);
    } else {
      // Never silent: remember the rejected name so the upload response
      // can report it with a reason.
      const req = _req as unknown as { rejectedUploads?: string[] };
      (req.rejectedUploads ??= []).push(file.originalname);
      cb(null, false);
    }
  },
});

export function createApiRouter(): express.Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({ ok: true, sampleDir: getSamplePhotosDir() });
  });

  // Safe local folder browsing for the Folder Browser modal
  router.get('/fs/list', async (req, res) => {
    try {
      const target = typeof req.query.path === 'string' ? req.query.path : undefined;
      const listing = await listDirectory(target);
      res.json(listing);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to list directory',
      });
    }
  });

  // Scan a local directory for supported photos
  router.post('/media/scan', async (req, res) => {
    try {
      const { folder, recursive = true } = req.body as {
        folder?: string;
        recursive?: boolean;
      };
      const targetFolder = folder?.trim() || getSamplePhotosDir();
      const result = await scanFolder(targetFolder, Boolean(recursive));
      for (const p of result.photos) registerPhoto(p);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to scan folder',
      });
    }
  });

  // Convenience shortcut to scan bundled sample library
  router.post('/media/sample', async (_req, res) => {
    try {
      const result = await scanFolder(getSamplePhotosDir(), true);
      for (const p of result.photos) registerPhoto(p);
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load sample photos',
      });
    }
  });

  // Drag-and-drop / file picker import
  router.post('/media/upload', upload.array('files', 100), async (req, res) => {
    try {
      const files = (req.files as Express.Multer.File[]) ?? [];
      const photos: PhotoItem[] = [];
      const errors: Array<{ file: string; error: string }> = [];

      for (const f of files) {
        try {
          const item = await inspectPhotoFile(f.path, UPLOAD_DIR);
          // Preserve clean original display name
          const named: PhotoItem = { ...item, filename: f.originalname };
          registerPhoto(named);
          photos.push(named);
        } catch (err) {
          errors.push({
            file: f.originalname,
            error: err instanceof Error ? err.message : 'Decode failed',
          });
        }
      }
      const rejected =
        (req as unknown as { rejectedUploads?: string[] }).rejectedUploads ?? [];
      for (const name of rejected) {
        const ext = path.extname(name).toLowerCase();
        errors.push({ file: name, error: unsupportedFormatReason(ext) });
      }
      res.json({ photos, errors });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Upload failed',
      });
    }
  });

  // Cached WebP thumbnail / preview / hi-res serving
  router.get('/media/image/:id', async (req, res) => {
    try {
      const id = req.params.id;
      const tierParam = String(req.query.tier || 'preview');
      const tier: CacheTier =
        tierParam === 'thumb' || tierParam === 'hi' ? tierParam : 'preview';

      const photo = registeredPhotos.get(id);
      if (!photo) {
        res.status(404).json({ error: 'Photo not found in session' });
        return;
      }
      if (photo.missing) {
        res.status(404).json({ error: 'Photo file is missing' });
        return;
      }

      const cachedPath = await getCachedImagePath(photo.absolutePath, tier);
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.sendFile(cachedPath, { dotfiles: 'allow' });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to render image',
      });
    }
  });

  // Cache cleanup endpoint
  router.post('/media/cache/clear', async (_req, res) => {
    try {
      const result = await clearImageCache();
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to clear cache',
      });
    }
  });

  // Full-resolution export (returns downloadable file OR writes directly to disk path)
  router.post('/export', async (req, res) => {
    try {
      const { document, photos, options } = req.body as {
        document: CollageDocument;
        photos: PhotoItem[];
        options: ExportOptions;
      };
      if (!document || !options) {
        res.status(400).json({ error: 'Missing document or export options' });
        return;
      }

      const photosById: Record<string, PhotoItem> = {};
      for (const p of photos ?? []) {
        const reg = registeredPhotos.get(p.id);
        photosById[p.id] = reg && !reg.missing ? reg : p;
      }

      const result = await renderCollageExport(document, photosById, options);

      if (result.savedPath) {
        res.json({
          ok: true,
          savedPath: result.savedPath,
          widthPx: result.widthPx,
          heightPx: result.heightPx,
          sizeBytes: result.buffer.length,
        });
        return;
      }

      const safeName = (options.filename || document.title || 'collage')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'collage';
      res.setHeader('Content-Type', result.contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}.${result.extension}"`
      );
      res.setHeader('X-Export-Width', String(result.widthPx));
      res.setHeader('X-Export-Height', String(result.heightPx));
      res.send(result.buffer);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Export failed',
      });
    }
  });

  // Batch export: render every page, return one ZIP (01-Name.jpg, 02-...)
  router.post('/export/batch', async (req, res) => {
    try {
      const { pages, photos, options } = req.body as {
        pages: CollagePage[];
        photos: PhotoItem[];
        options: ExportOptions;
      };
      if (!pages?.length || !options) {
        res.status(400).json({ error: 'Missing pages or export options' });
        return;
      }
      const photosById: Record<string, PhotoItem> = {};
      for (const p of photos ?? []) {
        const reg = registeredPhotos.get(p.id);
        photosById[p.id] = reg && !reg.missing ? reg : p;
      }
      const files: Array<{ name: string; data: Buffer }> = [];
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        const result = await renderCollageExport(page.document, photosById, {
          ...options,
          saveToPath: undefined,
        });
        const safe =
          (page.name || `page-${i + 1}`).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') ||
          `page-${i + 1}`;
        files.push({
          name: `${String(i + 1).padStart(2, '0')}-${safe}.${result.extension}`,
          data: result.buffer,
        });
      }
      const zip = createZip(files);
      if (options.saveToPath && options.saveToPath.trim()) {
        const resolved = path.resolve(options.saveToPath.trim());
        await fs.mkdir(path.dirname(resolved), { recursive: true });
        await fs.writeFile(resolved, zip);
        res.json({
          ok: true,
          savedPath: resolved,
          sizeBytes: zip.length,
          pageCount: pages.length,
        });
        return;
      }
      const safeBase = (options.filename || '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const zipName = safeBase ? `${safeBase}-pages.zip` : 'collage-pages.zip';
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
      res.send(zip);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Batch export failed',
      });
    }
  });

  // Save project JSON (optionally writes directly to disk path if supplied)
  router.post('/project/save', async (req, res) => {
    try {
      const { document, photos, sourceFolders, filePath, pages, activePageId } = req.body as {
        document: CollageDocument;
        photos: PhotoItem[];
        sourceFolders: Array<{ path: string; recursive: boolean }>;
        filePath?: string;
        pages?: CollagePage[];
        activePageId?: string;
      };
      const project = buildProjectFile(
        document, photos ?? [], sourceFolders ?? [], filePath, pages, activePageId
      );

      if (filePath && filePath.trim()) {
        const resolved = path.resolve(filePath.trim());
        await fs.mkdir(path.dirname(resolved), { recursive: true });
        await fs.writeFile(resolved, JSON.stringify(project, null, 2), 'utf8');
        res.json({ ok: true, savedPath: resolved, project });
        return;
      }

      res.json({ ok: true, project });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save project',
      });
    }
  });

  // Open project JSON from disk path OR uploaded JSON payload
  router.post('/project/open', async (req, res) => {
    try {
      const { filePath, project: rawProject } = req.body as {
        filePath?: string;
        project?: ProjectFile;
      };

      let project: ProjectFile;
      if (filePath && filePath.trim()) {
        const content = await fs.readFile(path.resolve(filePath.trim()), 'utf8');
        project = JSON.parse(content) as ProjectFile;
      } else if (rawProject) {
        project = rawProject;
      } else {
        res.status(400).json({ error: 'Provide either filePath or project payload' });
        return;
      }

      const { photos, missingCount } = await resolveProjectPhotos(project, filePath);
      for (const p of photos) {
        if (!p.missing) registerPhoto(p);
      }

      res.json({
        document: project.document,
        pages: project.pages,
        activePageId: project.activePageId,
        sourceFolders: project.sourceFolders ?? [],
        photos,
        missingCount,
        filePath: filePath ? path.resolve(filePath.trim()) : undefined,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to open project',
      });
    }
  });

  // Relink missing photos by searching a chosen folder
  router.post('/project/relink', async (req, res) => {
    try {
      const { missingPhotos, searchFolder } = req.body as {
        missingPhotos: Array<{ id: string; filename: string }>;
        searchFolder: string;
      };
      if (!searchFolder || !Array.isArray(missingPhotos)) {
        res.status(400).json({ error: 'Missing missingPhotos or searchFolder' });
        return;
      }
      const relinked = await relinkPhotosFromFolder(missingPhotos, searchFolder);
      for (const r of relinked) registerPhoto(r.item);
      res.json({ relinked });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Relink failed',
      });
    }
  });

  // Relink a single missing photo to a specific file uploaded by user
  router.post('/project/relink-file', upload.single('file'), async (req, res) => {
    try {
      const targetId = String(req.body.photoId || '');
      const file = req.file;
      if (!targetId || !file) {
        res.status(400).json({ error: 'Missing photoId or file' });
        return;
      }
      const item = await inspectPhotoFile(file.path, UPLOAD_DIR);
      const updated: PhotoItem = {
        ...item,
        id: targetId,
        filename: file.originalname,
        missing: false,
      };
      registerPhoto(updated);
      res.json({ photo: updated });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to relink file',
      });
    }
  });

  return router;
}
