import { useCallback, useRef } from 'react';
import {
  clamp,
  clampFrameImage,
  createDefaultFrameImage,
  flipFrameOrientation,
  resizeFrameToAspect,
  stepRotation90,
} from '@shared/geometry';
import {
  generateBspLayout,
  generateHarmoniousRatioLayout,
  generateSmartPhotoLayout,
  photosToSmartSpecs,
  resolveShuffleCount,
} from '@shared/layouts';
import { RATIO_COMBO_PRESETS, flipAspectPreset, getAspectRatioValue } from '@shared/presets';
import {
  LAYOUT_TEMPLATES,
  applyLayoutPreservingPhotos,
  buildTemplateSlots,
  createFrameId,
} from '@shared/templates';
import type { AspectPresetId, CollageDocument, Frame, PhotoItem } from '@shared/types';
import { NO_PHOTO_SELECTION, type PhotoSelectionState } from '../photoSelection';
import { frameHintKey, getOrderedFrames, type ToastItem, type WorkspaceZone } from './types';

interface UseFrameActionsArgs {
  doc: CollageDocument;
  photos: PhotoItem[];
  photosById: Record<string, PhotoItem>;
  commitDoc: (updater: (prev: CollageDocument) => CollageDocument, label: string, coalesceKey?: string) => void;
  guardPageLocked: () => boolean;
  selectedFrameId: string | null;
  selectedFrameIds: string[];
  setSelectedFrameId: (id: string | null) => void;
  setSelectedFrameIds: (ids: string[]) => void;
  setSelectedFrameIdsRaw: React.Dispatch<React.SetStateAction<string[]>>;
  editingFrameId: string | null;
  setEditingFrameId: React.Dispatch<React.SetStateAction<string | null>>;
  setSwapSourceFrameId: React.Dispatch<React.SetStateAction<string | null>>;
  setInspectorTab: (tab: 'canvas' | 'frame' | 'project') => void;
  placementPhotoIds: string[] | null;
  setPlacementPhotoIds: React.Dispatch<React.SetStateAction<string[] | null>>;
  visibleTrayPhotoIds: string[];
  setActiveZoneRaw: React.Dispatch<React.SetStateAction<WorkspaceZone>>;
  setFocusedPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  setPhotoSelection: React.Dispatch<React.SetStateAction<PhotoSelectionState>>;
  trayAnchorPhotoIdRef: React.MutableRefObject<string | null>;
  autoAdaptTemplates: boolean;
  autoMatchOrientation: boolean;
  defaultCoverLock: boolean;
  smartComposeUseStars: boolean;
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
}

