import { useCallback, useEffect, useRef, useState } from 'react';
import { clampFrameImage } from '@shared/geometry';
import type { CollageDocument, CollagePage, Frame, PhotoItem } from '@shared/types';
import { isTauri } from '../../api/client';
import {
  frameAspect as smartFrameAspect,
  smartIndex,
  smartSolve,
  windowToPanZoom,
  type SmartDetections,
} from '../smartCrop';
import { SMART_PINS_KEY } from './types';

interface UseSmartCropArgs {
  doc: CollageDocument;
  pagesWithActive: CollagePage[];
  photos: PhotoItem[];
  photosById: Record<string, PhotoItem>;
  smartCropEnabled: boolean;
  smartDetections: Record<string, SmartDetections>;
  setSmartDetections: React.Dispatch<React.SetStateAction<Record<string, SmartDetections>>>;
  smartDetectionsRef: React.MutableRefObject<Record<string, SmartDetections>>;
  smartIndexedRef: React.MutableRefObject<Set<string>>;
  viewportTrayPhotoIdsRef: React.MutableRefObject<string[]>;
  scheduleSmartScopeRef: React.MutableRefObject<(() => void) | null>;
  seedSmartAppliedRef: React.MutableRefObject<(restored: CollageDocument) => void>;
  editSeqRef: React.MutableRefObject<number>;
  draftDoc: (updater: (prev: CollageDocument) => CollageDocument) => void;
}

