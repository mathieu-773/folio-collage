import React, { useEffect } from 'react';
import { ChevronLeft, ChevronRight, Star, X } from 'lucide-react';
import { getImageUrl } from '../api/client';
import { useCollage } from '../state/store';

/**
 * Tray quick-look: Space on the highlighted tray photo opens a fullscreen
 * preview (macOS Quick Look / Nautilus Sushi style). Space/Esc or click
 * closes; Left/Right step through tray order. Preview only — selection
 * is never changed. Keyboard handling lives in useKeyboardShortcuts.
 */
export const TrayQuickLook: React.FC = () => {
  const {
    quickLookPhotoId,
    setQuickLookPhotoId,
    setFocusedPhotoId,
    trayAnchorPhotoIdRef,
    photosById,
    visibleTrayPhotoIds,
  } = useCollage();

  const photo = quickLookPhotoId ? photosById[quickLookPhotoId] : undefined;
  const idx = quickLookPhotoId ? visibleTrayPhotoIds.indexOf(quickLookPhotoId) : -1;

  // Preload neighbours so arrow-stepping feels instant.
  useEffect(() => {
    if (idx === -1) return;
    for (const n of [idx - 1, idx + 1]) {
      const id = visibleTrayPhotoIds[n];
      if (id) {
        const img = new Image();
        img.src = getImageUrl(id, 'preview');
      }
    }
  }, [idx, visibleTrayPhotoIds]);

  if (!quickLookPhotoId || !photo) return null;

  const step = (delta: number) => {
    if (idx === -1) return;
    const nextId =
      visibleTrayPhotoIds[Math.max(0, Math.min(visibleTrayPhotoIds.length - 1, idx + delta))];
    setQuickLookPhotoId(nextId);
    setFocusedPhotoId(nextId);
    trayAnchorPhotoIdRef.current = nextId;
  };

  const date = photo.captureDate
    ? new Date(photo.captureDate).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : null;
  // Native pixels have no DPI until placed; show the print size they
  // cover at the project's 300 DPI reference instead.
  const printMm = (px: number) => Math.round((px / 300) * 25.4);

  return (
    <div
      className="quick-look"
      role="dialog"
      aria-label={`Preview ${photo.filename}`}
      onClick={() => setQuickLookPhotoId(null)}
    >
      <img
        className="quick-look-img"
        src={getImageUrl(photo.id, 'preview')}
        alt={photo.filename}
        draggable={false}
        onClick={(e) => e.stopPropagation()}
      />
      <button
        className="quick-look-btn quick-look-close"
        title="Close (Space / Esc)"
        onClick={() => setQuickLookPhotoId(null)}
      >
        <X size={16} />
      </button>
      {idx > 0 && (
        <button
          className="quick-look-btn quick-look-prev"
          title="Previous (Left)"
          onClick={(e) => {
            e.stopPropagation();
            step(-1);
          }}
        >
          <ChevronLeft size={20} />
        </button>
      )}
      {idx !== -1 && idx < visibleTrayPhotoIds.length - 1 && (
        <button
          className="quick-look-btn quick-look-next"
          title="Next (Right)"
          onClick={(e) => {
            e.stopPropagation();
            step(1);
          }}
        >
          <ChevronRight size={20} />
        </button>
      )}
      <div className="quick-look-meta" onClick={(e) => e.stopPropagation()}>
        <span className="quick-look-name">{photo.filename}</span>
        {date && <span>{date}</span>}
        {photo.rating > 0 && (
          <span className="quick-look-stars" title={`${photo.rating} stars`}>
            <Star size={11} fill="currentColor" />
            {photo.rating}
          </span>
        )}
        <span>
          {photo.width}×{photo.height} · {printMm(photo.width)}×{printMm(photo.height)} mm @
          300 DPI
        </span>
        {idx !== -1 && (
          <span>
            {idx + 1} / {visibleTrayPhotoIds.length}
          </span>
        )}
      </div>
    </div>
  );
};
