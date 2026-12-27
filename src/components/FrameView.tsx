import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Crop,
  FlipHorizontal2,
  ImagePlus,
  Link2Off,
  Lock,
  RotateCcw,
  RotateCw,
  Trash2,
  Unlock,
} from 'lucide-react';
import { computeImageTransform, getDpiStatus } from '@shared/geometry';
import { buildSquircleCssClipPath, buildSquircleSvgPath } from '@shared/squircle';
import type { ResizeHandle } from '@shared/snapping';
import type { Frame } from '@shared/types';
import { getImageUrl, uploadPhotosApi } from '../api/client';
import { useCollage } from '../state/store';
import { currentWindow } from '../state/smartCrop';
import { POINTER_DRAG_OVER_EVENT, POINTER_DROP_EVENT, consumeDragClickSuppression, startPointerDrag, type PointerDropDetail } from '../state/pointerDrag';

interface FrameViewProps {
  frame: Frame;
  canvasWidthPx: number;
  canvasHeightPx: number;
  isSelected: boolean;
  isMultiSelected: boolean;
  isActivelyDragging: boolean;
  hintKey?: string | null;
  isPlacementMode?: boolean;
  onStartMove: (e: React.PointerEvent, frame: Frame) => void;
  onStartResize: (e: React.PointerEvent, frame: Frame, handle: ResizeHandle) => void;
  onStartPan: (e: React.PointerEvent, frame: Frame) => void;
  onWheelImage: (e: React.WheelEvent, frame: Frame) => void;
  onFrameClick: (e: React.MouseEvent, frame: Frame) => void;
}