export function useSmartCrop({
  doc,
  pagesWithActive,
  photos,
  photosById,
  smartCropEnabled,
  smartDetections,
  setSmartDetections,
  smartDetectionsRef,
  smartIndexedRef,
  viewportTrayPhotoIdsRef,
  scheduleSmartScopeRef,
  seedSmartAppliedRef,
  editSeqRef,
  draftDoc,
}: UseSmartCropArgs) {
  useEffect(() => {
    smartDetectionsRef.current = smartDetections;
  }, [smartDetections, smartDetectionsRef]);

  const [smartPins, setSmartPins] = useState<Record<string, boolean[]>>(() => {
    try {
      return JSON.parse(localStorage.getItem(SMART_PINS_KEY) || '{}');
    } catch {
      return {};
    }
  });
  const smartPinsRef = useRef(smartPins);
  useEffect(() => {
    smartPinsRef.current = smartPins;
    try {
      localStorage.setItem(SMART_PINS_KEY, JSON.stringify(smartPins));
    } catch {
      // ignore
    }
  }, [smartPins]);

  // Background indexing: never blocks open/switch/placement.
  // Inputs read via ref so tray scrolling can schedule scope checks without app re-renders.
  const smartScopeInputsRef = useRef({ photos, pagesWithActive, enabled: smartCropEnabled });
  smartScopeInputsRef.current = { photos, pagesWithActive, enabled: smartCropEnabled };
  const smartScopeTimerRef = useRef<number | null>(null);
  const scheduleSmartScope = useCallback(() => {
    if (!isTauri) return;
    if (smartScopeTimerRef.current !== null) window.clearTimeout(smartScopeTimerRef.current);
    smartScopeTimerRef.current = window.setTimeout(() => {
      smartScopeTimerRef.current = null;
      const { photos: phs, pagesWithActive: pgs, enabled } = smartScopeInputsRef.current;
      if (!enabled) return;
      const placedIds = new Set<string>();
      for (const pg of pgs) {
        for (const f of pg.document.frames) if (f.image) placedIds.add(f.image.photoId);
      }
      const wanted = new Set([...placedIds, ...viewportTrayPhotoIdsRef.current]);
      const todo = phs.filter(
        (ph) =>
          !ph.missing &&
          wanted.has(ph.id) &&
          !smartIndexedRef.current.has(ph.id) &&
          !smartDetectionsRef.current[ph.id]
      );
      if (todo.length === 0) return;
      todo.forEach((ph) => smartIndexedRef.current.add(ph.id));
      void (async () => {
        try {
          const results = await smartIndex(todo);
          for (const ph of todo) {
            if (!results[ph.id]) smartIndexedRef.current.delete(ph.id);
          }
          for (const ph of todo) {
            const det = results[ph.id];
            if (!det) continue;
            const solved = await smartSolve(det, 1, null);
            if (solved) det.classes = solved.classes;
          }
          if (Object.keys(results).length > 0) {
            setSmartDetections((prev) => ({ ...prev, ...results }));
          }
        } catch {
          todo.forEach((ph) => smartIndexedRef.current.delete(ph.id));
        }
      })();
    }, 350);
  }, [setSmartDetections, smartDetectionsRef, smartIndexedRef, viewportTrayPhotoIdsRef]);

  scheduleSmartScopeRef.current = scheduleSmartScope;
  useEffect(() => {
    scheduleSmartScope();
  }, [photos, smartCropEnabled, pagesWithActive, scheduleSmartScope]);

  const smartAppliedRef = useRef<Map<string, string>>(new Map());
  const applySmartCrop = useCallback(
    (frameId: string) => {
      if (!smartCropEnabled || !isTauri) return;
      const seqAtStart = editSeqRef.current;
      const frame = doc.frames.find((f) => f.id === frameId);
      if (!frame?.image || frame.image.manualOverride) return;
      const photo = photosById[frame.image.photoId];
      if (!photo) return;
      const photoId = photo.id;
      void (async () => {
        let det = smartDetectionsRef.current[photoId];
        if (!det) {
          const results = await smartIndex([photo]).catch((): Record<string, SmartDetections> => ({}));
          det = results[photoId];
          if (det) setSmartDetections((prev) => ({ ...prev, [photoId]: det }));
        }
        if (!det) return;
        const aspect = smartFrameAspect(frame, doc.canvas);
        const pins = smartPinsRef.current[photoId] ?? null;
        const solved = await smartSolve(det, aspect / (photo.width / Math.max(1, photo.height)), pins);
        if (!solved) return;
        const pz = windowToPanZoom(solved.window, photo.width / Math.max(1, photo.height), aspect);
        if (editSeqRef.current !== seqAtStart) {
          if (smartAppliedRef.current.get(frameId) === `${photoId}@${aspect.toFixed(3)}`) {
            smartAppliedRef.current.delete(frameId);
          }
          return;
        }
        draftDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || !f.image || f.image.photoId !== photoId) return f;
            if (f.image.manualOverride) return f;
            const next: Frame = {
              ...f,
              image: { ...f.image, panX: pz.panX, panY: pz.panY, zoom: pz.zoom, smartReason: solved.reason },
            };
            return clampFrameImage(next, prev.canvas, photo.width, photo.height);
          }),
        }));
      })();
    },
    [doc, draftDoc, editSeqRef, photosById, setSmartDetections, smartCropEnabled, smartDetectionsRef]
  );

  // Apply smart crop whenever a frame gains a photo or its aspect changes.
  useEffect(() => {
    if (!smartCropEnabled) return;
    for (const f of doc.frames) {
      if (!f.image || f.image.manualOverride) continue;
      const aspect = smartFrameAspect(f, doc.canvas);
      const sig = `${f.image.photoId}@${aspect.toFixed(3)}`;
      if (smartAppliedRef.current.get(f.id) === sig) continue;
      if (!smartDetections[f.image.photoId]) continue;
      smartAppliedRef.current.set(f.id, sig);
      applySmartCrop(f.id);
    }
  }, [doc.frames, doc.canvas, smartCropEnabled, smartDetections, applySmartCrop]);

  const toggleSmartPin = useCallback(
    (photoId: string, faceIndex: number) => {
      const det = smartDetectionsRef.current[photoId];
      if (!det) return;
      setSmartPins((prev) => {
        const cur = prev[photoId] ?? det.faces.map((_, i) => det.classes?.[i] === 'Subject');
        const next = [...cur];
        next[faceIndex] = !next[faceIndex];
        return { ...prev, [photoId]: next };
      });
      window.setTimeout(() => {
        doc.frames
          .filter((f) => f.image?.photoId === photoId && !f.image.manualOverride)
          .forEach((f) => applySmartCrop(f.id));
      }, 30);
    },
    [applySmartCrop, doc.frames, smartDetectionsRef]
  );

  const seedSmartApplied = useCallback((restored: CollageDocument) => {
    for (const f of restored.frames) {
      if (!f.image) continue;
      const aspect = smartFrameAspect(f, restored.canvas);
      smartAppliedRef.current.set(f.id, `${f.image.photoId}@${aspect.toFixed(3)}`);
    }
  }, []);
  seedSmartAppliedRef.current = seedSmartApplied;

  return {
    smartPins,
    applySmartCrop,
    toggleSmartPin,
    seedSmartApplied,
    scheduleSmartScope,
  };
}
