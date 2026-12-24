import React, { useEffect, useMemo, useRef, useState } from 'react';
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
    pushToast,
    setContextMenu,
    selectedFrameId,
    placePhotoInFrame,
    addFrameWithPhoto,
    searchInputRef,
    selectedPhotoIds,
    setSelectedPhotoIds,
    focusedPhotoId,
    setFocusedPhotoId,
    setVisibleTrayPhotoIds,
    requestDeletePhotos,
    composeFromPhotos,
  } = useCollage();

  const [dragOver, setDragOver] = useState(false);
  const [trayFocus, setTrayFocus] = useState(false);
  const [trayIndex, setTrayIndex] = useState(0);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const anchorPhotoIdRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

      if (filters.search.trim()) {
        const hay = `${p.subfolder ? `${p.subfolder}/` : ''}${p.filename}`;
        const m = fuzzyMatch(filters.search, hay);
        if (!m.matches) continue;
        list.push({ photo: p, score: m.score });
      } else {
        list.push({ photo: p, score: 0 });
      }
    }

    list.sort((a, b) => {
      if (filters.search.trim() && Math.abs(b.score - a.score) > 5) {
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
  }, [filters, photos, usageCounts]);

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

  useEffect(() => {
    setVisibleTrayPhotoIds(visiblePhotos.map((p) => p.id));
  }, [visiblePhotos, setVisibleTrayPhotoIds]);

  const selectedPhotoSet = useMemo(() => new Set(selectedPhotoIds), [selectedPhotoIds]);

  const handlePhotoClick = (e: React.MouseEvent, photo: PhotoItem) => {
    if (consumeDragClickSuppression()) return;
    setFocusedPhotoId(photo.id);
    const orderedIds = visiblePhotos.map((p) => p.id);
    if (e.shiftKey && anchorPhotoIdRef.current) {
      const a = orderedIds.indexOf(anchorPhotoIdRef.current);
      const b = orderedIds.indexOf(photo.id);
      if (a !== -1 && b !== -1) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const range = orderedIds.slice(lo, hi + 1);
        setSelectedPhotoIds((prev) =>
          e.ctrlKey || e.metaKey ? Array.from(new Set([...prev, ...range])) : range
        );
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      anchorPhotoIdRef.current = photo.id;
      setSelectedPhotoIds((prev) =>
        prev.includes(photo.id) ? prev.filter((id) => id !== photo.id) : [...prev, photo.id]
      );
      return;
    }
    anchorPhotoIdRef.current = photo.id;
    setSelectedPhotoIds([photo.id]);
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

  // Keyboard tray navigation: T focuses the tray, h/j/k/l or arrows move,
  // Enter places into the selected frame (or adds a frame), Esc leaves.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const editing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (editing || e.metaKey || e.ctrlKey) return;
      const key = e.key.toLowerCase();
      if (!trayFocus) {
        if (key === 't') {
          e.preventDefault();
          if (ui.leftCollapsed) updateUi({ leftCollapsed: false });
          setTrayFocus(true);
          setTrayIndex(0);
        }
        return;
      }
      const cols = 2;
      const move = (d: number) => {
        e.preventDefault();
        setTrayIndex((i) => Math.max(0, Math.min(filteredPhotos.length - 1, i + d)));
      };
      if (key === 'escape' || key === 't') { e.preventDefault(); setTrayFocus(false); }
      else if (key === 'h' || e.key === 'ArrowLeft') move(-1);
      else if (key === 'l' || e.key === 'ArrowRight') move(1);
      else if (key === 'j' || e.key === 'ArrowDown') move(cols);
      else if (key === 'k' || e.key === 'ArrowUp') move(-cols);
      else if (e.key === 'Enter') {
        e.preventDefault();
        const photo = filteredPhotos[trayIndex];
        if (photo && !photo.missing) {
          if (selectedFrameId) placePhotoInFrame(selectedFrameId, photo.id);
          else addFrameWithPhoto(photo.id);
        }
      } else {
        return;
      }
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [trayFocus, trayIndex, filteredPhotos, selectedFrameId, placePhotoInFrame, addFrameWithPhoto, ui.leftCollapsed, updateUi]);

  useEffect(() => {
    if (!trayFocus) return;
    const photo = filteredPhotos[trayIndex];
    if (photo) {
      document.querySelector(`[data-photo-id="${photo.id}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [trayFocus, trayIndex, filteredPhotos]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  let lastYearRendered = '';

  return (
    <aside
      id="media-tray-panel"
      className={`media-panel ${ui.leftCollapsed ? 'collapsed' : ''} ${dragOver ? 'drag-over' : ''} ${trayFocus ? 'tray-keyboard-focus' : ''}`}
      style={{ '--tray-width': `${ui.trayWidth}px` } as React.CSSProperties}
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
        <div className="panel-title-row">
          <h2 className="panel-heading">Media Tray</h2>
          <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
            {filteredPhotos.length}/{photos.length}
          </span>
        </div>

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
        </div>
      </div>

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
                style={{ height: 25, fontSize: 11.5 }}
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
                style={{ height: 25, fontSize: 11.5 }}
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
                style={{ height: 25, fontSize: 11 }}
                value={filters.dateFrom}
                onChange={(e) => updateFilters({ dateFrom: e.target.value })}
              />
            </div>
            <div className="filter-field">
              <span className="filter-label">To</span>
              <input
                type="date"
                className="input"
                style={{ height: 25, fontSize: 11 }}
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

      {selectedPhotoIds.length > 0 && (
        <div id="tray-selection-bar" className="tray-selection-bar">
          <span className="tray-selection-bar-count">
            {selectedPhotoIds.length} selected
          </span>
          <button
            id="btn-tray-auto-arrange"
            className="btn btn-sm btn-primary"
            style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
            title="Auto-arrange selected photos into a draft layout"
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
            style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
            title="Remove selected photos from library (Del)"
            onClick={() => requestDeletePhotos(selectedPhotoIds)}
          >
            <Trash2 size={11} />
            Remove
          </button>
          <button
            id="btn-tray-clear-selection"
            className="btn btn-ghost btn-sm btn-icon"
            style={{ width: 20, height: 20 }}
            title="Clear photo selection"
            onClick={() => setSelectedPhotoIds([])}
            aria-label="Clear photo selection"
          >
            <X size={11} />
          </button>
        </div>
      )}

      <div className="panel-scroll">
        {loadingLibrary && photos.length === 0 ? (
          <div className="tray-drop-hint">
            <span>Scanning photos & metadata…</span>
          </div>
        ) : photos.length === 0 ? (
          <div className={`tray-drop-hint ${dragOver ? 'drag-over' : ''}`}>
            <Upload size={20} />
            <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>
              Drop photos here or open a folder
            </div>
            <div style={{ fontSize: 11 }}>Supports JPG, PNG, WebP, and HEIC</div>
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
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 10 }}>
                      {grp.photos.length}
                    </span>
                  </div>
                )}
                {!isCollapsed && (
                  <div className="tray-grid">
                    {grp.photos.map((photo) => {
                      const usedCount = usageCounts[photo.id] || 0;
                      const isSelected = selectedPhotoSet.has(photo.id);
                      const isFocused =
                        focusedPhotoId === photo.id ||
                        (trayFocus && filteredPhotos[trayIndex]?.id === photo.id);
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
                            if (e.button === 0 && !photo.missing) {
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
                                    },
                                    e.nativeEvent
                                  );
                                  return;
                                }
                              }
                              startPointerDrag({ kind: 'photo', id: photo.id, label: photo.filename }, e.nativeEvent);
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
                              anchorPhotoIdRef.current = photo.id;
                              setSelectedPhotoIds([photo.id]);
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
                            {isSelected && (
                              <span className="photo-select-badge" aria-label="Selected">
                                <Check size={11} strokeWidth={3} />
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
                                <span className="photo-stars" title={`${photo.rating} stars`}>
                                  <Star size={10} fill="currentColor" stroke="none" />
                                  {photo.rating}
                                </span>
                              ) : (
                                <span style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>—</span>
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
                              <span className="mono" style={{ fontSize: 9, color: 'var(--text-muted)' }}>
                                {photo.orientationType[0].toUpperCase()}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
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