export function useFrameActions({
  doc,
  photos,
  photosById,
  commitDoc,
  guardPageLocked,
  selectedFrameId,
  selectedFrameIds,
  setSelectedFrameId,
  setSelectedFrameIds,
  setSelectedFrameIdsRaw,
  editingFrameId,
  setEditingFrameId,
  setSwapSourceFrameId,
  setInspectorTab,
  placementPhotoIds,
  setPlacementPhotoIds,
  visibleTrayPhotoIds,
  setActiveZoneRaw,
  setFocusedPhotoId,
  setPhotoSelection,
  trayAnchorPhotoIdRef,
  autoAdaptTemplates,
  autoMatchOrientation,
  defaultCoverLock,
  smartComposeUseStars,
  pushToast,
}: UseFrameActionsArgs) {
  const frameClipboard = useRef<Frame[]>([]);

  const enterImageEdit = useCallback(
    (frameId: string) => {
      const f = doc.frames.find((x) => x.id === frameId);
      if (!f || !f.image) return;
      setSelectedFrameIdsRaw([frameId]);
      setEditingFrameId(frameId);
      setInspectorTab('frame');
      setSwapSourceFrameId(null);
    },
    [doc.frames, setEditingFrameId, setInspectorTab, setSelectedFrameIdsRaw, setSwapSourceFrameId]
  );

  const exitImageEdit = useCallback(() => {
    setEditingFrameId(null);
  }, [setEditingFrameId]);

  const startSwapMode = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      setEditingFrameId(null);
      setSelectedFrameIdsRaw([frameId]);
      setSwapSourceFrameId(frameId);
      pushToast('Click another frame or press 1–9 to swap photos (Esc to cancel)');
    },
    [doc.frames, pushToast, setEditingFrameId, setSelectedFrameIdsRaw, setSwapSourceFrameId]
  );

  const cancelSwapMode = useCallback(() => {
    setSwapSourceFrameId(null);
  }, [setSwapSourceFrameId]);

  const swapFrames = useCallback(
    (idA: string, idB: string) => {
      if (idA === idB) {
        setSwapSourceFrameId(null);
        return;
      }
      const faCheck = doc.frames.find((f) => f.id === idA);
      const fbCheck = doc.frames.find((f) => f.id === idB);
      if (faCheck?.locked || fbCheck?.locked) {
        setSwapSourceFrameId(null);
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => {
        const fa = prev.frames.find((f) => f.id === idA);
        const fb = prev.frames.find((f) => f.id === idB);
        if (!fa || !fb) return prev;
        return {
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id === idA) {
              const p = fb.image ? photosById[fb.image.photoId] : undefined;
              const next: Frame = { ...f, image: fb.image ? { ...fb.image, panX: 0, panY: 0, zoom: 1 } : null };
              return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
            }
            if (f.id === idB) {
              const p = fa.image ? photosById[fa.image.photoId] : undefined;
              const next: Frame = { ...f, image: fa.image ? { ...fa.image, panX: 0, panY: 0, zoom: 1 } : null };
              return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
            }
            return f;
          }),
        };
      }, 'Swap photos');
      setSwapSourceFrameId(null);
      pushToast('Photos swapped', 'success');
    },
    [commitDoc, doc.frames, photosById, pushToast, setSwapSourceFrameId]
  );

  const applyTemplate = useCallback(
    (templateId: string) => {
      const tpl = LAYOUT_TEMPLATES.find((t) => t.id === templateId);
      if (!tpl) return;
      commitDoc((prev) => {
        const slots = buildTemplateSlots(tpl, prev.canvas, autoAdaptTemplates);
        const frames = applyLayoutPreservingPhotos(
          slots,
          prev.frames,
          prev.canvas,
          photosById,
          autoMatchOrientation
        ).map((f) => {
          const p = f.image ? photosById[f.image.photoId] : undefined;
          return p ? clampFrameImage(f, prev.canvas, p.width, p.height) : f;
        });
        return { ...prev, frames, activeTemplateId: templateId };
      }, `Apply ${tpl.name}`);
      setEditingFrameId(null);
      const placedCount = doc.frames.filter((f) => f.image).length;
      const dropped = Math.max(0, placedCount - tpl.frameCount);
      if (dropped > 0) {
        pushToast(
          `Applied "${tpl.name}", ${dropped} photo${dropped === 1 ? '' : 's'} removed (fewer slots, undo available)`,
          'warn'
        );
      } else {
        pushToast(`Applied "${tpl.name}" (photos preserved)`, 'success');
      }
    },
    [autoAdaptTemplates, autoMatchOrientation, commitDoc, doc.frames, photosById, pushToast, setEditingFrameId]
  );

  const generateBsp = useCallback(
    (count?: number) => {
      if (count !== undefined && count < doc.frames.length) {
        pushToast(`Kept all ${doc.frames.length} frames, shuffle never drops placed photos`, 'warn');
      }
      commitDoc((prev) => {
        const n = resolveShuffleCount(count, prev.frames.length);
        const nextSeed = prev.layoutSeed + 17;
        const slots = generateBspLayout(n, prev.canvas, nextSeed);
        const frames = applyLayoutPreservingPhotos(
          slots,
          prev.frames,
          prev.canvas,
          photosById,
          autoMatchOrientation
        ).map((f) => {
          const p = f.image ? photosById[f.image.photoId] : undefined;
          return p && f.image ? clampFrameImage(f, prev.canvas, p.width, p.height) : f;
        });
        return { ...prev, frames, layoutSeed: nextSeed, activeTemplateId: null };
      }, 'Shuffle BSP layout');
      setEditingFrameId(null);
      pushToast('Generated BSP layout');
    },
    [autoMatchOrientation, commitDoc, doc.frames.length, photosById, pushToast, setEditingFrameId]
  );

  const shuffleHarmonious = useCallback(
    (count?: number, allowedRatios?: number[], comboId?: string) => {
      if (count !== undefined && count < doc.frames.length) {
        pushToast(`Kept all ${doc.frames.length} frames, shuffle never drops placed photos`, 'warn');
      }
      commitDoc((prev) => {
        const n = resolveShuffleCount(count, prev.frames.length);
        const cid = comboId ?? prev.ratioComboId ?? RATIO_COMBO_PRESETS[0].id;
        const preset = RATIO_COMBO_PRESETS.find((c) => c.id === cid) ?? RATIO_COMBO_PRESETS[0];
        const ratios = allowedRatios ?? preset.ratios;
        const nextSeed = prev.layoutSeed + 31;
        const slots = generateHarmoniousRatioLayout(n, ratios, prev.canvas, nextSeed);
        const frames = applyLayoutPreservingPhotos(
          slots,
          prev.frames,
          prev.canvas,
          photosById,
          autoMatchOrientation
        ).map((f) => {
          const p = f.image ? photosById[f.image.photoId] : undefined;
          return p ? clampFrameImage(f, prev.canvas, p.width, p.height) : f;
        });
        return { ...prev, frames, layoutSeed: nextSeed, ratioComboId: cid, activeTemplateId: null };
      }, 'Shuffle harmonious layout');
      setEditingFrameId(null);
      pushToast('Shuffled harmonious ratios');
    },
    [autoMatchOrientation, commitDoc, doc.frames.length, photosById, pushToast, setEditingFrameId]
  );

  const smartCompose = useCallback(() => {
    commitDoc((prev) => {
      const placedPhotos = prev.frames
        .filter((f) => f.image && photosById[f.image.photoId])
        .map((f) => photosById[f.image!.photoId]);

      const sourcePhotos =
        placedPhotos.length >= 2
          ? placedPhotos
          : photos.filter((p) => !p.missing).slice(0, Math.max(4, Math.min(8, photos.length)));

      if (sourcePhotos.length === 0) return prev;
      const nextSeed = prev.layoutSeed + 53;
      const res = generateSmartPhotoLayout(
        photosToSmartSpecs(sourcePhotos, smartComposeUseStars),
        prev.canvas,
        nextSeed
      );

      const existingByPhoto = new Map<string, Frame['image']>();
      for (const f of prev.frames) {
        if (f.image) existingByPhoto.set(f.image.photoId, f.image);
      }

      const frames: Frame[] = res.slots.map((s, idx) => {
        const pid = s.assignedPhotoId;
        const existingImg = pid ? existingByPhoto.get(pid) : null;
        const p = pid ? photosById[pid] : undefined;
        const raw: Frame = {
          id: createFrameId(),
          x: s.x,
          y: s.y,
          w: s.w,
          h: s.h,
          zIndex: idx + 1,
          cornerRadiusMm: 0,
          aspectLock: 'free',
          image: pid
            ? existingImg
              ? { ...existingImg, panX: 0, panY: 0, zoom: 1 }
              : createDefaultFrameImage(pid, defaultCoverLock)
            : null,
        };
        return p && raw.image ? clampFrameImage(raw, prev.canvas, p.width, p.height) : raw;
      });
      return { ...prev, frames, layoutSeed: nextSeed, activeTemplateId: null };
    }, 'Smart compose layout');
    setEditingFrameId(null);
    pushToast(
      smartComposeUseStars
        ? 'Smart-composed layout matching photo ratios & ratings'
        : 'Smart-composed layout matching photo ratios (stars ignored)',
      'success'
    );
  }, [commitDoc, defaultCoverLock, photos, photosById, pushToast, setEditingFrameId, smartComposeUseStars]);

  const addEmptyFrame = useCallback(
    (normX = 0.3, normY = 0.25) => {
      const id = createFrameId();
      commitDoc((prev) => {
        const maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const w = 0.32;
        const h = 0.36;
        const x = Math.max(0, Math.min(1 - w, normX - w / 2));
        const y = Math.max(0, Math.min(1 - h, normY - h / 2));
        return {
          ...prev,
          frames: [
            ...prev.frames,
            {
              id,
              x,
              y,
              w,
              h,
              zIndex: maxZ + 1,
              cornerRadiusMm: 0,
              aspectLock: 'free',
              image: null,
            },
          ],
        };
      }, 'Add frame');
      setSelectedFrameId(id);
    },
    [commitDoc, setSelectedFrameId]
  );

  const addFrameWithPhoto = useCallback(
    (photoId: string, normX = 0.5, normY = 0.5) => {
      const photo = photosById[photoId];
      if (!photo) return;
      const id = createFrameId();
      commitDoc((prev) => {
        const maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const photoRatio = photo.width / Math.max(1, photo.height);
        const canvasRatio = prev.canvas.widthMm / Math.max(1, prev.canvas.heightMm);
        let w = 0.34;
        let h = (w * canvasRatio) / photoRatio;
        if (h > 0.55) {
          h = 0.55;
          w = (h * photoRatio) / canvasRatio;
        }
        const x = Math.max(0, Math.min(1 - w, normX - w / 2));
        const y = Math.max(0, Math.min(1 - h, normY - h / 2));
        const f: Frame = {
          id,
          x,
          y,
          w,
          h,
          zIndex: maxZ + 1,
          cornerRadiusMm: 0,
          aspectLock: 'free',
          image: createDefaultFrameImage(photoId, defaultCoverLock),
        };
        return {
          ...prev,
          frames: [...prev.frames, clampFrameImage(f, prev.canvas, photo.width, photo.height)],
        };
      }, 'Place photo');
      setSelectedFrameId(id);
    },
    [commitDoc, defaultCoverLock, photosById, setSelectedFrameId]
  );

  const composeFromPhotos = useCallback(
    (photoIds: string[], normX = 0.5, normY = 0.5) => {
      if (guardPageLocked()) return;
      const validPhotos = photoIds
        .map((id) => photosById[id])
        .filter((p): p is PhotoItem => Boolean(p && !p.missing));
      if (validPhotos.length === 0) return;
      if (validPhotos.length === 1) {
        addFrameWithPhoto(validPhotos[0].id, normX, normY);
        return;
      }
      commitDoc((prev) => {
        const nextSeed = prev.layoutSeed + 37;
        const firstRadius = prev.frames[0]?.cornerRadiusMm ?? 0;
        const sharedRadius =
          prev.frames.length > 0 && prev.frames.every((f) => f.cornerRadiusMm === firstRadius)
            ? firstRadius
            : 0;
        const res = generateSmartPhotoLayout(
          photosToSmartSpecs(validPhotos, smartComposeUseStars),
          prev.canvas,
          nextSeed
        );
        const frames: Frame[] = res.slots.map((s, idx) => {
          const pid = s.assignedPhotoId;
          const p = pid ? photosById[pid] : undefined;
          const raw: Frame = {
            id: createFrameId(),
            x: s.x,
            y: s.y,
            w: s.w,
            h: s.h,
            zIndex: idx + 1,
            cornerRadiusMm: sharedRadius,
            aspectLock: 'free',
            image: pid ? createDefaultFrameImage(pid, defaultCoverLock) : null,
          };
          return p && raw.image ? clampFrameImage(raw, prev.canvas, p.width, p.height) : raw;
        });
        return { ...prev, frames, layoutSeed: nextSeed, activeTemplateId: null };
      }, `Auto-arrange ${validPhotos.length} photos`);
      setEditingFrameId(null);
      setSelectedFrameIdsRaw([]);
      pushToast(`Auto-arranged ${validPhotos.length} photos into draft layout`, 'success');
    },
    [
      addFrameWithPhoto,
      commitDoc,
      defaultCoverLock,
      guardPageLocked,
      photosById,
      pushToast,
      setEditingFrameId,
      setSelectedFrameIdsRaw,
      smartComposeUseStars,
    ]
  );

  const placePhotoInFrame = useCallback(
    (frameId: string, photoId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      const photo = photosById[photoId];
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || f.locked) return f;
            const next: Frame = {
              ...f,
              image: createDefaultFrameImage(photoId, defaultCoverLock),
            };
            return photo ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
          }),
        }),
        'Replace photo'
      );
      setSelectedFrameId(frameId);
    },
    [commitDoc, defaultCoverLock, doc.frames, photosById, pushToast, setSelectedFrameId]
  );

  const startPlacementMode = useCallback(
    (photoIds: string[]) => {
      const valid = photoIds.filter((id) => {
        const p = photosById[id];
        return Boolean(p && !p.missing);
      });
      if (valid.length === 0) {
        pushToast('Selected photo is missing on disk', 'warn');
        return;
      }
      if (doc.frames.length === 0) {
        if (valid.length === 1) addFrameWithPhoto(valid[0]);
        else composeFromPhotos(valid);
        return;
      }
      setEditingFrameId(null);
      setSwapSourceFrameId(null);
      setPlacementPhotoIds(valid);
    },
    [addFrameWithPhoto, composeFromPhotos, doc.frames.length, photosById, pushToast, setEditingFrameId, setPlacementPhotoIds, setSwapSourceFrameId]
  );

  const cancelPlacementMode = useCallback(() => {
    setPlacementPhotoIds(null);
  }, [setPlacementPhotoIds]);

  const placeIntoFrameIndex = useCallback(
    (index: number) => {
      if (!placementPhotoIds || placementPhotoIds.length === 0) return;
      if (guardPageLocked()) return;
      const ordered = getOrderedFrames(doc.frames);
      const target = ordered[index];
      if (!target) return;
      if (target.locked) {
        pushToast(`Frame ${frameHintKey(index) ?? index + 1} locked. Press P to unlock`, 'warn');
        return;
      }
      if (placementPhotoIds.length === 1) {
        const photoId = placementPhotoIds[0];
        placePhotoInFrame(target.id, photoId);
        setPlacementPhotoIds(null);
        setActiveZoneRaw('tray');
        const curIdx = visibleTrayPhotoIds.indexOf(photoId);
        if (curIdx !== -1 && curIdx + 1 < visibleTrayPhotoIds.length) {
          const nextId = visibleTrayPhotoIds[curIdx + 1];
          setFocusedPhotoId(nextId);
          trayAnchorPhotoIdRef.current = nextId;
        }
        return;
      }

      const toPlace = placementPhotoIds.filter((id) => photosById[id] && !photosById[id].missing);
      if (toPlace.length === 0) {
        setPlacementPhotoIds(null);
        return;
      }
      commitDoc((prev) => {
        const ord = getOrderedFrames(prev.frames);
        const slotOrder: Frame[] = [];
        for (let i = index; i < ord.length; i++) {
          if (!ord[i].locked) slotOrder.push(ord[i]);
        }
        for (let i = 0; i < index; i++) {
          if (!ord[i].locked) slotOrder.push(ord[i]);
        }
        const assignMap = new Map<string, string>();
        const overflow: string[] = [];
        toPlace.forEach((pid, i) => {
          if (i < slotOrder.length) assignMap.set(slotOrder[i].id, pid);
          else overflow.push(pid);
        });
        const nextFrames = prev.frames.map((f) => {
          const pid = assignMap.get(f.id);
          if (!pid) return f;
          const p = photosById[pid];
          const next: Frame = {
            ...f,
            image: createDefaultFrameImage(pid, defaultCoverLock),
          };
          return p ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
        });
        let maxZ = nextFrames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const canvasRatio = prev.canvas.widthMm / Math.max(1, prev.canvas.heightMm);
        overflow.forEach((pid, k) => {
          const p = photosById[pid];
          if (!p) return;
          const photoRatio = p.width / Math.max(1, p.height);
          let w = 0.28;
          let h = (w * canvasRatio) / photoRatio;
          if (h > 0.45) {
            h = 0.45;
            w = (h * photoRatio) / canvasRatio;
          }
          const offset = (k % 5) * 0.04;
          const x = clamp(0.1 + offset, 0, Math.max(0, 1 - w));
          const y = clamp(0.1 + offset, 0, Math.max(0, 1 - h));
          const raw: Frame = {
            id: createFrameId(),
            x,
            y,
            w,
            h,
            zIndex: ++maxZ,
            cornerRadiusMm: 0,
            aspectLock: 'free',
            image: createDefaultFrameImage(pid, defaultCoverLock),
          };
          nextFrames.push(clampFrameImage(raw, prev.canvas, p.width, p.height));
        });
        return { ...prev, frames: nextFrames };
      }, `Place ${toPlace.length} photos`);
      setPlacementPhotoIds(null);
      setPhotoSelection(NO_PHOTO_SELECTION);
      setActiveZoneRaw('canvas');
      pushToast(`Placed ${toPlace.length} photos`, 'success');
    },
    [
      commitDoc,
      defaultCoverLock,
      doc.frames,
      guardPageLocked,
      photosById,
      placePhotoInFrame,
      placementPhotoIds,
      pushToast,
      setActiveZoneRaw,
      setFocusedPhotoId,
      setPhotoSelection,
      setPlacementPhotoIds,
      trayAnchorPhotoIdRef,
      visibleTrayPhotoIds,
    ]
  );

  const placeAsNewFrame = useCallback(() => {
    if (!placementPhotoIds || placementPhotoIds.length === 0) return;
    if (placementPhotoIds.length === 1) {
      addFrameWithPhoto(placementPhotoIds[0]);
    } else {
      composeFromPhotos(placementPhotoIds);
    }
    setPlacementPhotoIds(null);
  }, [addFrameWithPhoto, composeFromPhotos, placementPhotoIds, setPlacementPhotoIds]);

  const clearFrameImage = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => (f.id === frameId && !f.locked ? { ...f, image: null } : f)),
        }),
        'Clear frame photo'
      );
      setEditingFrameId((prev) => (prev === frameId ? null : prev));
    },
    [commitDoc, doc.frames, pushToast, setEditingFrameId]
  );

  const deleteFrame = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (!target) return;
      if (target.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.filter((f) => f.id !== frameId),
        }),
        'Delete frame'
      );
      setSelectedFrameIdsRaw((prev) => prev.filter((id) => id !== frameId));
      setEditingFrameId((prev) => (prev === frameId ? null : prev));
    },
    [commitDoc, doc.frames, pushToast, setEditingFrameId, setSelectedFrameIdsRaw]
  );

  const toggleFrameLock = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (!target) return;
      const nextLocked = !target.locked;
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => (f.id === frameId ? { ...f, locked: nextLocked } : f)),
        }),
        nextLocked ? 'Lock frame' : 'Unlock frame'
      );
      pushToast(nextLocked ? 'Frame locked (P to unlock)' : 'Frame unlocked');
    },
    [commitDoc, doc.frames, pushToast]
  );

  const duplicateFrame = useCallback(
    (frameId: string) => {
      const newId = createFrameId();
      commitDoc((prev) => {
        const src = prev.frames.find((f) => f.id === frameId);
        if (!src) return prev;
        const maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const dup: Frame = {
          ...src,
          id: newId,
          locked: false,
          x: Math.min(1 - src.w, src.x + 0.03),
          y: Math.min(1 - src.h, src.y + 0.03),
          zIndex: maxZ + 1,
          image: src.image ? { ...src.image } : null,
        };
        return { ...prev, frames: [...prev.frames, dup] };
      }, 'Duplicate frame');
      setSelectedFrameId(newId);
    },
    [commitDoc, setSelectedFrameId]
  );

  const copySelectedFrames = useCallback(() => {
    const targets = doc.frames.filter((f) => selectedFrameIds.includes(f.id));
    if (targets.length === 0) return;
    frameClipboard.current = JSON.parse(JSON.stringify(targets)) as Frame[];
    pushToast(
      targets.length === 1
        ? 'Frame copied (Ctrl+V to paste)'
        : `${targets.length} frames copied (Ctrl+V to paste)`
    );
  }, [doc.frames, selectedFrameIds, pushToast]);

  const copyFrame = useCallback(
    (frameId: string) => {
      const src = doc.frames.find((f) => f.id === frameId);
      if (!src) return;
      frameClipboard.current = [JSON.parse(JSON.stringify(src)) as Frame];
      pushToast('Frame copied (Ctrl+V to paste)');
    },
    [doc.frames, pushToast]
  );

  const pasteFrames = useCallback(() => {
    const items = frameClipboard.current;
    if (items.length === 0) return;
    const newIds: string[] = [];
    commitDoc(
      (prev) => {
        let maxZ = prev.frames.reduce((mx, f) => Math.max(mx, f.zIndex), 0);
        const dups: Frame[] = items.map((src) => {
          const id = createFrameId();
          newIds.push(id);
          maxZ += 1;
          return {
            ...(JSON.parse(JSON.stringify(src)) as Frame),
            id,
            locked: false,
            x: src.x + 0.03,
            y: src.y + 0.03,
            zIndex: maxZ,
          };
        });
        return { ...prev, frames: [...prev.frames, ...dups] };
      },
      items.length === 1 ? 'Paste frame' : `Paste ${items.length} frames`
    );
    setSelectedFrameIds(newIds);
  }, [commitDoc, setSelectedFrameIds]);

  const pasteFrame = pasteFrames;

  const cutFrame = useCallback(
    (frameId: string) => {
      if (selectedFrameIds.length > 1 && selectedFrameIds.includes(frameId)) {
        copySelectedFrames();
        const ids = new Set(selectedFrameIds);
        commitDoc(
          (prev) => ({
            ...prev,
            frames: prev.frames.filter((f) => !ids.has(f.id) || f.locked),
          }),
          `Cut ${selectedFrameIds.length} frames`
        );
        return;
      }
      copyFrame(frameId);
      commitDoc(
        (prev) => ({ ...prev, frames: prev.frames.filter((f) => f.id !== frameId || f.locked) }),
        'Cut frame'
      );
    },
    [copyFrame, copySelectedFrames, commitDoc, selectedFrameIds]
  );

  const updateSelectedFrames = useCallback(
    (updater: (f: Frame) => Frame, label: string, coalesceKey?: string) => {
      if (selectedFrameIds.length === 0) return;
      const ids = new Set(selectedFrameIds);
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (!ids.has(f.id) || f.locked) return f;
            const next = updater(f);
            const p = next.image ? photosById[next.image.photoId] : undefined;
            return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
          }),
        }),
        label,
        coalesceKey
      );
    },
    [commitDoc, photosById, selectedFrameIds]
  );

  const deleteSelectedFrames = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const unlockedCount = doc.frames.filter((f) => ids.has(f.id) && !f.locked).length;
    if (unlockedCount === 0) {
      pushToast('Selected frame(s) locked. Press P to unlock', 'warn');
        return;
    }
    commitDoc(
      (prev) => ({
        ...prev,
        frames: prev.frames.filter((f) => !ids.has(f.id) || f.locked),
      }),
      unlockedCount === 1 ? 'Delete frame' : `Delete ${unlockedCount} frames`
    );
    setEditingFrameId((prev) => (prev && ids.has(prev) ? null : prev));
    const remainingLocked = doc.frames.filter((f) => ids.has(f.id) && f.locked).map((f) => f.id);
    setSelectedFrameIdsRaw(remainingLocked);
  }, [commitDoc, doc.frames, pushToast, selectedFrameIds, setEditingFrameId, setSelectedFrameIdsRaw]);

  const clearSelectedFramesImages = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const affected = doc.frames.filter((f) => ids.has(f.id) && !f.locked && f.image).length;
    if (affected === 0) return;
    commitDoc(
      (prev) => ({
        ...prev,
        frames: prev.frames.map((f) => (ids.has(f.id) && !f.locked ? { ...f, image: null } : f)),
      }),
      affected === 1 ? 'Clear frame photo' : `Clear ${affected} frame photos`
    );
    setEditingFrameId((prev) => (prev && ids.has(prev) ? null : prev));
  }, [commitDoc, doc.frames, selectedFrameIds, setEditingFrameId]);

  const toggleSelectedFramesLock = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const targets = doc.frames.filter((f) => ids.has(f.id));
    if (targets.length === 0) return;
    const nextLocked = targets.some((f) => !f.locked);
    commitDoc(
      (prev) => ({
        ...prev,
        frames: prev.frames.map((f) => (ids.has(f.id) ? { ...f, locked: nextLocked } : f)),
      }),
      nextLocked
        ? targets.length === 1
          ? 'Lock frame'
          : `Lock ${targets.length} frames`
        : targets.length === 1
          ? 'Unlock frame'
          : `Unlock ${targets.length} frames`
    );
    pushToast(
      nextLocked
        ? targets.length === 1
          ? 'Frame locked (P to unlock)'
          : `${targets.length} frames locked`
        : targets.length === 1
          ? 'Frame unlocked'
          : `${targets.length} frames unlocked`
    );
  }, [commitDoc, doc.frames, pushToast, selectedFrameIds]);

  const setSelectedFramesAspect = useCallback(
    (preset: AspectPresetId) => {
      if (selectedFrameIds.length === 0) return;
      const ids = new Set(selectedFrameIds);
      const unlocked = doc.frames.filter((f) => ids.has(f.id) && !f.locked);
      if (unlocked.length === 0) {
        pushToast('Selected frame(s) locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (!ids.has(f.id) || f.locked) return f;
            if (preset === 'free') return { ...f, aspectLock: 'free' };
            const photo = f.image ? photosById[f.image.photoId] : undefined;
            const pRatio = photo
              ? f.image?.rotation90 === 90 || f.image?.rotation90 === 270
                ? photo.height / Math.max(1, photo.width)
                : photo.width / Math.max(1, photo.height)
              : undefined;
            const ratio = getAspectRatioValue(preset, pRatio);
            if (!ratio) return { ...f, aspectLock: preset };
            const resized = resizeFrameToAspect(f, ratio, prev.canvas);
            const next = { ...resized, aspectLock: preset };
            return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
          }),
        }),
        `Frame ratio ${preset}`
      );
    },
    [commitDoc, doc.frames, photosById, pushToast, selectedFrameIds]
  );

  const duplicateSelectedFrames = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const newIds: string[] = [];
    commitDoc(
      (prev) => {
        const targets = prev.frames.filter((f) => ids.has(f.id));
        if (targets.length === 0) return prev;
        let maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const dups: Frame[] = targets.map((src) => {
          const id = createFrameId();
          newIds.push(id);
          maxZ += 1;
          return {
            ...src,
            id,
            locked: false,
            x: src.x + 0.03,
            y: src.y + 0.03,
            zIndex: maxZ,
            image: src.image ? { ...src.image } : null,
          };
        });
        return { ...prev, frames: [...prev.frames, ...dups] };
      },
      selectedFrameIds.length === 1 ? 'Duplicate frame' : `Duplicate ${selectedFrameIds.length} frames`
    );
    setSelectedFrameIds(newIds);
  }, [commitDoc, selectedFrameIds, setSelectedFrameIds]);

  const reorderFrame = useCallback(
    (frameId: string, op: 'front' | 'back' | 'forward' | 'backward') => {
      commitDoc((prev) => {
        const sorted = [...prev.frames].sort((a, b) => a.zIndex - b.zIndex);
        const idx = sorted.findIndex((f) => f.id === frameId);
        if (idx === -1) return prev;
        const [item] = sorted.splice(idx, 1);
        if (op === 'front') sorted.push(item);
        else if (op === 'back') sorted.unshift(item);
        else if (op === 'forward') sorted.splice(Math.min(sorted.length, idx + 1), 0, item);
        else if (op === 'backward') sorted.splice(Math.max(0, idx - 1), 0, item);

        const zMap = new Map(sorted.map((f, i) => [f.id, i + 1]));
        return {
          ...prev,
          frames: prev.frames.map((f) => ({ ...f, zIndex: zMap.get(f.id) ?? f.zIndex })),
        };
      }, `Layer: ${op}`);
    },
    [commitDoc]
  );

  const setFrameAspect = useCallback(
    (frameId: string, preset: AspectPresetId) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || f.locked) return f;
            if (preset === 'free') return { ...f, aspectLock: 'free' };
            const photo = f.image ? photosById[f.image.photoId] : undefined;
            const pRatio = photo
              ? f.image?.rotation90 === 90 || f.image?.rotation90 === 270
                ? photo.height / Math.max(1, photo.width)
                : photo.width / Math.max(1, photo.height)
              : undefined;
            const ratio = getAspectRatioValue(preset, pRatio);
            if (!ratio) return { ...f, aspectLock: preset };
            const resized = resizeFrameToAspect(f, ratio, prev.canvas);
            const next = { ...resized, aspectLock: preset };
            return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
          }),
        }),
        `Frame ratio ${preset}`
      );
    },
    [commitDoc, doc.frames, photosById, pushToast]
  );

  const flipFrame = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || f.locked) return f;
            const flipped = flipFrameOrientation(f, prev.canvas);
            const next = { ...flipped, aspectLock: flipAspectPreset(f.aspectLock) };
            const photo = next.image ? photosById[next.image.photoId] : undefined;
            return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
          }),
        }),
        'Flip frame orientation'
      );
    },
    [commitDoc, doc.frames, photosById, pushToast]
  );

  const toggleMirrorPhoto = useCallback(
    (frameId: string) => {
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) =>
            f.id === frameId && f.image ? { ...f, image: { ...f.image, mirror: !f.image.mirror } } : f
          ),
        }),
        'Mirror photo'
      );
    },
    [commitDoc]
  );

  const rotateFrameImage90 = useCallback(
    (frameId: string, delta: 90 | -90) => {
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || !f.image) return f;
            const next: Frame = {
              ...f,
              image: {
                ...f.image,
                rotation90: stepRotation90(f.image.rotation90, delta),
              },
            };
            const photo = photosById[next.image!.photoId];
            return photo ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
          }),
        }),
        `Rotate ${delta > 0 ? '+90°' : '-90°'}`
      );
    },
    [commitDoc, photosById]
  );

  const resetFrameImage = useCallback(
    (frameId: string) => {
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || !f.image) return f;
            return {
              ...f,
              image: {
                ...f.image,
                panX: 0,
                panY: 0,
                zoom: 1,
                fineRotationDeg: 0,
                coverLock: true,
                manualOverride: true,
                smartReason: 'Manual',
              },
            };
          }),
        }),
        'Reset / Auto-Fit image'
      );
    },
    [commitDoc]
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number, fine = false) => {
      if (editingFrameId) {
        const step = fine ? 0.005 : 0.025;
        commitDoc(
          (prev) => ({
            ...prev,
            frames: prev.frames.map((f) => {
              if (f.id !== editingFrameId || !f.image) return f;
              const next: Frame = {
                ...f,
                image: {
                  ...f.image,
                  panX: f.image.panX + dx * step,
                  panY: f.image.panY + dy * step,
                  manualOverride: true,
                  smartReason: 'Manual',
                },
              };
              const p = photosById[next.image!.photoId];
              return p ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
            }),
          }),
          'Nudge image',
          `pan:${editingFrameId}`
        );
      } else {
        if (selectedFrameIds.length === 0) return;
        const ids = new Set(selectedFrameIds);
        const stepMm = fine ? 0.5 : 2;
        commitDoc(
          (prev) => ({
            ...prev,
            frames: prev.frames.map((f) => {
              if (!ids.has(f.id) || f.locked) return f;
              const stepX = stepMm / Math.max(1, prev.canvas.widthMm);
              const stepY = stepMm / Math.max(1, prev.canvas.heightMm);
              const minVisX = Math.min(f.w, Math.max(0.05, 10 / Math.max(1, prev.canvas.widthMm)));
              const minVisY = Math.min(f.h, Math.max(0.05, 10 / Math.max(1, prev.canvas.heightMm)));
              return {
                ...f,
                x: clamp(f.x + dx * stepX, -f.w + minVisX, 1 - minVisX),
                y: clamp(f.y + dy * stepY, -f.h + minVisY, 1 - minVisY),
              };
            }),
          }),
          selectedFrameIds.length === 1 ? 'Nudge frame' : 'Nudge frames',
          `move:${selectedFrameIds.join(',')}`
        );
      }
    },
    [commitDoc, editingFrameId, photosById, selectedFrameIds]
  );

  const resizeSelectedBy = useCallback(
    (dwMm: number, dhMm: number) => {
      if (!selectedFrameId || selectedFrameIds.length !== 1) return;
      commitDoc(
        (prev) => {
          const canvasRatio = prev.canvas.widthMm / Math.max(0.001, prev.canvas.heightMm);
          return {
            ...prev,
            frames: prev.frames.map((f) => {
              if (f.id !== selectedFrameId || f.locked) return f;
              let nw = Math.max(0.04, f.w + dwMm / Math.max(1, prev.canvas.widthMm));
              let nh = Math.max(0.04, f.h + dhMm / Math.max(1, prev.canvas.heightMm));
              const photo = f.image ? photosById[f.image.photoId] : undefined;
              const pRatio = photo
                ? f.image?.rotation90 === 90 || f.image?.rotation90 === 270
                  ? photo.height / Math.max(1, photo.width)
                  : photo.width / Math.max(1, photo.height)
                : undefined;
              const lockRatio = f.aspectLock !== 'free' ? getAspectRatioValue(f.aspectLock, pRatio) : null;
              if (lockRatio) {
                const targetNormRatio = lockRatio / canvasRatio;
                if (Math.abs(dwMm) >= Math.abs(dhMm)) nh = Math.max(0.04, nw / targetNormRatio);
                else nw = Math.max(0.04, nh * targetNormRatio);
              }
              const next: Frame = { ...f, w: nw, h: nh };
              return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
            }),
          };
        },
        'Resize frame',
        `resize:${selectedFrameId}`
      );
    },
    [commitDoc, photosById, selectedFrameId, selectedFrameIds.length]
  );

  const clearAllFrames = useCallback(() => {
    commitDoc((prev) => ({ ...prev, frames: [], activeTemplateId: null }), 'Clear canvas');
    setSelectedFrameId(null);
  }, [commitDoc, setSelectedFrameId]);

  return {
    enterImageEdit,
    exitImageEdit,
    startSwapMode,
    cancelSwapMode,
    swapFrames,
    applyTemplate,
    generateBsp,
    shuffleHarmonious,
    smartCompose,
    addEmptyFrame,
    addFrameWithPhoto,
    composeFromPhotos,
    placePhotoInFrame,
    startPlacementMode,
    cancelPlacementMode,
    placeIntoFrameIndex,
    placeAsNewFrame,
    clearFrameImage,
    deleteFrame,
    toggleFrameLock,
    duplicateFrame,
    copySelectedFrames,
    copyFrame,
    pasteFrames,
    pasteFrame,
    cutFrame,
    updateSelectedFrames,
    deleteSelectedFrames,
    clearSelectedFramesImages,
    toggleSelectedFramesLock,
    setSelectedFramesAspect,
    duplicateSelectedFrames,
    reorderFrame,
    setFrameAspect,
    flipFrame,
    toggleMirrorPhoto,
    rotateFrameImage90,
    resetFrameImage,
    nudgeSelected,
    resizeSelectedBy,
    clearAllFrames,
  };
}
