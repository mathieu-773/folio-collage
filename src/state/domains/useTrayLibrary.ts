import { useCallback, useMemo, useRef, useState } from 'react';
import { createDefaultFrameImage } from '@shared/geometry';
import { computeUsageCounts } from '@shared/layouts';
import type { CollageDocument, CollagePage, PhotoItem } from '@shared/types';
import {
  cancelScanApi,
  loadSamplePhotosApi,
  scanFolderStreamApi,
  type ScanErrorItem,
  type ScanProgressEvent,
} from '../../api/client';
import { createHistoryState, pushHistory, type HistoryState } from '../history';
import { normalizePhotoSelection, type PhotoSelectionState } from '../photoSelection';
import type { SmartDetections } from '../smartCrop';
import type { AgentTxSnapshot, ToastItem } from './types';

interface UseTrayLibraryArgs {
  photos: PhotoItem[];
  setPhotos: React.Dispatch<React.SetStateAction<PhotoItem[]>>;
  photosRef: React.MutableRefObject<PhotoItem[]>;
  photosById: Record<string, PhotoItem>;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  setSourceFolders: React.Dispatch<React.SetStateAction<Array<{ path: string; recursive: boolean }>>>;
  pagesWithActive: CollagePage[];
  activePageId: string;
  doc: CollageDocument;
  history: HistoryState<CollageDocument>;
  setHistory: React.Dispatch<React.SetStateAction<HistoryState<CollageDocument>>>;
  pageHistories: React.MutableRefObject<Map<string, HistoryState<CollageDocument>>>;
  applyProjectTx: (label: string, afterPartial: Partial<AgentTxSnapshot>) => void;
  editingFrameId: string | null;
  setEditingFrameId: React.Dispatch<React.SetStateAction<string | null>>;
  setPhotoSelection: React.Dispatch<React.SetStateAction<PhotoSelectionState>>;
  setFocusedPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  setSmartDetections: React.Dispatch<React.SetStateAction<Record<string, SmartDetections>>>;
  smartIndexedRef: React.MutableRefObject<Set<string>>;
  projectSessionRef: React.MutableRefObject<number>;
  defaultCoverLock: boolean;
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
}