const HANDLES: ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export const FrameView: React.FC<FrameViewProps> = ({
  frame,
  canvasWidthPx,
  canvasHeightPx,
  isSelected,
  isMultiSelected,
  isActivelyDragging,
  hintKey,
  isPlacementMode,
  onStartMove,
  onStartResize,
  onStartPan,
  onWheelImage,
  onFrameClick,
}) => {
  const {
    doc,
    photosById,
    editingFrameId,
    swapSourceFrameId,
    settings,
    fullscreen,
    canvasZoom,
    enterImageEdit,
    exitImageEdit,
    rotateFrameImage90,
    startSwapMode,
    swapFrames,
    flipFrame,
    toggleFrameLock,
    deleteFrame,
    placePhotoInFrame,
    composeFromPhotos,
    setLibrary,
    pushToast,
    setContextMenu,
    setActiveModal,
    smartDetections,
    smartPins,
    debugView,
    toggleSmartPin,
    setActiveZone,
  } = useCollage();

  const [dragTarget, setDragTarget] = useState(false);
  const [dropPreviewId, setDropPreviewId] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const prevPhotoIdRef = React.useRef<string | null>(frame.image?.photoId ?? null);
  // Double-press detection on pointerdown (pointerdown.detail is 0 in
  // Chromium/WebKit; only click/dblclick carry the count), plus the
  // timestamp of a handled toggle so trailing dblclick can't re-toggle.
  const lastPointerDownAtRef = React.useRef(0);
  const doubleToggleAtRef = React.useRef(0);
  useEffect(() => {
    const pid = frame.image?.photoId ?? null;
    if (pid && prevPhotoIdRef.current !== pid) {
      setSettling(true);
      const t = window.setTimeout(() => setSettling(false), 260);
      prevPhotoIdRef.current = pid;
      return () => window.clearTimeout(t);
    }
    prevPhotoIdRef.current = pid;
  }, [frame.image?.photoId]);

  const isEditing = editingFrameId === frame.id;
  const isSwapSource = swapSourceFrameId === frame.id;
  const isSwapCandidate = Boolean(swapSourceFrameId && swapSourceFrameId !== frame.id);

  const photo = frame.image ? photosById[frame.image.photoId] : undefined;
  const framePxW = frame.w * canvasWidthPx;
  const framePxH = frame.h * canvasHeightPx;
  const clipLeft = Math.max(0, -frame.x * canvasWidthPx);
  const clipTop = Math.max(0, -frame.y * canvasHeightPx);
  const clipRight = Math.max(0, (frame.x + frame.w - 1) * canvasWidthPx);
  const clipBottom = Math.max(0, (frame.y + frame.h - 1) * canvasHeightPx);
  const hasOverhang = clipLeft > 0.5 || clipTop > 0.5 || clipRight > 0.5 || clipBottom > 0.5;
  const pageClipPath = hasOverhang
    ? `inset(${clipTop.toFixed(2)}px ${clipRight.toFixed(2)}px ${clipBottom.toFixed(2)}px ${clipLeft.toFixed(2)}px)`
    : undefined;
  const borderRadiusPx =
    frame.cornerRadiusMm > 0
      ? Math.min(framePxW / 2, framePxH / 2, (frame.cornerRadiusMm / doc.canvas.widthMm) * canvasWidthPx)
      : 0;
  const squircleClip =
    borderRadiusPx > 0.01 ? buildSquircleCssClipPath(framePxW, framePxH, borderRadiusPx) : undefined;
  const squirclePath =
    borderRadiusPx > 0.01 ? buildSquircleSvgPath(framePxW, framePxH, borderRadiusPx) : undefined;

  const transform =
    frame.image && photo && !photo.missing
      ? computeImageTransform(frame, doc.canvas, photo.width, photo.height)
      : null;

  const dpiStatus = transform
    ? getDpiStatus(transform.effectiveDpi, settings.dpiWarnThreshold, settings.dpiInfoThreshold)
    : 'ok';

  // Use sharper `hi` preview tier automatically when deeply zoomed in
  const imageTier: 'preview' | 'hi' =
    transform && (canvasZoom > 1.35 || transform.zoom > 1.6) ? 'hi' : 'preview';

  const imgCssStyle: React.CSSProperties | undefined = transform
    ? {
        width: `${transform.displayWNorm * canvasWidthPx}px`,
        height: `${transform.displayHNorm * canvasHeightPx}px`,
        transform: `translate(-50%, -50%) translate(${transform.panX * framePxW}px, ${transform.panY * framePxH}px) rotate(${transform.angleDeg}deg)${frame.image?.mirror ? ' scaleX(-1)' : ''}`,
      }
    : undefined;

  const quickBarInside = frame.y * canvasHeightPx < 44;

  const handleDragOver = (e: React.DragEvent) => {
    if (frame.locked) return;
    if (
      e.dataTransfer.types.includes('application/x-folio-photo') ||
      e.dataTransfer.types.includes('application/x-folio-swap') ||
      e.dataTransfer.types.includes('Files')
    ) {
      e.preventDefault();
      e.stopPropagation();
      setDragTarget(true);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    if (frame.locked) {
      e.preventDefault();
      e.stopPropagation();
      pushToast('Frame locked. Press P to unlock', 'warn');
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    setDragTarget(false);
    const swapId = e.dataTransfer.getData('application/x-folio-swap');
    if (swapId && swapId !== frame.id) {
      swapFrames(swapId, frame.id);
      return;
    }
    const photoId = e.dataTransfer.getData('application/x-folio-photo');
    if (photoId) {
      placePhotoInFrame(frame.id, photoId);
      return;
    }
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      try {
        const res = await uploadPhotosApi(e.dataTransfer.files);
        if (res.photos.length > 0) {
          setLibrary(res.photos, undefined, true);
          placePhotoInFrame(frame.id, res.photos[0].id);
          pushToast(`Imported & placed ${res.photos[0].filename}`, 'success');
        }
        if (res.errors.length > 0) {
          pushToast(`${res.errors.length} file(s) could not be decoded`, 'warn');
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Upload failed', 'error');
      }
    }
  };

  useEffect(() => {
    const onOver = (e: Event) => {
      const d = (e as CustomEvent<PointerDropDetail>).detail;
      const isTarget = d.targetFrameId === frame.id && !(d.kind === 'swap' && d.id === frame.id);
      setDragTarget(isTarget);
      setDropPreviewId(isTarget && d.kind !== 'swap' ? d.id : null);
    };
    const onDrop = (e: Event) => {
      const d = (e as CustomEvent<PointerDropDetail>).detail;
      setDragTarget(false);
      setDropPreviewId(null);
      if (d.targetFrameId !== frame.id) return;
      if (d.kind === 'photos') {
        const ids = d.ids && d.ids.length > 0 ? d.ids : [d.id];
        if (ids.length > 1) {
          composeFromPhotos(ids);
        } else if (frame.locked) {
          pushToast('Frame locked. Press P to unlock', 'warn');
        } else {
          placePhotoInFrame(frame.id, ids[0]);
        }
        return;
      }
      if (frame.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      if (d.kind === 'swap' && d.id !== frame.id) swapFrames(d.id, frame.id);
      else if (d.kind === 'photo') placePhotoInFrame(frame.id, d.id);
    };
    window.addEventListener(POINTER_DRAG_OVER_EVENT, onOver);
    window.addEventListener(POINTER_DROP_EVENT, onDrop);
    return () => {
      window.removeEventListener(POINTER_DRAG_OVER_EVENT, onOver);
      window.removeEventListener(POINTER_DROP_EVENT, onDrop);
    };
  }, [frame.id, frame.locked, composeFromPhotos, placePhotoInFrame, swapFrames, pushToast]);

  return (
    <div
      className={[
        'collage-frame',
        !frame.image ? 'empty' : '',
        frame.locked ? 'locked' : '',
        isSelected ? 'selected' : '',
        isEditing ? 'editing-image' : '',
        dragTarget ? 'drag-target' : '',
        isSwapSource ? 'swap-source' : '',
        isSwapCandidate ? 'swap-candidate' : '',
        settling ? 'drop-settle' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-frame-id={frame.id}
      data-selected={isSelected ? 'true' : 'false'}
      data-editing={isEditing ? 'true' : 'false'}
      data-locked={frame.locked ? 'true' : 'false'}
      style={{
        left: `${frame.x * 100}%`,
        top: `${frame.y * 100}%`,
        width: `${frame.w * 100}%`,
        height: `${frame.h * 100}%`,
        zIndex: frame.zIndex,
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        // Frame drag has absolute priority: never let this bubble to the
        // desk handler (it used to overwrite the move drag with a
        // marquee selection, so frames could not be dragged at all).
        e.stopPropagation();
        setActiveZone('canvas');
        if (isPlacementMode || isSwapCandidate) {
          e.stopPropagation();
          return;
        }
        if (e.altKey) {
          // Alt+drag = swap with the frame you drop on (dashed arrow);
          // Alt+click without dragging still cycles buried frames.
          e.stopPropagation();
          if (frame.image && !frame.locked) {
            startPointerDrag({ kind: 'swap', id: frame.id, label: 'Swap photo', thumbUrls: frame.image ? [getImageUrl(frame.image.photoId, 'thumb')] : [] }, e.nativeEvent);
          }
          return;
        }
        // Toggle crop on the 2nd pointerdown, not native dblclick:
        // dblclick only fires after the 2nd pointerup+click, and each
        // pointerdown otherwise starts a move/pan transaction + full
        // re-render first — that stack is the perceived double-click lag.
        const now = performance.now();
        const isDoublePress = now - lastPointerDownAtRef.current < 500;
        lastPointerDownAtRef.current = now;
        if (
          isDoublePress &&
          !e.ctrlKey && !e.metaKey && !e.shiftKey &&
          frame.image && photo && !photo.missing
        ) {
          lastPointerDownAtRef.current = 0;
          e.stopPropagation();
          doubleToggleAtRef.current = performance.now();
          if (isEditing) {
            exitImageEdit();
          } else {
            enterImageEdit(frame.id);
            // Same press can immediately drag-pan the crop.
            onStartPan(e, frame);
          }
          return;
        }
        if (isEditing && frame.image && photo && !photo.missing) {
          onStartPan(e, frame);
        } else {
          onStartMove(e, frame);
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (consumeDragClickSuppression()) return;
        // 2nd click of a double-click already toggled crop on pointerdown.
        if (e.detail === 2 && !isPlacementMode && !isSwapCandidate) return;
        onFrameClick(e, frame);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        // Fallback only where pointerdown detail is unavailable.
        if (performance.now() - doubleToggleAtRef.current < 600) return;
        if (frame.image && photo && !photo.missing) {
          if (isEditing) exitImageEdit();
          else enterImageEdit(frame.id);
        }
      }}
      onWheel={(e) => {
        if (isEditing) onWheelImage(e, frame);
      }}
      onDragOver={handleDragOver}
      onDragLeave={() => setDragTarget(false)}
      onDrop={(e) => void handleDrop(e)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu({
          kind: 'frame',
          x: e.clientX,
          y: e.clientY,
          frameId: frame.id,
        });
      }}
    >
      {/* Translucent ghost overflow image in Image Edit Mode showing uncropped area */}
      {isEditing && transform && photo && !photo.missing && (
        <img
          src={getImageUrl(photo.id, imageTier)}
          alt=""
          aria-hidden="true"
          className="frame-image-ghost"
          style={imgCssStyle}
          draggable={false}
        />
      )}

      {/* Dimmed off-canvas bleed preview while actively dragging/resizing */}
      {hasOverhang && !fullscreen && isActivelyDragging && (
        <div
          className={`frame-overhang-ghost ${!frame.image ? 'empty' : ''}`}
          style={squircleClip ? { clipPath: squircleClip } : undefined}
          aria-hidden="true"
        >
          {transform && photo && !photo.missing && (
            <img
              src={getImageUrl(photo.id, imageTier)}
              alt=""
              className="frame-image-layer"
              style={imgCssStyle}
              draggable={false}
            />
          )}
        </div>
      )}

      {/* Subtle dashed indicator of clipped off-canvas bounds when selected & released */}
      {hasOverhang && !fullscreen && isSelected && !isActivelyDragging && (
        <div className="frame-overhang-outline" aria-hidden="true" />
      )}

      {/* Page-boundary clipped frame content (clean WYSIWYG cut-off once released) */}
      <div
        className="frame-page-clip"
        style={pageClipPath ? { clipPath: pageClipPath } : undefined}
      >
        <div
          className="frame-clip"
          style={squircleClip ? { clipPath: squircleClip } : undefined}
        >
          {!frame.image ? (
            <div className="frame-empty-placeholder">
              <ImagePlus size={18} strokeWidth={1.6} />
              <span>Drop photo</span>
            </div>
          ) : photo?.missing ? (
            <div className="frame-missing-placeholder">
              <Link2Off size={20} />
              <div style={{ fontWeight: 600 }}>Missing Photo</div>
              <div style={{ fontSize: 'var(--text-micro)', opacity: 0.85 }}>{photo.filename}</div>
              <button
                className="btn btn-sm"
                style={{ marginTop: 2 }}
                onClick={(e) => {
                  e.stopPropagation();
                  setActiveModal('relink');
                }}
              >
                Relink…
              </button>
            </div>
          ) : transform && photo ? (
            <img
              src={getImageUrl(photo.id, imageTier)}
              alt={photo.filename}
              className="frame-image-layer"
              style={imgCssStyle}
              draggable={false}
            />
          ) : null}

          {dropPreviewId && !frame.locked && (
            <img
              src={getImageUrl(dropPreviewId, 'thumb')}
              alt=""
              aria-hidden="true"
              className="frame-drop-preview"
              draggable={false}
            />
          )}
          {isEditing && settings.showRuleOfThirds && <div className="thirds-grid" />}

          {/* Smart-crop debug overlay: box + eyes, class colours, click pins.
              Shown by the Settings toggle, or forced by Alt+I debug view. */}
          {(settings.smartDebugOverlay || debugView) && photo && frame.image && smartDetections[photo.id] && (() => {
            const det = smartDetections[photo.id];
            const win = currentWindow(frame, doc.canvas, photo);
            const pins = smartPins[photo.id];
            const colours: Record<string, string> = { Subject: '#22c55e', Maybe: '#eab308', Background: '#ef4444' };
            return (
              <div className="smart-debug-overlay" data-smart-reason={frame.image.smartReason ?? ''}>
                {det.faces.map((face, i) => {
                  const cls = pins ? (pins[i] ? 'Subject' : 'Background') : det.classes?.[i] ?? 'Maybe';
                  const left = ((face.bbox.x - win.x) / win.w) * 100;
                  const top = ((face.bbox.y - win.y) / win.h) * 100;
                  return (
                    <button
                      key={i}
                      type="button"
                      className="smart-debug-face"
                      title={`${cls} ${face.conf.toFixed(2)}: click to ${cls === 'Subject' ? 'unpin' : 'pin'}`}
                      style={{
                        left: `${left}%`, top: `${top}%`,
                        width: `${(face.bbox.w / win.w) * 100}%`,
                        height: `${(face.bbox.h / win.h) * 100}%`,
                        borderColor: colours[cls],
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => { e.stopPropagation(); toggleSmartPin(photo.id, i); }}
                    >
                      {face.eyes.map(([ex, ey], j) => (
                        <span key={j} className="smart-debug-eye" style={{
                          left: `${((ex - face.bbox.x) / face.bbox.w) * 100}%`,
                          top: `${((ey - face.bbox.y) / face.bbox.h) * 100}%`,
                          background: colours[cls],
                        }} />
                      ))}
                    </button>
                  );
                })}
                {det.objects.filter((o) => o.conf >= 0.5).map((o, i) => (
                  <div key={`o${i}`} className="smart-debug-object" title={`${o.class} ${o.conf.toFixed(2)}`} style={{
                    left: `${((o.bbox.x - win.x) / win.w) * 100}%`,
                    top: `${((o.bbox.y - win.y) / win.h) * 100}%`,
                    width: `${(o.bbox.w / win.w) * 100}%`,
                    height: `${(o.bbox.h / win.h) * 100}%`,
                  }} />
                ))}
                {frame.image.smartReason && (
                  <span className="smart-debug-reason">{frame.image.smartReason}</span>
                )}
              </div>
            );
          })()}

          {/* Subtle lock badge on locked frames (hidden in Fullscreen preview) */}
          {!fullscreen && frame.locked && !isEditing && (
            <div className="lock-badge frame-lock-badge" data-lock-badge="true" title="Frame locked (press P to unlock)">
              <Lock size={12} />
            </div>
          )}

          {/* Debug view (Alt+I): agent IDs/lock + smart-crop overlay above */}
          {!fullscreen && debugView && (
            <div className="agent-id-overlay" data-agent-id={`f${doc.frames.indexOf(frame) + 1}`} aria-hidden="true">
              <span>{`f${doc.frames.indexOf(frame) + 1}`}</span>
              <span>{photo?.agentId ?? 'empty'}</span>
              {frame.locked && <Lock size={12} className="lock-icon" />}
            </div>
          )}

          {/* Effective DPI warning badge (toggleable in Settings, hidden in Fullscreen preview) */}
          {!fullscreen &&
            settings.showDpiWarnings &&
            transform &&
            dpiStatus !== 'ok' &&
            !isEditing && (
              <div
                className={`frame-dpi-badge ${dpiStatus}`}
                data-dpi-badge={dpiStatus}
                title={`Effective print resolution is ${Math.round(transform.effectiveDpi)} DPI at ${Math.round(
                  transform.frameWidthMm
                )}×${Math.round(transform.frameHeightMm)} mm`}
              >
                <AlertTriangle size={11} />
                {Math.round(transform.effectiveDpi)} DPI
              </div>
            )}

          {!fullscreen && hintKey && (
            <div
              className={`frame-hint-overlay ${frame.locked ? 'locked' : ''}`}
              aria-hidden="true"
            >
              <span className="frame-hint-badge" data-hint-key={hintKey}>
                {hintKey}
              </span>
              <span className="frame-hint-center">
                {frame.locked ? <Lock size={22} className="lock-icon" /> : null}
                {hintKey}
              </span>
            </div>
          )}
        </div>

        {/* Crisp Frame Mode / Image Edit Mode selection ring */}
        {!fullscreen && (isEditing || (isSelected && isMultiSelected)) && (
          squirclePath ? (
            <svg
              className={`frame-selection-svg ${isEditing ? 'editing' : ''}`}
              viewBox={`0 0 ${framePxW} ${framePxH}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <path
                d={squirclePath}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          ) : (
            <div className={`frame-selection-ring ${isEditing ? 'editing' : ''}`} />
          )
        )}
      </div>

      {/* Resize handles (single Frame Mode only, hidden when locked or multi-selected) */}
      {!fullscreen &&
        isSelected &&
        !isMultiSelected &&
        !isEditing &&
        !frame.locked &&
        !isSwapCandidate &&
        HANDLES.map((h) => (
          <div
            key={h}
            className={`resize-handle ${h}`}
            data-resize-handle={h}
            onPointerDown={(e) => {
              e.stopPropagation();
              onStartResize(e, frame, h);
            }}
          />
        ))}

      {/* Quick floating toolbar above single selected frame */}
      {!fullscreen && isSelected && !isMultiSelected && !isSwapCandidate && (
        <div
          className={`frame-quick-bar ${quickBarInside ? 'inside-top' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {isEditing ? (
            <button
              className="fq-btn edit-pill"
              onClick={() => exitImageEdit()}
              title="Exit Image Crop Mode (Esc / Enter)"
            >
              Done Cropping
            </button>
          ) : frame.image && photo && !photo.missing ? (
            <button
              className="fq-btn"
              onClick={() => enterImageEdit(frame.id)}
              title="Pan, zoom & crop inner image (double-click or I)"
            >
              <Crop size={12} />
              Crop
            </button>
          ) : null}

          {frame.image && photo && !photo.missing && (
            <>
              <div className="fq-sep" />
              <button
                className="fq-btn"
                title="Rotate -90° (Shift+R)"
                onClick={() => rotateFrameImage90(frame.id, -90)}
              >
                <RotateCcw size={12} />
              </button>
              <button
                className="fq-btn"
                title="Rotate +90° (R)"
                onClick={() => rotateFrameImage90(frame.id, 90)}
              >
                <RotateCw size={12} />
              </button>
            </>
          )}

          {!isEditing && (
            <>
              <div className="fq-sep" />
              <button
                id="fq-btn-lock"
                className={`fq-btn ${frame.locked ? 'lock-active' : ''}`}
                title={frame.locked ? 'Unlock frame (P)' : 'Lock frame (P)'}
                onClick={() => toggleFrameLock(frame.id)}
              >
                {frame.locked ? <Lock size={12} className="lock-icon" /> : <Unlock size={12} />}
              </button>
              {!frame.locked && (
                <>
                  <button
                    className="fq-btn"
                    onPointerDown={(e) => {
                      if (e.button === 0) {
                        startPointerDrag({ kind: 'swap', id: frame.id, label: 'Swap photo', thumbUrls: frame.image ? [getImageUrl(frame.image.photoId, 'thumb')] : [] }, e.nativeEvent);
                      }
                    }}
                    onClick={() => startSwapMode(frame.id)}
                    title="Swap photo with another frame (click or drag onto target, X)"
                  >
                    <ArrowLeftRight size={12} />
                  </button>
                  <button
                    className="fq-btn"
                    title="Flip frame orientation W ↔ H (W)"
                    onClick={() => flipFrame(frame.id)}
                  >
                    <FlipHorizontal2 size={12} />
                  </button>
                  <button
                    className="fq-btn danger"
                    title="Delete frame (Del)"
                    onClick={() => deleteFrame(frame.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
