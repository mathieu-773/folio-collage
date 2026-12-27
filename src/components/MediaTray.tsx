import React, { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  EyeOff,
  FolderOpen,
  ImageOff,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { fuzzyMatch } from '@shared/fuzzy';
import type { GroupByMode, OrientationType, PhotoItem, SortByMode } from '@shared/types';
import { getImageUrl, loadSamplePhotosApi, uploadPhotosApi } from '../api/client';
import { useCollage } from '../state/store';
import { consumeDragClickSuppression, startPointerDrag } from '../state/pointerDrag';
import { EASE_OUT, prefersReducedMotion } from '../state/motion';
import {
  TRAY_GROUP_H,
  activeStickyGroupRow,
  buildVirtualTrayLayout,
  sliceVisibleRows,
} from '../state/trayVirtual';

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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

export const MediaTray: React.FC = () => {
  const {
    photos,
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
  } = useCollage();

  const [dragOver, setDragOver] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [scanErrorsOpen, setScanErrorsOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [trayViewport, setTrayViewport] = useState({ width: ui.trayWidth || 300, height: 600 });
  const deferredSearch = useDeferredValue(filters.search);

  useEffect(() => {
    if (scanErrors.length === 0) setScanErrorsOpen(false);
  }, [scanErrors.length]);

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

  const handlePanelScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(panelScrollRef.current?.scrollTop ?? 0);
    });
  };

  const availableYears = useMemo(() => {
    const yrs = new Set<string>();
    for (const p of photos) {
      const y = new Date(p.captureDate).getFullYear();
      if (Number.isFinite(y)) yrs.add(String(y));
    }
    return Array.from(yrs).sort((a, b) => Number(b) - Number(a));
  }, [photos]);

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

  const filteredPhotos = useMemo(() => {
    const q = deferredSearch.trim();
    const list: Array<{ photo: PhotoItem; score: number }> = [];
    for (const p of photos) {
      const used = usageCounts[p.id] || 0;
      if (filters.hideUsed && used > 0) continue;
      if (filters.usageFilter === 'unused' && used > 0) continue;
      if (filters.usageFilter === 'used' && used === 0) continue;
      if (filters.orientation !== 'all' && p.orientationType !== filters.orientation) continue;
      if (p.rating < filters.minRating) continue;

      const d = new Date(p.captureDate);
      const validDate = !Number.isNaN(d.getTime());
      const yStr = validDate ? String(d.getFullYear()) : '';
      if (filters.year !== 'all' && yStr !== filters.year) continue;
      if (filters.month !== 'all' && (!validDate || String(d.getMonth() + 1) !== filters.month)) continue;
      if (filters.aspect !== 'all') {
        // Measured from actual pixel dimensions; ~6% tolerance so
        // lightly trimmed photos still count as their ratio.
        const r = p.width / Math.max(1, p.height);
        const targets: Record<string, number> = {
          '4:3': 4 / 3,
          '3:4': 3 / 4,
          '3:2': 3 / 2,
          '2:3': 2 / 3,
          '16:9': 16 / 9,
          '9:16': 9 / 16,
          '1:1': 1,
        };
        const near = Object.values(targets).some((t) => Math.abs(Math.log(r / t)) < 0.06);
        if (filters.aspect === 'other') {
          if (near) continue;
        } else if (
          !(filters.aspect in targets) ||
          Math.abs(Math.log(r / targets[filters.aspect])) >= 0.06
        ) {
          continue;
        }
      }
      if (filters.dateFrom) {
        const dayStr = formatShortDate(p.captureDate);
        if (dayStr < filters.dateFrom) continue;
      }
      if (filters.dateTo) {
        const dayStr = formatShortDate(p.captureDate);
        if (dayStr > filters.dateTo) continue;
      }

      if (q) {
        const hay = `${p.subfolder ? `${p.subfolder}/` : ''}${p.filename}`;
        const m = fuzzyMatch(q, hay);
        if (!m.matches) continue;
        list.push({ photo: p, score: m.score });
      } else {
        list.push({ photo: p, score: 0 });
      }
    }

    list.sort((a, b) => {
      if (q && Math.abs(b.score - a.score) > 5) {
        return b.score - a.score;
      }
      const pa = a.photo;
      const pb = b.photo;
      switch (filters.sortBy) {
        case 'rating-desc': {
          // Rated photos high->low, unrated (0) cleanly last, then newest capture date
          const ra = pa.rating > 0 ? pa.rating : -1;
          const rb = pb.rating > 0 ? pb.rating : -1;
          if (rb !== ra) return rb - ra;
          return pb.captureDate.localeCompare(pa.captureDate);
        }
        case 'date-desc':
          return pb.captureDate.localeCompare(pa.captureDate);
        case 'date-asc':
          return pa.captureDate.localeCompare(pb.captureDate);
        case 'filename':
          return pa.filename.localeCompare(pb.filename);
        case 'aspect':
          return pb.aspectRatio - pa.aspectRatio;
      }
    });

    return list.map((x) => x.photo);
  }, [deferredSearch, filters, photos, usageCounts]);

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

  useEffect(() => {
    const el = panelScrollRef.current;
    if (!el || !virtualLayout) return;
    if (el.scrollTop > maxScrollTop) {
      el.scrollTop = maxScrollTop;
    }
    if (scrollTop > maxScrollTop) {
      setScrollTop(el.scrollTop);
    }
  }, [virtualLayout, maxScrollTop, scrollTop]);

  const virtualRows = useMemo(() => {
    if (!virtualLayout) return [];
    return sliceVisibleRows(virtualLayout.rows, effectiveScrollTop, trayViewport.height, 600);
  }, [virtualLayout, effectiveScrollTop, trayViewport.height]);

  const stickyGroup = useMemo(() => {
    if (!virtualLayout || filters.groupBy === 'none') return null;
    return activeStickyGroupRow(virtualLayout.rows, effectiveScrollTop);
  }, [virtualLayout, filters.groupBy, effectiveScrollTop]);

  useEffect(() => {
    setVisibleTrayPhotoIds(visiblePhotos.map((p) => p.id));
  }, [visiblePhotos, setVisibleTrayPhotoIds]);

  // Viewport window for adhoc smart scope: virtual rows in/near the
  // scroll viewport (600px overscan), or every rendered card when not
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
    // Identity guard: scrolling within the overscan window must not
    // churn the smart-scope effect with an equal-but-new array.
    setViewportTrayPhotoIds((prev) =>
      prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids
    );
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
        pushToast(`${res.errors.length} file(s) could not be decoded`, 'warn');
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

  // Scroll the focused photo into view only when focus/zone actually
  // changes. virtualLayout gets a new identity on every usage-count
  // change (e.g. dropping a photo on the canvas); depending on it here
  // yanked the tray back to the stale focused photo on every drop.
  const virtualLayoutRef = useRef(virtualLayout);
  virtualLayoutRef.current = virtualLayout;
  const groupByRef = useRef(filters.groupBy);
  groupByRef.current = filters.groupBy;
  useEffect(() => {
    if (activeZone !== 'tray' || !focusedPhotoId) return;
    const layout = virtualLayoutRef.current;
    if (layout) {
      const offset = layout.photoOffsets.get(focusedPhotoId);
      const el = panelScrollRef.current;
      if (offset !== undefined && el) {
        const headerPad = groupByRef.current !== 'none' ? TRAY_GROUP_H + 8 : 8;
        const rowBottom = offset + 180;
        if (offset < el.scrollTop + headerPad) {
          el.scrollTop = Math.max(0, offset - headerPad);
          setScrollTop(el.scrollTop);
        } else if (rowBottom > el.scrollTop + el.clientHeight) {
          el.scrollTop = Math.max(0, rowBottom - el.clientHeight);
          setScrollTop(el.scrollTop);
        }
      }
      return;
    }
    document.querySelector(`[data-photo-id="${focusedPhotoId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeZone, focusedPhotoId]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderPhotoCard = (photo: PhotoItem) => {
    const usedCount = usageCounts[photo.id] || 0;
    const isSelected = photoSelectionMode !== 'none' && selectedPhotoSet.has(photo.id);
    const isFocused = activeZone === 'tray' && focusedPhotoId === photo.id;
    const isSpecialFormat =
      photo.format === 'heic' || photo.format === 'heif' || photo.format === 'png' || photo.format === 'webp';
    return (
      <div
        key={photo.id}
        className={`photo-card ${isSelected ? 'selected' : ''} ${isFocused ? 'tray-focused' : ''}`}
        data-photo-id={photo.id}
        data-filename={photo.filename}
        data-used={usedCount > 0 ? 'true' : 'false'}
        data-selected={isSelected ? 'true' : 'false'}
        onClick={(e) => handlePhotoClick(e, photo)}
        onPointerDown={(e) => {
          if (e.button === 0 && !photo.missing && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            if (isSelected && selectedPhotoIds.length > 1) {
              const validIds = selectedPhotoIds.filter((id) =>
                photos.some((p) => p.id === id && !p.missing)
              );
              if (validIds.length > 1) {
                startPointerDrag(
                  {
                    kind: 'photos',
                    id: validIds[0],
                    ids: validIds,
                    label: `${validIds.length} photos`,
                    thumbUrls: validIds.slice(0, 3).map((id) => getImageUrl(id, 'thumb')),
                  },
                  e.nativeEvent
                );
                return;
              }
            }
            startPointerDrag({ kind: 'photo', id: photo.id, label: photo.filename, thumbUrls: [getImageUrl(photo.id, 'thumb')] }, e.nativeEvent);
          }
        }}
        onDoubleClick={() => {
          if (photo.missing) return;
          if (selectedFrameId) {
            placePhotoInFrame(selectedFrameId, photo.id);
          } else {
            addFrameWithPhoto(photo.id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!selectedPhotoSet.has(photo.id)) {
            trayAnchorPhotoIdRef.current = photo.id;
            setFocusedPhotoId(photo.id);
          }
          setContextMenu({
            kind: 'photo',
            x: e.clientX,
            y: e.clientY,
            photoId: photo.id,
          });
        }}
        title={`${photo.filename}\n${photo.width}×${photo.height} px • ${photo.orientationType}${
          photo.dateSource === 'file'
            ? ' • Date from file mtime'
            : photo.dateSource === 'filename'
              ? ' • Date from filename (no EXIF date)'
              : ''
        }${photo.hasEmbeddedProfile ? ' • Color-managed sRGB' : ''}`}
      >
        <div className="photo-thumb-wrap">
          {photoSelectionMode !== 'none' && (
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
              draggable={false}
            />
          )}

          {isSpecialFormat && !photo.missing && (
            <span className="photo-format-pill">{photo.format}</span>
          )}

          {/* Required visual spec: semi-transparent white film + large centered checkmark when selected/used */}
          {usedCount > 0 && !photo.missing && (
            <div className="photo-used-overlay" aria-label={`Used ${usedCount} times`}>
              <div className="photo-used-check">
                <Check size={24} strokeWidth={3} />
              </div>
            </div>
          )}
          {usedCount > 0 && (
            <span className="photo-used-count">Used {usedCount}×</span>
          )}
        </div>

        <div className="photo-meta">
          <div className="photo-meta-row">
            <span className="photo-filename">{photo.filename}</span>
            {photo.rating > 0 ? (
              <span key={photo.rating} className="photo-stars" title={`${photo.rating} stars`}>
                <Star size={10} fill="currentColor" stroke="none" />
                {photo.rating}
              </span>
            ) : (
              <span style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>—</span>
            )}
          </div>
          <div className="photo-meta-row">
            <span className="photo-date">
              {formatShortDate(photo.captureDate)}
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
            </span>
            <span className="mono" style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>
              {photo.orientationType[0].toUpperCase()}
            </span>
          </div>
        </div>
      </div>
    );
  };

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
        <div className="tray-import-row">
          <button
            id="btn-import-folder"
            className="btn btn-sm"
            style={{ flex: 1 }}
            onClick={() => setActiveModal('folder')}
          >
            <FolderOpen size={13} />
            Open Folder
          </button>
          <button
            id="btn-import-files"
            className="btn btn-sm"
            title="Import image files (JPG, PNG, WebP, HEIC)"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={13} />
            Files
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".jpg,.jpeg,.png,.webp,.heic,.heif,image/*"
            hidden
            onChange={(e) => {
              if (e.target.files) void handleImportFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>

        <div className="input-with-icon">
          <Search size={13} />
          <input
            id="media-search-input"
            ref={searchInputRef}
            className="input"
            placeholder="Fuzzy search filename or folder… (/)"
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
                height: 26,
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
              style={{ height: 22, padding: '0 7px', fontSize: 'var(--text-label)' }}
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
              style={{ height: 22, padding: '0 7px', fontSize: 'var(--text-label)' }}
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
                {scanErrors.length} unreadable file{scanErrors.length === 1 ? '' : 's'} · Details
              </span>
            </button>
            <button
              id="btn-dismiss-scan-errors"
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              style={{ width: 20, height: 20 }}
              aria-label="Dismiss unreadable files warning"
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
                style={{ height: 25, fontSize: 'var(--text-label)' }}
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
                style={{ height: 25, fontSize: 'var(--text-label)' }}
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
                style={{ height: 25, fontSize: 'var(--text-label)' }}
                value={filters.dateFrom}
                onChange={(e) => updateFilters({ dateFrom: e.target.value })}
              />
            </div>
            <div className="filter-field">
              <span className="filter-label">To</span>
              <input
                type="date"
                className="input"
                style={{ height: 25, fontSize: 'var(--text-label)' }}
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
            style={{ height: 22, padding: '0 7px', fontSize: 'var(--text-label)' }}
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
            style={{ height: 22, padding: '0 7px', fontSize: 'var(--text-label)' }}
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
            style={{ height: 22, padding: '0 7px', fontSize: 'var(--text-label)' }}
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
            <div style={{ fontSize: 'var(--text-label)' }}>Supports JPG, PNG, WebP, and HEIC</div>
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