export function useTrayLibrary({
  photos,
  setPhotos,
  photosRef,
  photosById,
  sourceFolders,
  setSourceFolders,
  pagesWithActive,
  activePageId,
  doc,
  history,
  setHistory,
  pageHistories,
  applyProjectTx,
  editingFrameId,
  setEditingFrameId,
  setPhotoSelection,
  setFocusedPhotoId,
  setSmartDetections,
  smartIndexedRef,
  projectSessionRef,
  defaultCoverLock,
  pushToast,
}: UseTrayLibraryArgs) {
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressEvent | null>(null);
  const [scanErrors, setScanErrors] = useState<ScanErrorItem[]>([]);
  const activeScanIdRef = useRef<string | null>(null);
  const startFolderScanRef = useRef<
    (folder: string, recursive: boolean, append: boolean, metadataOnly?: boolean) => Promise<boolean>
  >(async () => false);
  const [pendingDeletePhotoIds, setPendingDeletePhotoIds] = useState<string[] | null>(null);

  const usageCounts = useMemo(() => computeUsageCounts(pagesWithActive), [pagesWithActive]);
  const missingPhotos = useMemo(() => photos.filter((p) => p.missing), [photos]);

  const loadInitialSampleLibrary = useCallback(
    async (isCancelled?: () => boolean) => {
      setLoadingLibrary(true);
      try {
        const res = await loadSamplePhotosApi();
        if (isCancelled?.()) return;
        setPhotos(res.photos);
        setSourceFolders([{ path: res.folder, recursive: res.recursive }]);
        const byHint = (sub: string) => res.photos.find((p) => p.filename.includes(sub));
        const seeded = [
          byHint('zermatt'),
          byHint('coast_cliff'),
          byHint('alpine_lake'),
          byHint('alpine_chalet'),
        ];
        if (seeded.every(Boolean)) {
          setHistory((prev) => {
            const nextDoc: CollageDocument = {
              ...prev.present,
              frames: prev.present.frames.map((f, idx) => {
                const p = seeded[idx];
                return p ? { ...f, image: createDefaultFrameImage(p.id, defaultCoverLock) } : f;
              }),
            };
            return createHistoryState(nextDoc);
          });
        }
      } catch {
        // Silent fallback if sample folder absent
      } finally {
        if (!isCancelled?.()) setLoadingLibrary(false);
      }
    },
    [defaultCoverLock, setHistory, setPhotos, setSourceFolders]
  );

  const abortActiveScan = useCallback(() => {
    const id = activeScanIdRef.current;
    if (!id) return;
    activeScanIdRef.current = null;
    void cancelScanApi(id);
    setScanProgress(null);
    setScanErrors([]);
    setLoadingLibrary(false);
  }, []);

  const setLibrary = useCallback(
    (nextPhotos: PhotoItem[], folders?: Array<{ path: string; recursive: boolean }>, append = false) => {
      const prevById = new Map(photosRef.current.map((p) => [p.id, p]));
      const changedIds = nextPhotos
        .filter((p) => {
          const prev = prevById.get(p.id);
          return prev && prev.hash !== p.hash;
        })
        .map((p) => p.id);
      if (changedIds.length > 0) {
        for (const id of changedIds) smartIndexedRef.current.delete(id);
        setSmartDetections((prev) => {
          const next = { ...prev };
          for (const id of changedIds) delete next[id];
          return next;
        });
      }
      if (append) {
        setPhotos((prev) => {
          const map = new Map(prev.map((p) => [p.id, p]));
          for (const p of nextPhotos) map.set(p.id, p);
          return Array.from(map.values());
        });
        if (folders) {
          setSourceFolders((prev) => {
            const seen = new Set(prev.map((f) => f.path));
            return [...prev, ...folders.filter((f) => !seen.has(f.path))];
          });
        }
      } else {
        setPhotos(nextPhotos);
        if (folders) setSourceFolders(folders);
      }
    },
    [photosRef, setPhotos, setSmartDetections, setSourceFolders, smartIndexedRef]
  );

  const clearScanErrors = useCallback(() => {
    setScanErrors([]);
  }, []);

  const reportImportErrors = useCallback(
    (errors: ScanErrorItem[]) => {
      if (errors.length === 0) return;
      setScanErrors((prev) => [...prev, ...errors]);
      const names = errors.slice(0, 3).map((e) => e.file).join(', ');
      const more = errors.length > 3 ? ` +${errors.length - 3} more` : '';
      pushToast(
        `${errors.length} file${errors.length === 1 ? '' : 's'} not imported: ${names}${more}, details in tray`,
        'warn'
      );
    },
    [pushToast]
  );

  const cancelFolderScan = useCallback(() => {
    const id = activeScanIdRef.current;
    if (!id) return;
    setScanProgress((prev) => (prev && prev.scanId === id ? { ...prev, cancelled: true } : prev));
    void cancelScanApi(id);
  }, []);

  const reindexLibrary = useCallback(async (): Promise<boolean> => {
    if (sourceFolders.length === 0) {
      pushToast('No source folders to rescan', 'info');
      return false;
    }
    let ok = true;
    for (const f of sourceFolders) {
      const stepOk = await startFolderScanRef.current(f.path, f.recursive, true, true);
      if (!stepOk) {
        ok = false;
        break;
      }
    }
    if (ok) pushToast('Library rescanned (EXIF/stars refreshed)', 'success');
    return ok;
  }, [sourceFolders, pushToast]);

  const startFolderScan = useCallback(
    async (folder: string, recursive: boolean, append: boolean, metadataOnly = false): Promise<boolean> => {
      const prevId = activeScanIdRef.current;
      if (prevId) void cancelScanApi(prevId);

      const scanId = `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const session = projectSessionRef.current;
      activeScanIdRef.current = scanId;
      let firstBatch = true;
      let streamedAny = false;

      setLoadingLibrary(true);
      setScanErrors([]);
      setScanProgress({
        scanId,
        phase: 'discovering',
        discovered: 0,
        processed: 0,
        total: 0,
        currentFile: '',
        cancelled: false,
      });

      try {
        const res = await scanFolderStreamApi(folder, recursive, {
          scanId,
          metadataOnly,
          onProgress: (ev) => {
            if (activeScanIdRef.current === scanId && projectSessionRef.current === session) {
              setScanProgress(ev);
            }
          },
          onBatch: (ev) => {
            if (activeScanIdRef.current !== scanId || projectSessionRef.current !== session || ev.photos.length === 0) {
              return;
            }
            streamedAny = true;
            if (!append && firstBatch) {
              firstBatch = false;
              setLibrary(ev.photos, [{ path: folder, recursive }], false);
            } else {
              firstBatch = false;
              setLibrary(ev.photos, undefined, true);
            }
          },
        });
        if (activeScanIdRef.current !== scanId || projectSessionRef.current !== session) return false;
        if (res.errors && res.errors.length > 0) {
          setScanErrors(res.errors);
        }
        if (res.cancelled) {
          if (streamedAny || res.photos.length > 0) {
            setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], append);
          }
          pushToast(
            res.photos.length > 0 ? `Scan cancelled (${res.photos.length} loaded)` : 'Scan cancelled',
            'info'
          );
          return false;
        }
        setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], append);
        if (!metadataOnly) {
          pushToast(`Loaded ${res.photos.length} photo${res.photos.length === 1 ? '' : 's'}`, 'success');
        }
        if (res.errors.length > 0) {
          const names = res.errors.slice(0, 3).map((e) => e.file).join(', ');
          const more = res.errors.length > 3 ? ` +${res.errors.length - 3} more` : '';
          pushToast(
            `${res.errors.length} file${res.errors.length === 1 ? '' : 's'} not imported: ${names}${more}, details in tray`,
            'warn'
          );
        } else if (res.skipped > 0) {
          pushToast(`Skipped ${res.skipped} unreadable file${res.skipped === 1 ? '' : 's'}`, 'warn');
        }
        return true;
      } catch (err) {
        if (activeScanIdRef.current === scanId && projectSessionRef.current === session) {
          pushToast(err instanceof Error ? err.message : 'Scan failed', 'error');
        }
        return false;
      } finally {
        if (activeScanIdRef.current === scanId && projectSessionRef.current === session) {
          activeScanIdRef.current = null;
          setScanProgress(null);
          setLoadingLibrary(false);
        }
      }
    },
    [projectSessionRef, pushToast, setLibrary]
  );
  startFolderScanRef.current = startFolderScan;

  const updatePhotoItems = useCallback(
    (items: PhotoItem[]) => {
      if (items.length === 0) return;
      const byId = new Map(items.map((it) => [it.id, it]));
      applyProjectTx(items.length === 1 ? 'Relink photo' : `Relink ${items.length} photos`, {
        photos: photos.map((p) => byId.get(p.id) ?? p),
      });
    },
    [applyProjectTx, photos]
  );

  const updatePhotoItem = useCallback(
    (updated: PhotoItem) => {
      updatePhotoItems([updated]);
    },
    [updatePhotoItems]
  );

  const requestDeletePhotos = useCallback(
    (ids: string[]) => {
      const unique = Array.from(new Set(ids)).filter((id) => Boolean(photosById[id]));
      if (unique.length === 0) return;
      setPendingDeletePhotoIds(unique);
    },
    [photosById]
  );

  const cancelDeletePhotos = useCallback(() => {
    setPendingDeletePhotoIds(null);
  }, []);

  const removePhotosFromLibrary = useCallback(
    (photoIds: string[]) => {
      const targetSet = new Set(photoIds);
      if (targetSet.size === 0) return;
      const label =
        targetSet.size === 1 ? 'Remove photo from library' : `Remove ${targetSet.size} photos from library`;
      const nextHistories = new Map(pageHistories.current);
      let activeAffected = false;
      const nextPages = pagesWithActive.map((pg) => {
        let changed = false;
        const nextFrames = pg.document.frames.map((f) => {
          if (f.image?.photoId && targetSet.has(f.image.photoId)) {
            changed = true;
            return { ...f, image: null };
          }
          return f;
        });
        if (!changed) return pg;
        if (pg.id === activePageId) activeAffected = true;
        else nextHistories.delete(pg.id);
        return { ...pg, document: { ...pg.document, frames: nextFrames } };
      });
      const activeDoc = nextPages.find((pg) => pg.id === activePageId)?.document ?? doc;
      applyProjectTx(label, {
        pages: nextPages,
        photos: photos.filter((p) => !targetSet.has(p.id)),
        history: activeAffected ? pushHistory(history, activeDoc, label) : history,
        pageHistories: nextHistories,
      });
      if (editingFrameId) {
        const ef = doc.frames.find((f) => f.id === editingFrameId);
        if (ef?.image?.photoId && targetSet.has(ef.image.photoId)) {
          setEditingFrameId(null);
        }
      }
      setPhotoSelection((prev) => normalizePhotoSelection(prev.mode, prev.ids.filter((id) => !targetSet.has(id))));
      setFocusedPhotoId((prev) => (prev && targetSet.has(prev) ? null : prev));
      setPendingDeletePhotoIds(null);
      pushToast(`Removed ${targetSet.size} photo${targetSet.size === 1 ? '' : 's'} from library`, 'info');
    },
    [
      activePageId,
      applyProjectTx,
      doc,
      editingFrameId,
      history,
      pageHistories,
      pagesWithActive,
      photos,
      pushToast,
      setEditingFrameId,
      setFocusedPhotoId,
      setPhotoSelection,
    ]
  );

  return {
    loadingLibrary,
    setLoadingLibrary,
    scanProgress,
    scanErrors,
    clearScanErrors,
    reportImportErrors,
    abortActiveScan,
    cancelFolderScan,
    startFolderScan,
    reindexLibrary,
    pendingDeletePhotoIds,
    requestDeletePhotos,
    cancelDeletePhotos,
    removePhotosFromLibrary,
    updatePhotoItems,
    updatePhotoItem,
    loadInitialSampleLibrary,
    setLibrary,
    usageCounts,
    missingPhotos,
  };
}
