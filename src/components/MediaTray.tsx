import React, { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  EyeOff,
  FolderOpen,
  ImageOff,
  Plus,
  RectangleHorizontal,
  RectangleVertical,
  Search,
  Square,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { GroupByMode, OrientationType, PhotoItem, SortByMode } from '@shared/types';
import { getImageUrl, loadSamplePhotosApi, uploadPhotosApi } from '../api/client';
import { useCollage } from '../state/store';
import { consumeDragClickSuppression, startPointerDrag } from '../state/pointerDrag';
import { EASE_OUT, prefersReducedMotion } from '../state/motion';
import {
  buildPhotoIndex,
  filterAndSortPhotos,
  getAvailableYearsFromIndex,
} from '../state/trayFilter';
import {
  TRAY_GROUP_H,
  activeStickyGroupRow,
  buildVirtualTrayLayout,
  sliceVisibleRows,
} from '../state/trayVirtual';

const EMPTY_USAGE: Record<string, number> = {};

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatDayMonth(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  return `${d.getDate()} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()]}`;
}

function formatHoverDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  const date = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${date} · ${time}`;
}

function aspectRatioLabel(w: number, h: number): string {
  if (!w || !h) return '';
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const g = gcd(w, h);
  const rw = w / g; const rh = h / g;
  return rw <= 32 && rh <= 32 ? `${rw}:${rh}` : `${(w / h).toFixed(2)}:1`;
}

function OrientationIcon({ type, size = 13 }: { type: OrientationType; size?: number }) {
  if (type === 'portrait') return <RectangleVertical size={size} aria-label="Portrait" />;
  if (type === 'square') return <Square size={size} aria-label="Square" />;
  return <RectangleHorizontal size={size} aria-label="Landscape" />;
}

function monthKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown Date';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function formatMonthLabel(key: string): string {
  const m = key.match(/^(\d{4})-(\d{2})$/);
  if (!m) return key;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, 1);
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

interface PhotoGroup {
  key: string;
  year?: string;
  label: string;
  photos: PhotoItem[];
}

export interface PhotoCardActions {
  click: (e: React.MouseEvent, photo: PhotoItem) => void;
  pointerDown: (e: React.PointerEvent, photo: PhotoItem, isSelected: boolean) => void;
  doubleClick: (photo: PhotoItem) => void;
  contextMenu: (e: React.MouseEvent, photo: PhotoItem) => void;
}

/** Memoized: tray scroll re-renders the tray, not every mounted card. */
const PhotoCard = React.memo(function PhotoCard({ photo, usedCount, usedOn, isSelected, isFocused, selectionMode, actionsRef }: {
  photo: PhotoItem; usedCount: number; usedOn: string; isSelected: boolean; isFocused: boolean;
  selectionMode: boolean; actionsRef: React.RefObject<PhotoCardActions>;
}) {

const isSpecialFormat =
  photo.format === 'heic' || photo.format === 'heif' || photo.format === 'avif';
const [hoverPos, setHoverPos] = useState<{ left: number; top: number } | null>(null);
const hoverTimer = useRef<number | null>(null);
const clearHover = () => {
  if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
  hoverTimer.current = null;
  setHoverPos(null);
};
useEffect(() => {
  const onScroll = () => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHoverPos(null);
  };
  window.addEventListener('scroll', onScroll, true);
  return () => {
    window.removeEventListener('scroll', onScroll, true);
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
  };
}, []);
return (
  <div
    key={photo.id}
    className={`photo-card ${isSelected ? 'selected' : ''} ${isFocused ? 'tray-focused' : ''}`}
    data-photo-id={photo.id}
    data-filename={photo.filename}
    data-used={usedCount > 0 ? 'true' : 'false'}
    data-selected={isSelected ? 'true' : 'false'}
    onClick={(e) => actionsRef.current.click(e, photo)}
    onPointerDown={(e) => { clearHover(); actionsRef.current.pointerDown(e, photo, isSelected); }}
    onDoubleClick={() => actionsRef.current.doubleClick(photo)}
    onContextMenu={(e) => actionsRef.current.contextMenu(e, photo)}
    aria-label={photo.filename}
    onMouseEnter={(e) => {
      const rect = e.currentTarget.getBoundingClientRect();
      hoverTimer.current = window.setTimeout(() => {
        setHoverPos({
          left: Math.min(rect.right + 10, window.innerWidth - 292),
          top: Math.max(8, Math.min(rect.top, window.innerHeight - 168)),
        });
      }, 350);
    }}
    onMouseLeave={clearHover}
    onWheel={clearHover}
  >
    <div className="photo-thumb-wrap">
      {selectionMode && (
        <span
          className={`photo-select-badge ${isSelected ? 'checked' : 'unchecked'}`}
          aria-label={isSelected ? 'Selected' : 'Not selected'}
        >
          {isSelected && <Check size={11} strokeWidth={3} />}
        </span>
      )}
      {photo.missing ? (
        <div className="photo-missing-box">
          <ImageOff size={18} />
          <span>Missing</span>
        </div>
      ) : (
        <img
          className="photo-thumb"
          src={getImageUrl(photo.id, 'thumb')}
          alt={photo.filename}
          loading="lazy"
              decoding="async"
          draggable={false}
        />
      )}

      {/* Required visual spec: semi-transparent white film + large centered checkmark when selected/used */}
      {usedCount > 0 && !photo.missing && (
        <div className="photo-used-overlay" aria-label={`Used ${usedCount} times`}>
          <div className="photo-used-check">
            <Check size={24} strokeWidth={3} />
            <span className="photo-used-check-count" aria-label={`Used ${usedCount} times`}>{usedCount}</span>
          </div>
        </div>
      )}
      <div className="photo-card-bottom">
        <span className="photo-card-date">
          {formatDayMonth(photo.captureDate)}
          {photo.dateSource !== 'exif' && (
            <span
              className="photo-date-fallback"
              title={
                photo.dateSource === 'filename'
                  ? 'Date inferred from filename (no EXIF date)'
                  : 'Date inferred from file modification time (no EXIF date)'
              }
            >
              <CalendarClock size={10} />
            </span>
          )}
          <OrientationIcon type={photo.orientationType} />
        </span>
        {photo.rating > 0 && (
          <span key={photo.rating} className="photo-stars-pill" title={`${photo.rating} stars`}>
            <Star size={11} fill="currentColor" stroke="none" />
            {photo.rating}
          </span>
        )}
      </div>
    </div>
    {hoverPos && createPortal(
      <div className="photo-hover-card" style={{ left: hoverPos.left, top: hoverPos.top }} role="tooltip">
        <div className="photo-hover-top">
          <span className="photo-hover-date">{formatHoverDate(photo.captureDate)}</span>
          {photo.rating > 0 && (
            <span className="photo-hover-stars" aria-label={`${photo.rating} of 5 stars`}>
              {Array.from({ length: 5 }, (_, i) => (
                <Star key={i} size={13} fill={i < photo.rating ? 'currentColor' : 'none'} strokeWidth={1.8} className={i < photo.rating ? '' : 'off'} />
              ))}
            </span>
          )}
        </div>
        <div className="photo-hover-filename">{photo.filename}</div>
        <div className="photo-hover-meta">
          <span>{photo.width}×{photo.height} ({aspectRatioLabel(photo.width, photo.height)})</span>
          <OrientationIcon type={photo.orientationType} size={14} />
          {isSpecialFormat && <span className="photo-hover-format">{photo.format}</span>}
          {usedCount > 0 && (
            <span className="photo-hover-used">Used{usedOn ? ` · ${usedOn}` : ` ${usedCount}×`}</span>
          )}
        </div>
      </div>,
      document.body,
    )}
  </div>
);
});

export const MediaTray: React.FC = () => {
  const {
    photos,
    pages,
    usageCounts,
    filters,
    updateFilters,
    resetFilters,
    ui,
    updateUi,
    setActiveModal,
    setLibrary,
    loadingLibrary,
    setLoadingLibrary,
    scanProgress,
    scanErrors,
    clearScanErrors,
    reportImportErrors,
    cancelFolderScan,
    pushToast,
    setContextMenu,
    selectedFrameId,
    placePhotoInFrame,
    addFrameWithPhoto,
    searchInputRef,
    selectedPhotoIds,
    photoSelectionMode,
    setSelectedPhotoIds,
    toggleSelectedPhotoId,
    enterPhotoSelectionMode,
    exitPhotoSelectionMode,
    focusedPhotoId,
    setFocusedPhotoId,
    setVisibleTrayPhotoIds,
    setViewportTrayPhotoIds,
    requestDeletePhotos,
    composeFromPhotos,
    activeZone,
    setActiveZone,
    trayAnchorPhotoIdRef,
    trayScrollRequest,
  } = useCollage();

  const [dragOver, setDragOver] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [scanErrorsOpen, setScanErrorsOpen] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const importWrapRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const virtualLayoutRef = useRef<ReturnType<typeof buildVirtualTrayLayout> | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [trayViewport, setTrayViewport] = useState({ width: ui.trayWidth || 300, height: 600 });
  const deferredSearch = useDeferredValue(filters.search);

  useEffect(() => {
    if (scanErrors.length === 0) setScanErrorsOpen(false);
  }, [scanErrors.length]);

  useEffect(() => {
    if (!importMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!importWrapRef.current?.contains(e.target as Node)) setImportMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setImportMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [importMenuOpen]);

  useEffect(() => {
    const el = panelScrollRef.current;
    if (!el) return;
    const update = () => {
      setTrayViewport((prev) => {
        const width = el.clientWidth || ui.trayWidth || 300;
        const height = el.clientHeight || 600;
        if (prev.width === width && prev.height === height) return prev;
        return { width, height };
      });
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ui.trayWidth, ui.leftCollapsed]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const scrollWindowKeyRef = useRef('');
  // Scroll anchor: first photo row at the viewport top + px delta into
  // it. Layout changes (filter, collapse, resize, hide-used placement,
  // scan batches) restore this photo to the same viewport position
  // instead of leaving scrollTop pointing at different content.
  const scrollAnchorRef = useRef<{ photoId: string; delta: number } | null>(null);
  const handlePanelScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = panelScrollRef.current;
      if (!el) return;
      const layout = virtualLayoutRef.current;
      if (!layout) { setScrollTop(el.scrollTop); return; }
      // Rows are absolutely positioned; re-rendering the tray on every
      // scroll frame is waste when the mounted window is unchanged.
      for (const row of layout.rows) {
        if (row.kind === 'row' && row.y + row.height > el.scrollTop) {
          if (row.photos[0]) scrollAnchorRef.current = { photoId: row.photos[0].id, delta: el.scrollTop - row.y };
          break;
        }
      }
      const rows = sliceVisibleRows(layout.rows, el.scrollTop, el.clientHeight, 350);
      const sticky = activeStickyGroupRow(layout.rows, el.scrollTop);
      const key = `${rows[0]?.key ?? ''}|${rows[rows.length - 1]?.key ?? ''}|${sticky?.key ?? ''}`;
      if (key === scrollWindowKeyRef.current) return;
      scrollWindowKeyRef.current = key;
      setScrollTop(el.scrollTop);
    });
  };

  const photoIndex = useMemo(() => buildPhotoIndex(photos), [photos]);

  const availableYears = useMemo(
    () => getAvailableYearsFromIndex(photoIndex),
    [photoIndex]
  );

  const activeAdvancedFilterCount = useMemo(() => {
    let c = 0;
    if (filters.orientation !== 'all') c++;
    if (filters.minRating > 0) c++;
    if (filters.year !== 'all') c++;
    if (filters.month !== 'all') c++;
    if (filters.aspect !== 'all') c++;
    if (filters.dateFrom) c++;
    if (filters.dateTo) c++;
    if (filters.usageFilter !== 'all') c++;
    return c;
  }, [filters]);

  const usageFilterActive = filters.hideUsed || filters.usageFilter !== 'all';
  const effectiveUsage = usageFilterActive ? usageCounts : EMPTY_USAGE;

  const filteredPhotos = useMemo(
    () => filterAndSortPhotos(photoIndex, filters, deferredSearch, effectiveUsage),
    [photoIndex, filters, deferredSearch, effectiveUsage]
  );

  const groups = useMemo<PhotoGroup[]>(() => {
    if (filters.groupBy === 'none') {
      return [{ key: 'all', label: `All Photos`, photos: filteredPhotos }];
    }

    const map = new Map<string, PhotoItem[]>();
    for (const p of filteredPhotos) {
      let key: string;
      if (filters.groupBy === 'folder') {
        key = p.subfolder || 'Root Folder';
      } else {
        key = monthKey(p.captureDate);
      }
      const arr = map.get(key);
      if (arr) arr.push(p);
      else map.set(key, [p]);
    }

    const keys = Array.from(map.keys()).sort((a, b) =>
      filters.groupBy === 'folder' ? a.localeCompare(b) : b.localeCompare(a)
    );

    return keys.map((key) => ({
      key,
      year:
        filters.groupBy === 'year-month' && /^\d{4}/.test(key)
          ? key.slice(0, 4)
          : undefined,
      label: filters.groupBy === 'folder' ? key : formatMonthLabel(key),
      photos: map.get(key)!,
    }));
  }, [filteredPhotos, filters.groupBy]);

  const visiblePhotos = useMemo(() => {
    const out: PhotoItem[] = [];
    for (const grp of groups) {
      if (!collapsedGroups[grp.key]) {
        for (const p of grp.photos) out.push(p);
      }
    }
    return out;
  }, [groups, collapsedGroups]);

  const virtualize = filteredPhotos.length > 80;

  const virtualLayout = useMemo(() => {
    if (!virtualize) return null;
    return buildVirtualTrayLayout(
      groups.map((grp) => ({
        key: grp.key,
        year: grp.year,
        label: grp.label,
        photos: grp.photos,
        collapsed: Boolean(collapsedGroups[grp.key]),
      })),
      trayViewport.width,
      filters.groupBy !== 'none'
    );
  }, [virtualize, groups, collapsedGroups, trayViewport.width, filters.groupBy]);

  const maxScrollTop = virtualLayout ? Math.max(0, virtualLayout.totalHeight - trayViewport.height) : 0;
  const effectiveScrollTop = Math.min(scrollTop, maxScrollTop);

  // Anchor restore on layout change. No clamp write: the browser
  // already clamps scrollTop when content shrinks; writing it here
  // yanked the tray whenever maxScrollTop shrank (filter, taller
  // viewport, collapse). If the anchor photo is gone, scrollTop px
  // stays exactly where the user left it.
  useLayoutEffect(() => {
    const el = panelScrollRef.current;
    if (!el || !virtualLayout) return;
    scrollWindowKeyRef.current = '';
    const anchor = scrollAnchorRef.current;
    if (anchor && el.scrollTop > 0) {
      const offset = virtualLayout.photoOffsets.get(anchor.photoId);
      if (offset !== undefined) {
        const desired = Math.max(0, Math.min(offset + anchor.delta, maxScrollTop));
        if (Math.abs(desired - el.scrollTop) > 1) el.scrollTop = desired;
      }
    }
    setScrollTop(el.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualLayout]);

  const virtualRows = useMemo(() => {
    if (!virtualLayout) return [];
    return sliceVisibleRows(virtualLayout.rows, effectiveScrollTop, trayViewport.height, 350);
  }, [virtualLayout, effectiveScrollTop, trayViewport.height]);

  const stickyGroup = useMemo(() => {
    if (!virtualLayout || filters.groupBy === 'none') return null;
    return activeStickyGroupRow(virtualLayout.rows, effectiveScrollTop);
  }, [virtualLayout, filters.groupBy, effectiveScrollTop]);

  useEffect(() => {
    setVisibleTrayPhotoIds(visiblePhotos.map((p) => p.id));
  }, [visiblePhotos, setVisibleTrayPhotoIds]);

  // Viewport window for adhoc smart scope: virtual rows in/near the
  // scroll viewport (350px overscan), or every rendered card when not
  // virtualizing (<=80 photos). Deliberately separate from
  // visiblePhotos (all filtered), which drives keyboard nav.
  useEffect(() => {
    const ids: string[] = [];
    if (!virtualize) {
      for (const p of visiblePhotos) ids.push(p.id);
    } else {
      for (const row of virtualRows) {
        if (row.kind === 'row') for (const p of row.photos) ids.push(p.id);
      }
    }
    // Store identity-guards and keeps ids in a ref: no app re-render.
    setViewportTrayPhotoIds(ids);
  }, [virtualize, virtualRows, visiblePhotos, setViewportTrayPhotoIds]);

  // Tray filter FLIP: visible cards glide to their new grid slots instead
  // of reshuffling instantly. Capped to ~60 cards, transform-only.
  const prevCardRectsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const visibleKey = virtualize ? '' : visiblePhotos.map((p) => p.id).join(',');
  useLayoutEffect(() => {
    if (virtualize) {
      prevCardRectsRef.current = new Map();
      return;
    }
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>('#media-tray-panel .photo-card[data-photo-id]')
    ).slice(0, 60);
    const prev = prevCardRectsRef.current;
    const next = new Map<string, { x: number; y: number }>();
    for (const el of cards) {
      const r = el.getBoundingClientRect();
      next.set(el.dataset.photoId!, { x: r.left, y: r.top });
    }
    prevCardRectsRef.current = next;
    if (prev.size === 0 || prefersReducedMotion()) return;
    for (const el of cards) {
      const from = prev.get(el.dataset.photoId!);
      const to = next.get(el.dataset.photoId!);
      if (!from || !to) continue;
      const dx = from.x - to.x;
      const dy = from.y - to.y;
      if (Math.hypot(dx, dy) < 4) continue;
      el.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
        { duration: 200, easing: EASE_OUT }
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleKey, virtualize]);

  const selectedPhotoSet = useMemo(() => new Set(selectedPhotoIds), [selectedPhotoIds]);

  const handlePhotoClick = (e: React.MouseEvent, photo: PhotoItem) => {
    if (consumeDragClickSuppression()) return;
    setFocusedPhotoId(photo.id);
    const orderedIds = visiblePhotos.map((p) => p.id);
    if (e.shiftKey && trayAnchorPhotoIdRef.current) {
      const a = orderedIds.indexOf(trayAnchorPhotoIdRef.current);
      const b = orderedIds.indexOf(photo.id);
      if (a !== -1 && b !== -1) {
        const range = orderedIds.slice(Math.min(a, b), Math.max(a, b) + 1);
        setSelectedPhotoIds(
          e.ctrlKey || e.metaKey ? Array.from(new Set([...selectedPhotoIds, ...range])) : range
        );
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      trayAnchorPhotoIdRef.current = photo.id;
      toggleSelectedPhotoId(photo.id);
      return;
    }
    trayAnchorPhotoIdRef.current = photo.id;
    if (photoSelectionMode === 'explicit') {
      toggleSelectedPhotoId(photo.id);
    } else if (photoSelectionMode === 'auto') {
      // Plain click leaves multi-selection: highlight only.
      exitPhotoSelectionMode();
    }
    // mode 'none': highlight only, never start the selection interface.
  };

  const handleImportFiles = async (files: FileList | File[]) => {
    if (!files || files.length === 0) return;
    setLoadingLibrary(true);
    try {
      const res = await uploadPhotosApi(files);
      if (res.photos.length > 0) {
        setLibrary(res.photos, undefined, true);
        pushToast(`Imported ${res.photos.length} photo${res.photos.length === 1 ? '' : 's'}`, 'success');
      }
      if (res.errors.length > 0) {
        reportImportErrors(res.errors);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
    } finally {
      setLoadingLibrary(false);
    }
  };

  const handleLoadSamples = async () => {
    setLoadingLibrary(true);
    try {
      const res = await loadSamplePhotosApi();
      setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], false);
      pushToast(`Loaded ${res.photos.length} sample photos`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to load samples', 'error');
    } finally {
      setLoadingLibrary(false);
    }
  };

  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleImportFiles(e.dataTransfer.files);
    }
  };

  virtualLayoutRef.current = virtualLayout;
  // HARD INVARIANT: tray scrollTop changes only on user scroll or an
  // explicit keyboard-nav request (hjkl/arrows) to an offscreen item.
  // Focus/zone/selection/placement changes never scroll — clicking the
  // tray, dragging its scrollbar, or placing a photo used to yank it
  // back to the stale focused photo via this effect.
  useEffect(() => {
    if (!trayScrollRequest) return;
    const { photoId } = trayScrollRequest;
    const layout = virtualLayoutRef.current;
    const el = panelScrollRef.current;
    if (layout && el) {
      const offset = layout.photoOffsets.get(photoId);
      if (offset === undefined) return;
      const row = layout.rows.find((r) => r.kind === 'row' && r.y === offset);
      const rowH = row?.height ?? 180;
      const headerPad = filters.groupBy !== 'none' ? TRAY_GROUP_H + 8 : 8;
      if (offset < el.scrollTop + headerPad) {
        el.scrollTop = Math.max(0, offset - headerPad);
      } else if (offset + rowH > el.scrollTop + el.clientHeight) {
        el.scrollTop = Math.max(0, offset + rowH - el.clientHeight);
      } else {
        return; // already visible: do not move
      }
      scrollWindowKeyRef.current = '';
      setScrollTop(el.scrollTop);
      return;
    }
    document.querySelector(`[data-photo-id="${photoId}"]`)?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trayScrollRequest]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const cardActionsRef = useRef<PhotoCardActions>(null as unknown as PhotoCardActions);
  cardActionsRef.current = {
    click: handlePhotoClick,
    pointerDown: (e, photo, isSelected) => {
      if (e.button === 0 && !photo.missing && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (isSelected && selectedPhotoIds.length > 1) {
          const validIds = selectedPhotoIds.filter((id) => photos.some((p) => p.id === id && !p.missing));
          if (validIds.length > 1) {
            startPointerDrag({ kind: 'photos', id: validIds[0], ids: validIds, label: `${validIds.length} photos`, thumbUrls: validIds.slice(0, 3).map((id) => getImageUrl(id, 'thumb')) }, e.nativeEvent);
            return;
          }
        }
        startPointerDrag({ kind: 'photo', id: photo.id, label: photo.filename, thumbUrls: [getImageUrl(photo.id, 'thumb')] }, e.nativeEvent);
      }
    },
    doubleClick: (photo) => {
      if (photo.missing) return;
      if (selectedFrameId) placePhotoInFrame(selectedFrameId, photo.id);
      else addFrameWithPhoto(photo.id);
    },
    contextMenu: (e, photo) => {
      e.preventDefault();
      if (!selectedPhotoSet.has(photo.id)) {
        trayAnchorPhotoIdRef.current = photo.id;
        setFocusedPhotoId(photo.id);
      }
      setContextMenu({ kind: 'photo', x: e.clientX, y: e.clientY, photoId: photo.id });
    },
  };
  const usedOnByPhoto = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const pg of pages) {
      for (const frame of pg.document.frames) {
        const pid = frame.image?.photoId;
        if (!pid) continue;
        const names = map.get(pid) ?? [];
        if (!names.includes(pg.name)) names.push(pg.name);
        map.set(pid, names);
      }
    }
    return map;
  }, [pages]);

  const renderPhotoCard = (photo: PhotoItem) => (
    <PhotoCard
      key={photo.id}
      photo={photo}
      usedCount={usageCounts[photo.id] || 0}
      usedOn={(usedOnByPhoto.get(photo.id) ?? []).join(', ')}
      isSelected={photoSelectionMode !== 'none' && selectedPhotoSet.has(photo.id)}
      isFocused={activeZone === 'tray' && focusedPhotoId === photo.id}
      selectionMode={photoSelectionMode !== 'none'}
      actionsRef={cardActionsRef}
    />
  );

  let lastYearRendered = '';

  return (
    <aside
      id="media-tray-panel"
      className={`media-panel ${ui.leftCollapsed ? 'collapsed' : ''} ${dragOver ? 'drag-over' : ''} ${activeZone === 'tray' ? 'zone-active tray-keyboard-focus' : ''}`}
      style={{ '--tray-width': `${ui.trayWidth}px` } as React.CSSProperties}
      onPointerDown={() => setActiveZone('tray')}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setDragOver(false);
        }
      }}
      onDrop={onDropFiles}
      aria-label="Media Tray"
    >
      <div className="panel-header">
        <div className="tray-search-row">
          <div className="tray-import-wrap" ref={importWrapRef}>
            <button
              id="btn-import"
              className="btn btn-sm tray-import-btn"
              aria-haspopup="menu"
              aria-expanded={importMenuOpen}
              onClick={() => setImportMenuOpen((open) => !open)}
            >
              <Plus size={13} />
              Import
              <ChevronDown size={12} />
            </button>
            {importMenuOpen && (
              <div className="tray-import-menu" role="menu">
                <button
                  id="btn-import-folder"
                  className="ctx-item"
                  role="menuitem"
                  onClick={() => {
                    setImportMenuOpen(false);
                    setActiveModal('folder');
                  }}
                >
                  <span className="ctx-left">
                    <FolderOpen size={13} />
                    Import folder…
                  </span>
                </button>
                <button
                  id="btn-import-files"
                  className="ctx-item"
                  role="menuitem"
                  title="Import image files (JPG, PNG, WebP, TIFF, HEIC, AVIF)"
                  onClick={() => {
                    setImportMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                >
                  <span className="ctx-left">
                    <Upload size={13} />
                    Import files…
                  </span>
                </button>
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".jpg,.jpeg,.png,.webp,.tif,.tiff,.heic,.heif,.avif,image/*"
              hidden
              onChange={(e) => {
                if (e.target.files) void handleImportFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>

          <div className="input-with-icon tray-search">
            <Search size={13} />
            <input
              id="media-search-input"
              ref={searchInputRef}
              className="input"
              placeholder="Search photos, folders, months..."
              value={filters.search}
              onChange={(e) => updateFilters({ search: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  e.currentTarget.blur();
                  setActiveZone('tray');
                }
              }}
            />
            {filters.search && (
              <button
                className="input-clear-btn"
                title="Clear search"
                onClick={() => updateFilters({ search: '' })}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>

        <div className="tray-controls-row">
          <select
            id="media-groupby-select"
            className="select"
            aria-label="Group photos by"
            value={filters.groupBy}
            onChange={(e) => updateFilters({ groupBy: e.target.value as GroupByMode })}
          >
            <option value="month">Group: Month</option>
            <option value="year-month">Group: Year → Month</option>
            <option value="folder">Group: Folder</option>
            <option value="none">Group: Flat</option>
          </select>
          <select
            id="media-sortby-select"
            className="select"
            aria-label="Sort photos by"
            value={filters.sortBy}
            onChange={(e) => updateFilters({ sortBy: e.target.value as SortByMode })}
          >
            <option value="rating-desc">Sort: Stars ↓</option>
            <option value="date-desc">Sort: Newest</option>
            <option value="date-asc">Sort: Oldest</option>
            <option value="filename">Sort: Name</option>
            <option value="aspect">Sort: Ratio</option>
          </select>
        </div>

        <div className="tray-filter-bar">
          <button
            id="btn-hide-used"
            className={`btn btn-sm ${filters.hideUsed ? 'active' : ''}`}
            title="Hide photos already placed on the canvas (U)"
            onClick={() => updateFilters({ hideUsed: !filters.hideUsed })}
          >
            <EyeOff size={12} />
            Hide used
          </button>

          <button
            id="btn-toggle-filters"
            className={`btn btn-sm ${ui.filterDrawerOpen || activeAdvancedFilterCount > 0 ? 'active' : ''}`}
            onClick={() => updateUi({ filterDrawerOpen: !ui.filterDrawerOpen })}
          >
            <SlidersHorizontal size={12} />
            Filters{activeAdvancedFilterCount > 0 ? ` (${activeAdvancedFilterCount})` : ''}
            {ui.filterDrawerOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>

          {photos.length > 0 && (
            <span
              id="tray-photo-count"
              className="mono"
              style={{
                marginLeft: 'auto',
                whiteSpace: 'nowrap',
                flexShrink: 1,
                display: 'inline-flex',
                alignItems: 'center',
                height: 'var(--control-h)',
                lineHeight: 1,
                transform: 'translateY(1px)',
                fontSize: 'var(--text-micro)',
                color: filteredPhotos.length < photos.length ? 'var(--text-primary)' : 'var(--text-muted)',
                fontWeight: filteredPhotos.length < photos.length ? 600 : 400,
              }}
              title={
                filteredPhotos.length < photos.length
                  ? `${filteredPhotos.length} of ${photos.length} photos shown, the rest are hidden by filters`
                  : `${photos.length} photos in the tray`
              }
            >
              {filteredPhotos.length < photos.length
                ? `${filteredPhotos.length} of ${photos.length}`
                : `${photos.length}`}
            </span>
          )}

          {photoSelectionMode === 'none' && photos.length > 0 && (
            <button
              id="btn-tray-select-mode"
              className="btn btn-sm btn-ghost"
              style={{ padding: '0 7px', fontSize: 'var(--text-label)' }}
              title="Select multiple photos for batch actions"
              onClick={enterPhotoSelectionMode}
            >
              Select
            </button>
          )}
        </div>
      </div>

      {scanProgress !== null && (
        <div id="tray-scan-banner" className="tray-scan-banner" role="status" aria-live="polite">
          <div className="tray-scan-banner-top">
            <span className="tray-scan-banner-text" title={scanProgress.currentFile || undefined}>
              {scanProgress.phase === 'discovering'
                ? `Finding photos (${scanProgress.discovered})…`
                : scanProgress.total > 0
                  ? `Scanning ${scanProgress.processed} / ${scanProgress.total}${scanProgress.currentFile ? ` · ${scanProgress.currentFile}` : ''}`
                  : `Scanning ${scanProgress.processed}${scanProgress.currentFile ? ` · ${scanProgress.currentFile}` : ''}`}
            </span>
            <button
              id="btn-cancel-scan"
              className="btn btn-sm btn-ghost"
              style={{ padding: '0 7px', fontSize: 'var(--text-label)' }}
              disabled={scanProgress.cancelled}
              onClick={cancelFolderScan}
            >
              {scanProgress.cancelled ? 'Stopping…' : 'Cancel'}
            </button>
          </div>
          <div className="tray-scan-progress-track">
            <div
              className={`tray-scan-progress-fill ${scanProgress.phase === 'discovering' || scanProgress.total === 0 ? 'indeterminate' : ''}`}
              style={
                scanProgress.phase !== 'discovering' && scanProgress.total > 0
                  ? { width: `${Math.min(100, Math.round((scanProgress.processed / scanProgress.total) * 100))}%` }
                  : undefined
              }
            />
          </div>
        </div>
      )}

      {scanErrors.length > 0 && (
        <div id="tray-error-pill" className="tray-error-pill" role="alert">
          <div className="tray-error-pill-bar">
            <button
              id="btn-toggle-scan-errors"
              type="button"
              className="tray-error-pill-toggle"
              aria-expanded={scanErrorsOpen}
              onClick={() => setScanErrorsOpen((v) => !v)}
            >
              {scanErrorsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>
                {scanErrors.length} file{scanErrors.length === 1 ? '' : 's'} not imported · Details
              </span>
            </button>
            <button
              id="btn-dismiss-scan-errors"
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="Dismiss not-imported files warning"
              onClick={() => {
                setScanErrorsOpen(false);
                clearScanErrors();
              }}
            >
              <X size={12} />
            </button>
          </div>
          {scanErrorsOpen && (
            <div className="tray-error-list mono">
              {scanErrors.map((err, i) => (
                <div key={`${err.file}-${i}`} className="tray-error-item">
                  {err.file}: {err.error}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {ui.filterDrawerOpen && (
        <div id="media-filter-drawer" className="filter-drawer">
          <div className="filter-field">
            <span className="filter-label">Orientation</span>
            <div className="chip-row">
              {(['all', 'landscape', 'portrait', 'square'] as const).map((o) => (
                <button
                  key={o}
                  id={`filter-orient-${o}`}
                  className={`chip ${filters.orientation === o ? 'active' : ''}`}
                  onClick={() => updateFilters({ orientation: o as 'all' | OrientationType })}
                >
                  {o === 'all' ? 'All' : o[0].toUpperCase() + o.slice(1)}
                </button>
              ))}
            </div>
          </div>

          <div className="filter-field">
            <span className="filter-label">Aspect ratio (measured)</span>
            <div className="chip-row">
              {(['all', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '1:1', 'other'] as const).map((a) => (
                <button
                  key={a}
                  id={`filter-aspect-${a.replace(':', '-')}`}
                  className={`chip ${filters.aspect === a ? 'active' : ''}`}
                  onClick={() => updateFilters({ aspect: a })}
                >
                  {a === 'all' ? 'All' : a === 'other' ? 'Other' : a}
                </button>
              ))}
            </div>
          </div>

          <div className="filter-field">
            <span className="filter-label">
              <span>Minimum rating</span>
              <span className="mono">{filters.minRating === 0 ? 'Any' : `≥ ${filters.minRating}★`}</span>
            </span>
            <input
              id="filter-min-rating"
              className="range"
              type="range"
              min={0}
              max={5}
              step={1}
              value={filters.minRating}
              onChange={(e) => updateFilters({ minRating: Number(e.target.value) })}
            />
          </div>

          <div className="filter-field">
            <span className="filter-label">Usage</span>
            <div className="chip-row">
              {(
                [
                  ['all', 'All'],
                  ['unused', 'Unused'],
                  ['used', 'Used'],
                ] as const
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  className={`chip ${filters.usageFilter === val ? 'active' : ''}`}
                  onClick={() => updateFilters({ usageFilter: val })}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="field-grid-2">
            <div className="filter-field">
              <span className="filter-label">Year</span>
              <select
                id="filter-year-select"
                className="select"
                style={{ fontSize: 'var(--text-label)' }}
                value={filters.year}
                onChange={(e) => updateFilters({ year: e.target.value })}
              >
                <option value="all">All years</option>
                {availableYears.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-field">
              <span className="filter-label">Month</span>
              <select
                id="filter-month-select"
                className="select"
                style={{ fontSize: 'var(--text-label)' }}
                value={filters.month}
                onChange={(e) => updateFilters({ month: e.target.value })}
              >
                <option value="all">All months</option>
                {Array.from({ length: 12 }, (_, i) => (
                  <option key={i + 1} value={String(i + 1)}>
                    {new Date(2026, i, 1).toLocaleDateString(undefined, { month: 'long' })}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="field-grid-2">
            <div className="filter-field">
              <span className="filter-label">From</span>
              <input
                type="date"
                className="input"
                style={{ fontSize: 'var(--text-label)' }}
                value={filters.dateFrom}
                onChange={(e) => updateFilters({ dateFrom: e.target.value })}
              />
            </div>
            <div className="filter-field">
              <span className="filter-label">To</span>
              <input
                type="date"
                className="input"
                style={{ fontSize: 'var(--text-label)' }}
                value={filters.dateTo}
                onChange={(e) => updateFilters({ dateTo: e.target.value })}
              />
            </div>
          </div>

          <button
            id="btn-reset-filters"
            className="btn btn-sm btn-ghost btn-full"
            onClick={resetFilters}
          >
            Reset filters
          </button>
        </div>
      )}

      {photoSelectionMode !== 'none' && (
        <div id="tray-selection-bar" className="tray-selection-bar">
          <span className="tray-selection-bar-count">
            {selectedPhotoIds.length} selected
          </span>
          <button
            id="btn-tray-auto-arrange"
            className="btn btn-sm btn-primary"
            style={{ padding: '0 7px', fontSize: 'var(--text-label)' }}
            title="Auto-arrange selected photos into a draft layout"
            disabled={selectedPhotoIds.length === 0}
            onClick={() => {
              const valid = selectedPhotoIds.filter((id) =>
                photos.some((p) => p.id === id && !p.missing)
              );
              if (valid.length > 0) composeFromPhotos(valid);
            }}
          >
            <Sparkles size={11} />
            Auto-Arrange
          </button>
          <button
            id="btn-tray-remove-selected"
            className="btn btn-sm btn-danger"
            style={{ padding: '0 7px', fontSize: 'var(--text-label)' }}
            title="Remove selected photos from library (Del)"
            disabled={selectedPhotoIds.length === 0}
            onClick={() => requestDeletePhotos(selectedPhotoIds)}
          >
            <Trash2 size={11} />
            Remove
          </button>
          <button
            id="btn-tray-clear-selection"
            className="btn btn-sm btn-ghost"
            style={{ padding: '0 7px', fontSize: 'var(--text-label)' }}
            title="Leave selection mode (Esc)"
            onClick={exitPhotoSelectionMode}
          >
            Done
          </button>
        </div>
      )}

      <div ref={panelScrollRef} className="panel-scroll" onScroll={handlePanelScroll}>
        {loadingLibrary && photos.length === 0 && !scanProgress ? (
          <div className="tray-drop-hint">
            <span>Scanning photos & metadata…</span>
          </div>
        ) : photos.length === 0 ? (
          <div className={`tray-drop-hint ${dragOver ? 'drag-over' : ''}`}>
            <Upload size={20} />
            <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>
              Drop photos here or open a folder
            </div>
            <div style={{ fontSize: 'var(--text-label)' }}>Supports JPG, PNG, WebP, TIFF, HEIC, and AVIF</div>
            <button className="btn btn-sm btn-primary" onClick={() => void handleLoadSamples()}>
              Load Sample Library
            </button>
          </div>
        ) : filteredPhotos.length === 0 ? (
          <div className="tray-drop-hint">
            <span>No photos match current filters.</span>
            <button className="btn btn-sm" onClick={resetFilters}>
              Clear filters
            </button>
          </div>
        ) : virtualLayout ? (
          <>
            {stickyGroup && (
              <div
                className="tray-group-header tray-virtual-sticky"
                style={{ height: TRAY_GROUP_H, marginBottom: -TRAY_GROUP_H }}
                onClick={() => toggleGroup(stickyGroup.groupKey)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  {stickyGroup.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  {stickyGroup.label}
                </span>
                <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 'var(--text-micro)' }}>
                  {stickyGroup.count}
                </span>
              </div>
            )}
            <div className="tray-virtual-root" style={{ height: virtualLayout.totalHeight }}>
              {virtualRows.map((row) => {
                if (row.kind === 'year') {
                  return (
                    <div
                      key={row.key}
                      className="tray-year-label tray-virtual-row"
                      style={{ top: row.y, height: row.height }}
                    >
                      {row.year}
                    </div>
                  );
                }
                if (row.kind === 'group') {
                  return (
                    <div
                      key={row.key}
                      className="tray-group-header tray-virtual-row"
                      style={{ top: row.y, height: row.height, position: 'absolute' }}
                      onClick={() => toggleGroup(row.groupKey)}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        {row.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        {row.label}
                      </span>
                      <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 'var(--text-micro)' }}>
                        {row.count}
                      </span>
                    </div>
                  );
                }
                return (
                  <div
                    key={row.key}
                    className="tray-virtual-row tray-virtual-grid"
                    style={{
                      top: row.y,
                      height: row.height,
                      gridTemplateColumns: `repeat(${virtualLayout.cols}, minmax(0, 1fr))`,
                    }}
                  >
                    {row.photos.map(renderPhotoCard)}
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          groups.map((grp) => {
            const showYear = Boolean(grp.year && grp.year !== lastYearRendered);
            if (grp.year) lastYearRendered = grp.year;
            const isCollapsed = Boolean(collapsedGroups[grp.key]);
            return (
              <div key={grp.key} className="tray-group">
                {showYear && <div className="tray-year-label">{grp.year}</div>}
                {filters.groupBy !== 'none' && (
                  <div className="tray-group-header" onClick={() => toggleGroup(grp.key)}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      {grp.label}
                    </span>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 'var(--text-micro)' }}>
                      {grp.photos.length}
                    </span>
                  </div>
                )}
                {!isCollapsed && (
                  <div className="tray-grid">
                    {grp.photos.map(renderPhotoCard)}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
