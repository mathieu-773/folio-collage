import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Maximize, Minus, Plus } from 'lucide-react';
import { clamp, clampFrameImage, computeImageTransform, deltaPxToPanDelta } from '@shared/geometry';
import { getAspectRatioValue } from '@shared/presets';
import { snapMoveFrame, snapResizeFrame, type ResizeHandle } from '@shared/snapping';
import type { Frame } from '@shared/types';
import { uploadPhotosApi } from '../api/client';
import { frameHintKey, getOrderedFrames, useCollage } from '../state/store';
import { deskColorForPage } from '../state/deskColor';
import { FrameView } from './FrameView';
import { POINTER_DROP_EVENT, type PointerDropDetail } from '../state/pointerDrag';
import { EASE_OUT, FLIP_MS, prefersReducedMotion } from '../state/motion';

type Rect = { x: number; y: number; w: number; h: number };

type InteractionState =
  | {
      kind: 'move';
      frameId: string;
      movingIds: string[];
      orig: Rect;
      origRects: Record<string, Rect>;
      startX: number;
      startY: number;
    }
  | {
      kind: 'resize';
      frameId: string;
      handle: ResizeHandle;
      startX: number;
      startY: number;
      orig: Rect;
    }
  | {
      kind: 'marquee';
      startX: number;
      startY: number;
      currX: number;
      currY: number;
      additive: boolean;
      baseIds: string[];
    }
  | {
      kind: 'pan-image';
      frameId: string;
      startX: number;
      startY: number;
      origPanX: number;
      origPanY: number;
    }
  | {
      kind: 'pan-desk';
      startX: number;
      startY: number;
      origPanX: number;
      origPanY: number;
    };

