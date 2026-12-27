import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CollageDocument, PhotoItem } from '@shared/types';
import {
  NO_PHOTO_SELECTION,
  normalizePhotoSelection,
  setPhotoSelection as applyPhotoSelectionSet,
  togglePhotoSelection as applyPhotoSelectionToggle,
  type PhotoSelectionState,
} from '../photoSelection';

interface UseSelectionFocusArgs {
  doc: CollageDocument;
  photos: PhotoItem[];
  focusedPhotoIdRef: React.MutableRefObject<string | null>;
  setFocusedPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  setInspectorTab: (tab: 'canvas' | 'frame' | 'project') => void;
  setCanvasZoom: React.Dispatch<React.SetStateAction<number>>;
  setCanvasPan: React.Dispatch<React.SetStateAction<{ x: number; y: number }>>;
  selectedFrameIds: string[];
  setSelectedFrameIdsRaw: React.Dispatch<React.SetStateAction<string[]>>;
  editingFrameId: string | null;
  setEditingFrameId: React.Dispatch<React.SetStateAction<string | null>>;
  scheduleSmartScopeRef: React.MutableRefObject<(() => void) | null>;
}

export function useSelectionFocus({
  doc,
  photos,
  focusedPhotoIdRef,
  setFocusedPhotoId,
  setInspectorTab,
  setCanvasZoom,
  setCanvasPan,
  selectedFrameIds,
  setSelectedFrameIdsRaw,
  editingFrameId,
  setEditingFrameId,
  scheduleSmartScopeRef,
}: UseSelectionFocusArgs) {
  const [photoSelection, setPhotoSelection] = useState<PhotoSelectionState>(NO_PHOTO_SELECTION);
  const selectedPhotoIds = photoSelection.ids;
  const photoSelectionMode = photoSelection.mode;

  const setSelectedPhotoIds = useCallback((ids: string[]) => {
    setPhotoSelection((prev) => applyPhotoSelectionSet(prev, ids));
  }, []);
  const toggleSelectedPhotoId = useCallback(
    (id: string) => {
      setPhotoSelection((prev) => applyPhotoSelectionToggle(prev, id, focusedPhotoIdRef.current));
    },
    [focusedPhotoIdRef]
  );
  const markSelectedPhotoId = useCallback(
    (id: string) => {
      // Shift+Space = deliberate marking: first mark enters explicit selection UI.
      // Plain Space is quick-look preview and never touches selection.
      setPhotoSelection((prev) =>
        prev.mode === 'none'
          ? { mode: 'explicit', ids: [id] }
          : applyPhotoSelectionToggle(prev, id, focusedPhotoIdRef.current)
      );
    },
    [focusedPhotoIdRef]
  );
  const enterPhotoSelectionMode = useCallback(() => {
    setPhotoSelection((prev) => ({ mode: 'explicit', ids: prev.ids }));
  }, []);
  const exitPhotoSelectionMode = useCallback(() => {
    setPhotoSelection(NO_PHOTO_SELECTION);
  }, []);

  const [visibleTrayPhotoIds, setVisibleTrayPhotoIds] = useState<string[]>([]);
  const viewportTrayPhotoIdsRef = useRef<string[]>([]);
  const setViewportTrayPhotoIds = useCallback(
    (ids: string[]) => {
      const prev = viewportTrayPhotoIdsRef.current;
      if (prev.length === ids.length && prev.every((id, i) => id === ids[i])) return;
      viewportTrayPhotoIdsRef.current = ids;
      scheduleSmartScopeRef.current?.();
    },
    [scheduleSmartScopeRef]
  );

  const [swapSourceFrameId, setSwapSourceFrameId] = useState<string | null>(null);
  const [placementPhotoIds, setPlacementPhotoIds] = useState<string[] | null>(null);

  // Prune stale frame IDs after undo/redo or deletions.
  useEffect(() => {
    setSelectedFrameIdsRaw((prev) => {
      if (prev.length === 0) return prev;
      const alive = new Set(doc.frames.map((f) => f.id));
      const next = prev.filter((id) => alive.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [doc.frames, setSelectedFrameIdsRaw]);

  useEffect(() => {
    const alive = new Set(photos.map((p) => p.id));
    setPhotoSelection((prev) => {
      if (prev.ids.length === 0) return prev;
      const next = prev.ids.filter((id) => alive.has(id));
      return next.length === prev.ids.length ? prev : normalizePhotoSelection(prev.mode, next);
    });
    setFocusedPhotoId((prev) => (prev && !alive.has(prev) ? null : prev));
  }, [photos, setFocusedPhotoId]);

  const selectedFrames = useMemo(
    () => doc.frames.filter((f) => selectedFrameIds.includes(f.id)),
    [doc.frames, selectedFrameIds]
  );

  const selectedFrameId = useMemo(
    () => (selectedFrameIds.length > 0 ? selectedFrameIds[selectedFrameIds.length - 1] : null),
    [selectedFrameIds]
  );

  const selectedFrame = useMemo(
    () => (selectedFrameId ? doc.frames.find((f) => f.id === selectedFrameId) ?? null : null),
    [doc.frames, selectedFrameId]
  );

  const setSelectedFrameIds = useCallback(
    (ids: string[]) => {
      const unique = Array.from(new Set(ids));
      setSelectedFrameIdsRaw(unique);
      if (unique.length === 0) {
        setEditingFrameId(null);
        setInspectorTab('canvas');
      } else {
        setInspectorTab('frame');
        if (unique.length > 1) {
          setEditingFrameId(null);
        } else {
          setEditingFrameId((prev) => (prev === unique[0] ? prev : null));
        }
      }
    },
    [setEditingFrameId, setInspectorTab, setSelectedFrameIdsRaw]
  );

  const setSelectedFrameId = useCallback(
    (id: string | null) => {
      setSelectedFrameIds(id ? [id] : []);
    },
    [setSelectedFrameIds]
  );

  const toggleFrameSelection = useCallback(
    (id: string) => {
      setSelectedFrameIdsRaw((prev) => {
        const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
        if (next.length === 0) {
          setEditingFrameId(null);
          setInspectorTab('canvas');
        } else {
          setInspectorTab('frame');
          setEditingFrameId(null);
        }
        return next;
      });
    },
    [setEditingFrameId, setInspectorTab, setSelectedFrameIdsRaw]
  );

  const selectAllFrames = useCallback(() => {
    const ids = doc.frames.map((f) => f.id);
    if (ids.length === 0) return;
    setSelectedFrameIds(ids);
  }, [doc.frames, setSelectedFrameIds]);

  const resetSelection = useCallback(() => {
    setSelectedFrameIdsRaw([]);
    setEditingFrameId(null);
    setSwapSourceFrameId(null);
    setPlacementPhotoIds(null);
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
  }, [setCanvasPan, setCanvasZoom, setEditingFrameId, setSelectedFrameIdsRaw]);

  return {
    photoSelection,
    setPhotoSelection,
    selectedPhotoIds,
    photoSelectionMode,
    setSelectedPhotoIds,
    toggleSelectedPhotoId,
    markSelectedPhotoId,
    enterPhotoSelectionMode,
    exitPhotoSelectionMode,
    visibleTrayPhotoIds,
    setVisibleTrayPhotoIds,
    viewportTrayPhotoIdsRef,
    setViewportTrayPhotoIds,
    selectedFrameIds,
    setSelectedFrameIdsRaw,
    selectedFrames,
    selectedFrameId,
    selectedFrame,
    setSelectedFrameIds,
    setSelectedFrameId,
    toggleFrameSelection,
    selectAllFrames,
    editingFrameId,
    setEditingFrameId,
    swapSourceFrameId,
    setSwapSourceFrameId,
    placementPhotoIds,
    setPlacementPhotoIds,
    resetSelection,
  };
}