export const CanvasWorkspace: React.FC = () => {
  const {
    doc,
    photosById,
    selectedFrameId,
    selectedFrameIds,
    setSelectedFrameId,
    setSelectedFrameIds,
    toggleFrameSelection,
    editingFrameId,
    exitImageEdit,
    swapSourceFrameId,
    cancelSwapMode,
    swapFrames,
    settings,
    canvasZoom,
    setCanvasZoom,
    canvasPan,
    setCanvasPan,
    resetView,
    snapGuides,
    setSnapGuides,
    beginTx,
    draftDoc,
    commitTx,
    cancelTx,
    commitDoc,
    addFrameWithPhoto,
    composeFromPhotos,
    setLibrary,
    setContextMenu,
    toasts,
    pushToast,
    activeZone,
    setActiveZone,
    pickerOpen,
    activeModal,
    pendingDeletePhotoIds,
    placementPhotoIds,
    pages,
    activePageId,
    cancelPlacementMode,
    placeIntoFrameIndex,
    placeAsNewFrame,
  } = useCollage();

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const paperRef = useRef<HTMLDivElement | null>(null);
  const [wsSize, setWsSize] = useState({ w: 800, h: 600 });
  const [spaceDown, setSpaceDown] = useState(false);
  const [activeDrag, setActiveDrag] = useState<InteractionState | null>(null);
  const movedRef = useRef(false);

  const canSpacePan =
    activeZone === 'canvas' &&
    !pickerOpen &&
    !activeModal &&
    !pendingDeletePhotoIds &&
    !placementPhotoIds;

  useLayoutEffect(() => {
    const el = workspaceRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 0 && r.height > 0) {
        setWsSize({ w: r.width, h: r.height });
      }
    });
    ro.observe(el);
    setWsSize({ w: el.clientWidth || 800, h: el.clientHeight || 600 });
    return () => ro.disconnect();
  }, []);

  // Track Space key for panning the desk (only in Canvas zone without blocking overlays)
  useEffect(() => {
    if (!canSpacePan) {
      setSpaceDown(false);
      return;
    }
    const onDown = (e: KeyboardEvent) => {
      if (
        e.code === 'Space' &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)
      ) {
        e.preventDefault();
        setSpaceDown(true);
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceDown(false);
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
    };
  }, [canSpacePan]);

  // Fit paper comfortably inside desk padding
  const padX = 76;
  const padY = 86;
  const canvasRatio = doc.canvas.widthMm / Math.max(0.001, doc.canvas.heightMm);
  const availW = Math.max(120, wsSize.w - padX);
  const availH = Math.max(120, wsSize.h - padY);
  let fitW = availW;
  let fitH = fitW / canvasRatio;
  if (fitH > availH) {
    fitH = availH;
    fitW = fitH * canvasRatio;
  }

  const paperW = fitW * canvasZoom;
  const paperH = fitH * canvasZoom;

  // Global pointer move / up handler for smooth drag, resize, and image pan
  useEffect(() => {
    if (!activeDrag) return;

    const onMove = (e: PointerEvent) => {
      const dx = e.clientX - activeDrag.startX;
      const dy = e.clientY - activeDrag.startY;
      const bypassSnap = !settings.snapEnabled || e.shiftKey || e.ctrlKey || e.metaKey;

      if (activeDrag.kind === 'pan-desk') {
        setCanvasPan({
          x: activeDrag.origPanX + dx,
          y: activeDrag.origPanY + dy,
        });
        return;
      }

      if (activeDrag.kind === 'marquee') {
        setActiveDrag({ ...activeDrag, currX: e.clientX, currY: e.clientY });
        if (Math.hypot(e.clientX - activeDrag.startX, e.clientY - activeDrag.startY) >= 4 && paperRef.current) {
          const rect = paperRef.current.getBoundingClientRect();
          const left = Math.min(activeDrag.startX, e.clientX);
          const right = Math.max(activeDrag.startX, e.clientX);
          const top = Math.min(activeDrag.startY, e.clientY);
          const bottom = Math.max(activeDrag.startY, e.clientY);
          const hits = doc.frames
            .filter((f) => {
              const fl = rect.left + f.x * rect.width;
              const fr = rect.left + (f.x + f.w) * rect.width;
              const ft = rect.top + f.y * rect.height;
              const fb = rect.top + (f.y + f.h) * rect.height;
              return fr >= left && fl <= right && fb >= top && ft <= bottom;
            })
            .map((f) => f.id);
          setSelectedFrameIds(
            activeDrag.additive ? [...activeDrag.baseIds, ...hits] : hits
          );
        }
        return;
      }

      if (activeDrag.kind === 'move') {
        if (Math.hypot(dx, dy) >= 3) movedRef.current = true;
        const raw = {
          x: activeDrag.orig.x + dx / paperW,
          y: activeDrag.orig.y + dy / paperH,
          w: activeDrag.orig.w,
          h: activeDrag.orig.h,
        };
        const movingSet = new Set(activeDrag.movingIds);
        const others = doc.frames.filter((f) => !movingSet.has(f.id));
        const snapped = snapMoveFrame(raw, {
          canvas: doc.canvas,
          otherFrames: others,
          canvasWidthPx: paperW,
          canvasHeightPx: paperH,
          thresholdPx: settings.snapThresholdPx,
          bypassSnap: bypassSnap || activeDrag.movingIds.length > 1,
        });
        setSnapGuides(snapped.guides);
        // Free drag off-canvas (export clips), but always keep a grabbable
        // strip on the page so a frame can never be lost outside.
        const minVisX = Math.min(raw.w, 48 / Math.max(1, paperW));
        const minVisY = Math.min(raw.h, 48 / Math.max(1, paperH));
        const clampedPrimaryX = clamp(snapped.rect.x, -raw.w + minVisX, 1 - minVisX);
        const clampedPrimaryY = clamp(snapped.rect.y, -raw.h + minVisY, 1 - minVisY);
        const deltaX = clampedPrimaryX - activeDrag.orig.x;
        const deltaY = clampedPrimaryY - activeDrag.orig.y;
        draftDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (!movingSet.has(f.id)) return f;
            const orig = activeDrag.origRects[f.id];
            if (!orig) return f;
            const mvX = Math.min(orig.w, 48 / Math.max(1, paperW));
            const mvY = Math.min(orig.h, 48 / Math.max(1, paperH));
            return {
              ...f,
              x: clamp(orig.x + deltaX, -orig.w + mvX, 1 - mvX),
              y: clamp(orig.y + deltaY, -orig.h + mvY, 1 - mvY),
            };
          }),
        }));
        return;
      }

      if (activeDrag.kind === 'resize') {
        const h = activeDrag.handle;
        let { x, y, w, h: fh } = activeDrag.orig;
        const dnx = dx / paperW;
        const dny = dy / paperH;
        const minW = 0.04;
        const minH = 0.04;

        if (h.includes('e')) w = Math.max(minW, activeDrag.orig.w + dnx);
        if (h.includes('s')) fh = Math.max(minH, activeDrag.orig.h + dny);
        if (h.includes('w')) {
          const nw = Math.max(minW, activeDrag.orig.w - dnx);
          x = activeDrag.orig.x + (activeDrag.orig.w - nw);
          w = nw;
        }
        if (h.includes('n')) {
          const nh = Math.max(minH, activeDrag.orig.h - dny);
          y = activeDrag.orig.y + (activeDrag.orig.h - nh);
          fh = nh;
        }

        const frame = doc.frames.find((f) => f.id === activeDrag.frameId);
        const photo = frame?.image ? photosById[frame.image.photoId] : undefined;
        const lockRatio =
          frame && frame.aspectLock !== 'free'
            ? getAspectRatioValue(
                frame.aspectLock,
                photo
                  ? frame.image?.rotation90 === 90 || frame.image?.rotation90 === 270
                    ? photo.height / Math.max(1, photo.width)
                    : photo.width / Math.max(1, photo.height)
                  : undefined
              )
            : null;

        if (lockRatio && !e.shiftKey) {
          // Enforce physical aspect ratio lock
          const targetNormRatio = lockRatio / canvasRatio;
          if (h === 'n' || h === 's') {
            w = fh * targetNormRatio;
          } else {
            fh = w / targetNormRatio;
          }
        }

        const others = doc.frames.filter((f) => f.id !== activeDrag.frameId);
        const snapped = snapResizeFrame({ x, y, w, h: fh }, h, {
          canvas: doc.canvas,
          otherFrames: others,
          canvasWidthPx: paperW,
          canvasHeightPx: paperH,
          thresholdPx: settings.snapThresholdPx,
          bypassSnap: bypassSnap || Boolean(lockRatio),
        });
        setSnapGuides(snapped.guides);

        draftDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== activeDrag.frameId) return f;
            const next: Frame = { ...f, ...snapped.rect };
            const p = next.image ? photosById[next.image.photoId] : undefined;
            return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
          }),
        }));
        return;
      }

      if (activeDrag.kind === 'pan-image') {
        const frame = doc.frames.find((f) => f.id === activeDrag.frameId);
        if (!frame || !frame.image) return;
        const photo = photosById[frame.image.photoId];
        if (!photo) return;
        const { dPanX, dPanY } = deltaPxToPanDelta(
          dx,
          dy,
          frame.w * paperW,
          frame.h * paperH
        );
        const candidate: Frame = {
          ...frame,
          image: {
            ...frame.image,
            panX: activeDrag.origPanX + dPanX,
            panY: activeDrag.origPanY + dPanY,
            manualOverride: true,
          },
        };
        const clamped = clampFrameImage(candidate, doc.canvas, photo.width, photo.height);
        draftDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => (f.id === activeDrag.frameId ? clamped : f)),
        }));
      }
    };

    const onUp = (e: PointerEvent) => {
      if (activeDrag.kind === 'marquee') {
        const dragged = Math.hypot(e.clientX - activeDrag.startX, e.clientY - activeDrag.startY) >= 4;
        if (!dragged && !activeDrag.additive) {
          setSelectedFrameId(null);
        }
      } else if (activeDrag.kind === 'move') {
        if (movedRef.current) {
          commitTx();
        } else {
          cancelTx();
        }
      } else if (activeDrag.kind !== 'pan-desk') {
        commitTx();
      }
      movedRef.current = false;
      setSnapGuides([]);
      setActiveDrag(null);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [activeDrag, cancelTx, canvasRatio, commitTx, doc, draftDoc, paperH, paperW, photosById, setCanvasPan, setSelectedFrameId, setSelectedFrameIds, setSnapGuides, settings.snapEnabled, settings.snapThresholdPx]);

  const handleStartMove = (e: React.PointerEvent, frame: Frame) => {
    if (spaceDown) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // let click handler toggle multi-selection
    if (frame.locked) { setSelectedFrameId(frame.id); return; }

    const inMultiGroup = selectedFrameIds.length > 1 && selectedFrameIds.includes(frame.id);
    const movingFrames = inMultiGroup
      ? doc.frames.filter((f) => selectedFrameIds.includes(f.id) && !f.locked)
      : [frame];
    if (!inMultiGroup) setSelectedFrameId(frame.id);

    const origRects: Record<string, Rect> = {};
    for (const mf of movingFrames) {
      origRects[mf.id] = { x: mf.x, y: mf.y, w: mf.w, h: mf.h };
    }
    movedRef.current = false;
    beginTx(movingFrames.length > 1 ? `Move ${movingFrames.length} frames` : 'Move frame');
    setActiveDrag({
      kind: 'move',
      frameId: frame.id,
      movingIds: movingFrames.map((f) => f.id),
      orig: { x: frame.x, y: frame.y, w: frame.w, h: frame.h },
      origRects,
      startX: e.clientX,
      startY: e.clientY,
    });
  };

  const handleStartResize = (e: React.PointerEvent, frame: Frame, handle: ResizeHandle) => {
    setSelectedFrameId(frame.id);
    if (frame.locked) return;
    beginTx('Resize frame');
    setActiveDrag({
      kind: 'resize',
      frameId: frame.id,
      handle,
      startX: e.clientX,
      startY: e.clientY,
      orig: { x: frame.x, y: frame.y, w: frame.w, h: frame.h },
    });
  };

  const handleStartPan = (e: React.PointerEvent, frame: Frame) => {
    if (spaceDown || !frame.image) return;
    e.stopPropagation();
    beginTx('Pan image');
    setActiveDrag({
      kind: 'pan-image',
      frameId: frame.id,
      startX: e.clientX,
      startY: e.clientY,
      origPanX: frame.image.panX,
      origPanY: frame.image.panY,
    });
  };

  const handleWheelImage = (e: React.WheelEvent, frame: Frame) => {
    if (!frame.image) return;
    e.preventDefault();
    e.stopPropagation();
    const photo = photosById[frame.image.photoId];
    if (!photo) return;
    const factor = e.deltaY < 0 ? 1.07 : 1 / 1.07;
    commitDoc((prev) => ({
      ...prev,
      frames: prev.frames.map((f) => {
        if (f.id !== frame.id || !f.image) return f;
        const next: Frame = {
          ...f,
          image: {
            ...f.image,
            zoom: f.image.zoom * factor,
            manualOverride: true,
            smartReason: 'Manual',
          },
        };
        return clampFrameImage(next, prev.canvas, photo.width, photo.height);
      }),
    }), 'Zoom image', `zoom:${frame.id}`);
  };

  const orderedFrames = getOrderedFrames(doc.frames);
  const frameHintMap = new Map<string, string | null>();
  orderedFrames.forEach((f, idx) => {
    frameHintMap.set(f.id, frameHintKey(idx));
  });

  // --- Motion: FLIP glide for layout changes, page slide, travelling ring.
  // State is always final immediately; animation is purely visual and
  // interruptible. Never during direct manipulation or keyboard nudges.
  const prevFrameRectsRef = useRef<Map<string, Rect>>(new Map());
  const flipAnimsRef = useRef<Animation[]>([]);
  const prevPageRef = useRef<{ id: string; idx: number }>({ id: '', idx: -1 });
  const pageJustSwitchedRef = useRef(false);
  // Snapshot of the paper as last rendered, so a page switch can show the
  // outgoing page sliding away beneath the incoming one (exact DOM copy:
  // frames, crops, radii and locks all match, no second renderer).
  const paperSnapshotRef = useRef<{ pageId: string; node: HTMLElement } | null>(null);
  const pageTransitionRef = useRef<{
    incoming: Animation | null;
    outgoing: Animation | null;
    outgoingEl: HTMLElement | null;
  }>({ incoming: null, outgoing: null, outgoingEl: null });

  // Page transition D5 (Mathieu, locked 2026-12-27): balanced parallax +
  // direction-signed tilt. Incoming 84px / outgoing 56px, 300ms, 4px
  // overshoot at 72%, 0.6deg tilt. State is final immediately; switching
  // again mid-flight cancels and restarts from the new page.
  // The mockup page was 440px wide; the real paper is ~3x that, so the
  // absolute distances are scaled by paper width (capped x2). Unscaled,
  // the slide shrank to ~7% of paper width while the centre-origin tilt
  // moved corners ~3x further than in the mockup — rotating in place
  // instead of sliding, and slower-feeling at the same 300ms.
  useLayoutEffect(() => {
    const idx = pages.findIndex((pg) => pg.id === activePageId);
    const prev = prevPageRef.current;
    prevPageRef.current = { id: activePageId, idx };
    const paper = paperRef.current;
    if (prev.idx === -1 || prev.idx === idx || !paper) return;
    // Only animate real page-to-page switches inside this project, not
    // project opens / page deletions where the old page is gone.
    if (!pages.some((pg) => pg.id === prev.id)) return;
    pageJustSwitchedRef.current = true;

    const running = pageTransitionRef.current;
    // Detach before cancelling: cancel events are queued asynchronously,
    // so an old oncancel must never clear the new transition's class.
    if (running.incoming) {
      running.incoming.oncancel = null;
      running.incoming.onfinish = null;
      running.incoming.cancel();
    }
    if (running.outgoing) {
      running.outgoing.oncancel = null;
      running.outgoing.onfinish = null;
      running.outgoing.cancel();
    }
    running.outgoingEl?.remove();
    paper.classList.remove('page-transition-incoming');
    pageTransitionRef.current = { incoming: null, outgoing: null, outgoingEl: null };
    if (prefersReducedMotion()) return;

    const dir = idx > prev.idx ? 1 : -1;
    const k = Math.min(2, Math.max(1, paper.offsetWidth / 440));
    const distIn = Math.round(84 * k);
    const distOut = Math.round(56 * k);
    const overshoot = Math.round(4 * k);
    const snapshot = paperSnapshotRef.current;
    let outgoingEl: HTMLElement | null = null;
    let outgoing: Animation | null = null;
    if (snapshot && snapshot.pageId === prev.id && paper.parentElement) {
      outgoingEl = snapshot.node;
      outgoingEl.removeAttribute('id');
      outgoingEl.classList.remove('page-transition-incoming');
      outgoingEl.classList.add('page-transition-outgoing');
      outgoingEl.setAttribute('aria-hidden', 'true');
      // Centre the outgoing sheet where it sat, even if the incoming
      // page has a different format/size.
      const w = parseFloat(outgoingEl.style.width) || paper.offsetWidth;
      const h = parseFloat(outgoingEl.style.height) || paper.offsetHeight;
      outgoingEl.style.left = `calc(50% - ${w / 2}px)`;
      outgoingEl.style.top = `calc(50% - ${h / 2}px)`;
      paper.parentElement.insertBefore(outgoingEl, paper);
      outgoing = outgoingEl.animate(
        [
          { transform: 'translateX(0) scale(1)', opacity: 1 },
          { transform: `translateX(${-dir * distOut}px) scale(0.99)`, opacity: 0 },
        ],
        { duration: 300, easing: EASE_OUT, fill: 'forwards' }
      );
      const el = outgoingEl;
      outgoing.onfinish = () => el.remove();
    }
    paper.classList.add('page-transition-incoming');
    const incoming = paper.animate(
      [
        {
          transform: `translateX(${dir * distIn}px) scale(0.99) rotate(${dir * 0.6}deg)`,
          opacity: 0.1,
        },
        {
          transform: `translateX(${-dir * overshoot}px) scale(1.003) rotate(0deg)`,
          opacity: 1,
          offset: 0.72,
        },
        { transform: 'translateX(0) scale(1) rotate(0deg)', opacity: 1 },
      ],
      { duration: 300, easing: EASE_OUT }
    );
    const clearIncoming = () => paper.classList.remove('page-transition-incoming');
    incoming.onfinish = clearIncoming;
    incoming.oncancel = clearIncoming;
    pageTransitionRef.current = { incoming, outgoing, outgoingEl };
  }, [activePageId, pages]);

  // Keep the outgoing-page snapshot current. Runs after the transition
  // effect above in the same commit, so a switch consumes the old page's
  // snapshot before this stores the new page's. Skipped mid-drag: the
  // paper is being manipulated, not about to be switched away from.
  useLayoutEffect(() => {
    if (activeDrag || !paperRef.current) return;
    const clone = paperRef.current.cloneNode(true) as HTMLElement;
    // The snapshot effect runs after the transition effect, when the
    // paper may already carry the transient will-change class. Strip it
    // and make the clone inert so the next outgoing copy is clean and
    // cannot expose duplicate focusable controls.
    clone.removeAttribute('id');
    clone.classList.remove('page-transition-incoming', 'page-transition-outgoing');
    clone.setAttribute('aria-hidden', 'true');
    clone.setAttribute('inert', '');
    clone
      .querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')
      .forEach((el) => el.setAttribute('tabindex', '-1'));
    paperSnapshotRef.current = { pageId: activePageId, node: clone };
  }, [doc, activePageId, paperW, paperH, activeDrag]);

  useLayoutEffect(() => {
    const prev = prevFrameRectsRef.current;
    const next = new Map<string, Rect>();
    for (const f of doc.frames) next.set(f.id, { x: f.x, y: f.y, w: f.w, h: f.h });
    prevFrameRectsRef.current = next;
    if (pageJustSwitchedRef.current) {
      pageJustSwitchedRef.current = false;
      return;
    }
    if (activeDrag || prefersReducedMotion() || prev.size === 0) return;
    const moved: Array<{ id: string; from: Rect; to: Rect; dist: number }> = [];
    for (const f of doc.frames) {
      const from = prev.get(f.id);
      if (!from) continue;
      const dist = Math.hypot((f.x - from.x) * paperW, (f.y - from.y) * paperH);
      const resized =
        Math.abs(f.w - from.w) * paperW > 2 || Math.abs(f.h - from.h) * paperH > 2;
      if (dist > 2 || resized) moved.push({ id: f.id, from, to: next.get(f.id)!, dist });
    }
    // Single small move = hjkl nudge / fine resize: instant, never animated.
    if (moved.length === 0) return;
    if (moved.length === 1 && moved[0].dist < 40) return;
    for (const a of flipAnimsRef.current) a.cancel();
    flipAnimsRef.current = [];
    moved.forEach((m, i) => {
      const el = paperRef.current?.querySelector<HTMLElement>(`[data-frame-id="${m.id}"]`);
      if (!el) return;
      const anim = el.animate(
        [
          {
            left: `${m.from.x * paperW}px`,
            top: `${m.from.y * paperH}px`,
            width: `${m.from.w * paperW}px`,
            height: `${m.from.h * paperH}px`,
          },
          {
            left: `${m.to.x * paperW}px`,
            top: `${m.to.y * paperH}px`,
            width: `${m.to.w * paperW}px`,
            height: `${m.to.h * paperH}px`,
          },
        ],
        { duration: FLIP_MS, delay: Math.min(i, 8) * 18, easing: EASE_OUT, fill: 'backwards' }
      );
      flipAnimsRef.current.push(anim);
    });
  }, [doc.frames, activeDrag, paperW, paperH]);

  const handleFrameClick = (e: React.MouseEvent, frame: Frame) => {
    if (placementPhotoIds && placementPhotoIds.length > 0) {
      const idx = orderedFrames.findIndex((f) => f.id === frame.id);
      if (idx !== -1) placeIntoFrameIndex(idx);
      return;
    }

    if (swapSourceFrameId && swapSourceFrameId !== frame.id) {
      swapFrames(swapSourceFrameId, frame.id);
      return;
    }

    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      toggleFrameSelection(frame.id);
      return;
    }

    // Alt+Click cycles through overlapping buried frames at the click point!
    if (e.altKey && paperRef.current) {
      const rect = paperRef.current.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
      const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
      const hits = doc.frames
        .filter((f) => nx >= f.x && nx <= f.x + f.w && ny >= f.y && ny <= f.y + f.h)
        .sort((a, b) => b.zIndex - a.zIndex);
      if (hits.length > 1) {
        const curIdx = hits.findIndex((f) => f.id === selectedFrameId);
        const next = hits[(curIdx + 1) % hits.length];
        setSelectedFrameId(next.id);
        pushToast(`Layer ${(curIdx + 1) % hits.length + 1} of ${hits.length}`);
        return;
      }
    }

    setSelectedFrameId(frame.id);
  };

  const handleDeskWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setCanvasZoom((z) => clamp(+(z * factor).toFixed(3), 0.25, 4));
    }
  };

  useEffect(() => {
    const onDrop = (e: Event) => {
      const d = (e as CustomEvent<PointerDropDetail>).detail;
      if ((d.kind !== 'photo' && d.kind !== 'photos') || d.targetFrameId || !paperRef.current) return;
      const rect = paperRef.current.getBoundingClientRect();
      if (d.x < rect.left || d.x > rect.right || d.y < rect.top || d.y > rect.bottom) return;
      const nx = clamp((d.x - rect.left) / Math.max(1, rect.width), 0.1, 0.9);
      const ny = clamp((d.y - rect.top) / Math.max(1, rect.height), 0.1, 0.9);
      if (d.kind === 'photos') {
        composeFromPhotos(d.ids && d.ids.length > 0 ? d.ids : [d.id], nx, ny);
      } else {
        addFrameWithPhoto(d.id, nx, ny);
      }
    };
    window.addEventListener(POINTER_DROP_EVENT, onDrop);
    return () => window.removeEventListener(POINTER_DROP_EVENT, onDrop);
  }, [addFrameWithPhoto, composeFromPhotos]);

  const handleDeskPointerDown = (e: React.PointerEvent) => {
    if (!placementPhotoIds) setActiveZone('canvas');
    if (e.button === 1 || (e.button === 0 && spaceDown)) {
      e.preventDefault();
      setActiveDrag({
        kind: 'pan-desk',
        startX: e.clientX,
        startY: e.clientY,
        origPanX: canvasPan.x,
        origPanY: canvasPan.y,
      });
      return;
    }
    if (e.button === 0) {
      if (placementPhotoIds) {
        cancelPlacementMode();
        return;
      }
      if (editingFrameId) exitImageEdit();
      else if (swapSourceFrameId) cancelSwapMode();
      else {
        setActiveDrag({
          kind: 'marquee',
          startX: e.clientX,
          startY: e.clientY,
          currX: e.clientX,
          currY: e.clientY,
          additive: e.shiftKey || e.ctrlKey || e.metaKey,
          baseIds: selectedFrameIds,
        });
      }
    }
  };

  const handleCanvasDrop = async (e: React.DragEvent) => {
    if (!paperRef.current) return;
    const rect = paperRef.current.getBoundingClientRect();
    const nx = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0.1, 0.9);
    const ny = clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0.1, 0.9);

    const photoId = e.dataTransfer.getData('application/x-folio-photo');
    if (photoId) {
      e.preventDefault();
      addFrameWithPhoto(photoId, nx, ny);
      return;
    }

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      try {
        const res = await uploadPhotosApi(e.dataTransfer.files);
        if (res.photos.length > 0) {
          setLibrary(res.photos, undefined, true);
          commitDoc((prev) => {
            let maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
            const added: Frame[] = res.photos.map((photo, idx) => {
              maxZ += 1;
              const photoRatio = photo.width / Math.max(1, photo.height);
              const canvasRatioLocal = prev.canvas.widthMm / Math.max(1, prev.canvas.heightMm);
              let w = 0.34;
              let h = (w * canvasRatioLocal) / photoRatio;
              if (h > 0.55) {
                h = 0.55;
                w = (h * photoRatio) / canvasRatioLocal;
              }
              const off = idx * 0.03;
              return {
                id: `frame_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
                x: clamp(nx + off - w / 2, 0, Math.max(0, 1 - w)),
                y: clamp(ny + off - h / 2, 0, Math.max(0, 1 - h)),
                w,
                h,
                zIndex: maxZ,
                cornerRadiusMm: 0,
                aspectLock: 'free',
                image: {
                  photoId: photo.id,
                  panX: 0,
                  panY: 0,
                  zoom: 1,
                  rotation90: 0,
                  fineRotationDeg: 0,
                  coverLock: settings.defaultCoverLock,
                },
              };
            });
            return { ...prev, frames: [...prev.frames, ...added] };
          }, 'Drop photo(s) on canvas');
          pushToast(
            `Imported & placed ${res.photos.length} photo${res.photos.length === 1 ? '' : 's'}`,
            'success'
          );
        }
        if (res.errors.length > 0) {
          pushToast(`${res.errors.length} file(s) could not be decoded`, 'warn');
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Upload failed', 'error');
      }
    }
  };

  const editingFrame = editingFrameId
    ? doc.frames.find((f) => f.id === editingFrameId)
    : null;
  const editingPhoto = editingFrame?.image ? photosById[editingFrame.image.photoId] : null;
  const editingTransform =
    editingFrame && editingPhoto && !editingPhoto.missing
      ? computeImageTransform(editingFrame, doc.canvas, editingPhoto.width, editingPhoto.height)
      : null;

  return (
    <main
      ref={workspaceRef}
      id="canvas-workspace"
      className={[
        'canvas-workspace',
        activeZone === 'canvas' ? 'zone-active' : '',
        spaceDown ? 'space-ready' : '',
        activeDrag?.kind === 'pan-desk' ? 'panning' : '',
        swapSourceFrameId ? 'swap-mode' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ backgroundColor: deskColorForPage(doc.canvas.backgroundColor, settings.theme) }}
      onPointerDown={handleDeskPointerDown}
      onWheel={handleDeskWheel}
      onDragOver={(e) => {
        if (
          e.dataTransfer.types.includes('application/x-folio-photo') ||
          e.dataTransfer.types.includes('Files')
        ) {
          e.preventDefault();
        }
      }}
      onDrop={(e) => void handleCanvasDrop(e)}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!paperRef.current) return;
        const rect = paperRef.current.getBoundingClientRect();
        const normX = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0.1, 0.9);
        const normY = clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0.1, 0.9);
        setContextMenu({ kind: 'canvas', x: e.clientX, y: e.clientY, normX, normY });
      }}
    >
      {/* Dimmed surround backdrop while in Image Edit Mode */}
      {editingFrameId && <div className="image-edit-dim" />}

      {placementPhotoIds && placementPhotoIds.length > 0 && (() => {
        const lastKey = frameHintKey(orderedFrames.length - 1) ?? String(orderedFrames.length);
        const singleName =
          placementPhotoIds.length === 1
            ? photosById[placementPhotoIds[0]]?.filename ?? '1 photo'
            : `${placementPhotoIds.length} photos`;
        return (
          <div className="placement-banner" onPointerDown={(e) => e.stopPropagation()}>
            <span>
              Place <strong>{singleName}</strong>: press{' '}
              <span className="status-kbd">1</span>–<span className="status-kbd">{lastKey.toUpperCase()}</span>{' '}
              or click a frame
            </span>
            {placementPhotoIds.length === 1 ? (
              <button
                className="btn btn-sm btn-primary"
                onClick={() => placeAsNewFrame()}
              >
                New Frame (N)
              </button>
            ) : (
              <button
                className="btn btn-sm btn-primary"
                onClick={() => {
                  composeFromPhotos(placementPhotoIds);
                  cancelPlacementMode();
                }}
              >
                Auto-Arrange (Enter)
              </button>
            )}
            <button className="btn btn-sm" onClick={cancelPlacementMode}>
              Cancel (Esc)
            </button>
          </div>
        );
      })()}

      {swapSourceFrameId && (
        <div className="swap-banner">
          <span>
            Click any target frame or press 1–
            {(frameHintKey(orderedFrames.length - 1) ?? String(orderedFrames.length)).toUpperCase()} to swap photos
          </span>
          <button
            className="btn btn-sm"
            style={{ background: 'rgba(0,0,0,0.2)', color: '#111', border: 'none' }}
            onClick={cancelSwapMode}
          >
            Cancel
          </button>
        </div>
      )}

      {editingFrameId && editingTransform && (
        <div className="edit-mode-banner">
          <span>
            <strong>Image Crop Mode</strong>: drag to pan • scroll to zoom •{' '}
            <span className="mono">{Math.round(editingTransform.effectiveDpi)} DPI</span>
          </span>
          <button className="btn btn-sm btn-primary" onClick={exitImageEdit}>
            Done
          </button>
        </div>
      )}

      <div
        className="canvas-desk-stage"
        style={{
          transform: `translate(${canvasPan.x}px, ${canvasPan.y}px)`,
          zIndex: editingFrameId ? 50 : undefined,
        }}
      >
        <div
          ref={paperRef}
          id="collage-paper"
          className={`collage-paper ${editingFrameId ? 'editing-active' : ''}`}
          style={{
            width: `${paperW}px`,
            height: `${paperH}px`,
            backgroundColor: editingFrameId ? '#2c2f36' : doc.canvas.backgroundColor,
          }}
        >
          {/* Outer margin hairline preview while dragging/resizing */}
          {(activeDrag?.kind === 'move' || activeDrag?.kind === 'resize') &&
            doc.canvas.outerMarginMm > 0 && (
              <div className="margin-guide-overlay">
                <div
                  className="margin-guide-box"
                  style={{
                    left: `${(doc.canvas.outerMarginMm / doc.canvas.widthMm) * 100}%`,
                    right: `${(doc.canvas.outerMarginMm / doc.canvas.widthMm) * 100}%`,
                    top: `${(doc.canvas.outerMarginMm / doc.canvas.heightMm) * 100}%`,
                    bottom: `${(doc.canvas.outerMarginMm / doc.canvas.heightMm) * 100}%`,
                  }}
                />
              </div>
            )}

          {doc.frames.map((frame) => {
            const isPlacement = Boolean(placementPhotoIds && placementPhotoIds.length > 0);
            const showSwapHint = Boolean(swapSourceFrameId && swapSourceFrameId !== frame.id);
            const hintKey =
              isPlacement || showSwapHint ? (frameHintMap.get(frame.id) ?? null) : null;
            return (
              <FrameView
                key={frame.id}
                frame={frame}
                canvasWidthPx={paperW}
                canvasHeightPx={paperH}
                isSelected={selectedFrameIds.includes(frame.id)}
                isMultiSelected={selectedFrameIds.length > 1}
                isActivelyDragging={
                  (activeDrag?.kind === 'move' && activeDrag.movingIds.includes(frame.id)) ||
                  (activeDrag?.kind === 'resize' && activeDrag.frameId === frame.id)
                }
                hintKey={hintKey}
                isPlacementMode={isPlacement}
                onStartMove={handleStartMove}
                onStartResize={handleStartResize}
                onStartPan={handleStartPan}
                onWheelImage={handleWheelImage}
                onFrameClick={handleFrameClick}
              />
            );
          })}

          {/* Travelling selection ring (single frame, not editing/dragging) */}
          {selectedFrameIds.length === 1 && !editingFrameId && !activeDrag && (() => {
            const f = doc.frames.find((fr) => fr.id === selectedFrameIds[0]);
            if (!f) return null;
            return (
              <div
                className="travelling-ring"
                aria-hidden="true"
                style={{
                  left: `calc(${f.x * 100}% - 1px)`,
                  top: `calc(${f.y * 100}% - 1px)`,
                  width: `calc(${f.w * 100}% + 2px)`,
                  height: `calc(${f.h * 100}% + 2px)`,
                }}
              />
            );
          })()}

          {/* Visual snapping guides + mm spacing badges */}
          {snapGuides.length > 0 && (
            <div className="snap-guides-layer" aria-hidden="true">
              {snapGuides.map((g, idx) => {
                const isX = g.axis === 'x';
                const kindCls =
                  g.kind === 'gutter'
                    ? 'gutter'
                    : g.kind === 'equal-gap'
                      ? 'equal-gap'
                      : '';
                return (
                  <React.Fragment key={idx}>
                    <div
                      className={`snap-line ${kindCls}`}
                      style={
                        isX
                          ? {
                              left: `${g.position * 100}%`,
                              top: `${g.start * 100}%`,
                              width: '1px',
                              height: `${Math.max(0.01, g.end - g.start) * 100}%`,
                            }
                          : {
                              top: `${g.position * 100}%`,
                              left: `${g.start * 100}%`,
                              height: '1px',
                              width: `${Math.max(0.01, g.end - g.start) * 100}%`,
                            }
                      }
                    />
                    {g.label && (
                      <div
                        className={`snap-gap-badge ${g.kind === 'equal-gap' ? 'equal-gap' : ''}`}
                        style={
                          isX
                            ? {
                                left: `${g.position * 100}%`,
                                top: `${((g.start + g.end) / 2) * 100}%`,
                              }
                            : {
                                top: `${g.position * 100}%`,
                                left: `${((g.start + g.end) / 2) * 100}%`,
                              }
                        }
                      >
                        {g.label}
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {activeDrag?.kind === 'marquee' &&
        Math.hypot(activeDrag.currX - activeDrag.startX, activeDrag.currY - activeDrag.startY) >= 4 && (
          <div
            className="marquee-box"
            aria-hidden="true"
            style={{
              left: `${Math.min(activeDrag.startX, activeDrag.currX)}px`,
              top: `${Math.min(activeDrag.startY, activeDrag.currY)}px`,
              width: `${Math.abs(activeDrag.currX - activeDrag.startX)}px`,
              height: `${Math.abs(activeDrag.currY - activeDrag.startY)}px`,
            }}
          />
        )}

      {/* Bottom-Right Zoom Pill */}
      <div className="canvas-zoom-controls" onPointerDown={(e) => e.stopPropagation()}>
        <button
          className="btn btn-ghost btn-sm btn-icon"
          title="Zoom out (-)"
          onClick={() => setCanvasZoom((z) => clamp(+(z / 1.15).toFixed(2), 0.25, 4))}
        >
          <Minus size={13} />
        </button>
        <button
          className="zoom-pct-btn"
          title="Reset view to fit (0)"
          onClick={resetView}
        >
          {Math.round(canvasZoom * 100)}%
        </button>
        <button
          className="btn btn-ghost btn-sm btn-icon"
          title="Zoom in (+)"
          onClick={() => setCanvasZoom((z) => clamp(+(z * 1.15).toFixed(2), 0.25, 4))}
        >
          <Plus size={13} />
        </button>
        <button
          className="btn btn-ghost btn-sm btn-icon"
          title="Fit page (0)"
          onClick={resetView}
        >
          <Maximize size={12} />
        </button>
      </div>

      {toasts.length > 0 && (
        <div className="toast-container" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.tone}`}>
              {t.message}
            </div>
          ))}
        </div>
      )}
    </main>
  );
};
