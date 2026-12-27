import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Layers,
  Lock,
  Plus,
} from 'lucide-react';
import { getImageUrl } from '../api/client';
import { useCollage } from '../state/store';

interface DragState {
  pageId: string;
  sourceIdx: number;
  targetIdx: number;
  dx: number;
  stride: number;
}

/** Compact bottom page bar (1 page) / expandable thumbnail strip (multi-page or overview). */
export const PageStrip: React.FC = () => {
  const {
    pages,
    activePageId,
    switchPage,
    addPage,
    renamePage,
    reorderPage,
    togglePageLock,
    photosById,
    activeZone,
    setActiveZone,
    focusedPageId,
    setFocusedPageId,
    setContextMenu,
    renamingPageId,
    setRenamingPageId,
  } = useCollage();

  const [expanded, setExpanded] = useState(pages.length > 1);
  const [draftName, setDraftName] = useState('');
  const prevCountRef = useRef(pages.length);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = drag;
  const suppressClickRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeCleanupRef.current?.();
    };
  }, []);

  const startPageDrag = (e: React.PointerEvent, pageId: string) => {
    if (e.button !== 0 || renamingPageId) return;
    if ((e.target as HTMLElement).closest('button, input')) return;
    const strip = stripRef.current;
    const thumbEls = strip ? Array.from(strip.querySelectorAll<HTMLElement>('[data-page-id]')) : [];
    const sourceIdx = pages.findIndex((pg) => pg.id === pageId);
    if (sourceIdx < 0 || pages.length < 2) return;

    const firstEl = thumbEls[0];
    const secondEl = thumbEls[1];
    const stride =
      firstEl && secondEl
        ? Math.max(40, secondEl.offsetLeft - firstEl.offsetLeft)
        : (firstEl?.offsetWidth ?? 100) + 8;

    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;

    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      activeCleanupRef.current = null;
      const cur = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (active) {
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 60);
        if (commit && cur && cur.targetIdx !== cur.sourceIdx) {
          reorderPage(pageId, cur.targetIdx);
        }
      }
    };

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!active && Math.hypot(dx, dy) < 6) return;
      active = true;
      const offsetSlots = Math.round(dx / stride);
      const targetIdx = Math.max(0, Math.min(pages.length - 1, sourceIdx + offsetSlots));
      const next: DragState = { pageId, sourceIdx, targetIdx, dx, stride };
      dragRef.current = next;
      setDrag(next);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    activeCleanupRef.current?.();
    activeCleanupRef.current = () => finish(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  };

  useEffect(() => {
    if (pages.length > 1 && prevCountRef.current <= 1) {
      setExpanded(true);
    }
    prevCountRef.current = pages.length;
  }, [pages.length]);

  useEffect(() => {
    if (activeZone === 'pages') setExpanded(true);
  }, [activeZone]);

  useEffect(() => {
    if (activeZone !== 'pages' || !focusedPageId) return;
    const strip = stripRef.current;
    const el = strip?.querySelector<HTMLElement>(`[data-page-id="${focusedPageId}"]`);
    if (!strip || !el) return;
    const left = el.offsetLeft - strip.offsetLeft;
    if (left < strip.scrollLeft) strip.scrollLeft = left - 8;
    else if (left + el.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = left + el.offsetWidth - strip.clientWidth + 8;
    }
  }, [activeZone, focusedPageId, expanded]);

  // Seed draft text whenever inline rename starts (double-click or context menu).
  useEffect(() => {
    if (!renamingPageId) return;
    const pg = pages.find((p) => p.id === renamingPageId);
    if (!pg) {
      setRenamingPageId(null);
      return;
    }
    setDraftName(pg.name);
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renamingPageId]);

  const startRename = (pageId: string, currentName: string) => {
    setDraftName(currentName);
    setRenamingPageId(pageId);
  };

  const commitRename = (pageId: string) => {
    const trimmed = draftName.trim();
    if (trimmed) renamePage(pageId, trimmed);
    setRenamingPageId(null);
  };

  const cancelRename = () => {
    setRenamingPageId(null);
    setDraftName('');
  };

  const activeIdx = Math.max(0, pages.findIndex((p) => p.id === activePageId));
  const activePage = pages[activeIdx] || pages[0];

  const openPageContextMenu = (e: React.MouseEvent, pageId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setActiveZone('pages');
    setFocusedPageId(pageId);
    setContextMenu({ kind: 'page', x: e.clientX, y: e.clientY, pageId });
  };

  if (!expanded) {
    return (
      <div
        id="page-strip-compact"
        className="page-strip-compact"
        aria-label="Collage pages"
        onPointerDownCapture={() => setActiveZone('pages')}
        onContextMenu={(e) => {
          if (activePage) openPageContextMenu(e, activePage.id);
        }}
      >
        <div className="page-strip-compact-left">
          <Layers size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          {pages.length > 1 && (
            <button
              className="btn btn-ghost btn-icon btn-sm"
              title="Previous page"
              disabled={activeIdx === 0}
              onClick={() => switchPage(pages[activeIdx - 1].id)}
            >
              <ChevronLeft size={12} />
            </button>
          )}
          <span className="mono" style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>
            {activeIdx + 1}/{pages.length}
          </span>
          {activePage && renamingPageId === activePage.id ? (
            <input
              ref={renameInputRef}
              className="page-thumb-input"
              style={{ width: 150, marginTop: 0, textAlign: 'left' }}
              value={draftName}
              aria-label="Rename page"
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={() => commitRename(activePage.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename(activePage.id);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelRename();
                }
              }}
            />
          ) : (
            <span
              className="page-strip-active-name"
              title="Double-click to rename, right-click for page actions"
              onDoubleClick={() => activePage && startRename(activePage.id, activePage.name)}
            >
              {activePage?.name ?? 'Page 1'}
            </span>
          )}
          {activePage?.locked && (
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              style={{ width: 20, height: 20 }}
              title="Unlock page"
              aria-label="Unlock page"
              onClick={() => togglePageLock(activePage.id)}
            >
              <Lock size={12} className="lock-icon" />
            </button>
          )}
          {pages.length > 1 && (
            <button
              className="btn btn-ghost btn-icon btn-sm"
              title="Next page"
              disabled={activeIdx === pages.length - 1}
              onClick={() => switchPage(pages[activeIdx + 1].id)}
            >
              <ChevronRight size={12} />
            </button>
          )}
        </div>
        <div className="page-strip-compact-right">
          <button
            id="btn-add-page"
            className="btn btn-ghost btn-sm"
            style={{ padding: '0 8px', height: 'var(--control-h-sm)', fontSize: 'var(--text-label)' }}
            onClick={addPage}
            title="Add page (same canvas & layout, empty)"
          >
            <Plus size={12} />
            Add page
          </button>
          <button
            id="btn-toggle-page-strip"
            className="btn btn-ghost btn-sm"
            style={{ padding: '0 8px', height: 'var(--control-h-sm)', fontSize: 'var(--text-label)' }}
            onClick={() => setExpanded(true)}
            title="Expand pages overview"
          >
            <ChevronUp size={12} />
            Overview
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      id="page-strip-expanded"
      className={`page-strip-wrap ${activeZone === 'pages' ? 'zone-active' : ''}`}
      aria-label="Collage pages"
      onPointerDownCapture={() => setActiveZone('pages')}
    >
      <div className="page-strip-header">
        <span>Pages ({pages.length})</span>
        <button
          id="btn-toggle-page-strip"
          className="btn btn-ghost btn-sm"
          style={{ padding: '0 6px', height: 'var(--control-h-sm)', fontSize: 'var(--text-label)' }}
          onClick={() => setExpanded(false)}
          title="Collapse pages overview"
        >
          <ChevronDown size={12} />
          Hide strip
        </button>
      </div>
      <div className="page-strip" ref={stripRef}>
        {pages.map((page, idx) => {
          const { canvas, frames } = page.document;
          const active = page.id === activePageId;
          const isEditing = renamingPageId === page.id;
          const isDragging = drag?.pageId === page.id;

          let dragTransform: string | undefined;
          if (drag) {
            if (isDragging) {
              dragTransform = `translateX(${drag.dx}px) scale(1.03)`;
            } else if (drag.sourceIdx < drag.targetIdx && idx > drag.sourceIdx && idx <= drag.targetIdx) {
              dragTransform = `translateX(${-drag.stride}px)`;
            } else if (drag.sourceIdx > drag.targetIdx && idx >= drag.targetIdx && idx < drag.sourceIdx) {
              dragTransform = `translateX(${drag.stride}px)`;
            }
          }

          return (
            <div
              key={page.id}
              data-page-id={page.id}
              className={`page-thumb ${active ? 'active' : ''} ${activeZone === 'pages' && focusedPageId === page.id ? 'focused' : ''} ${isDragging ? 'dragging' : ''}`}
              style={dragTransform ? { transform: dragTransform } : undefined}
              aria-current={active ? 'page' : undefined}
              title={`${page.name}: ${frames.filter((f) => f.image).length}/${frames.length} photos placed. Drag or Alt+←/→ to reorder, double-click to rename, right-click for actions.`}
              onPointerDown={(e) => startPageDrag(e, page.id)}
              onClick={() => {
                if (!isEditing && !suppressClickRef.current) {
                  setFocusedPageId(page.id);
                  switchPage(page.id);
                }
              }}
              onDoubleClick={() => startRename(page.id, page.name)}
              onContextMenu={(e) => openPageContextMenu(e, page.id)}
            >
              <div
                className="page-thumb-canvas"
                style={{
                  aspectRatio: `${canvas.widthMm} / ${canvas.heightMm}`,
                  background: canvas.backgroundColor,
                }}
              >
                {frames.map((f) => {
                  const photo = f.image ? photosById[f.image.photoId] : undefined;
                  return (
                    <div
                      key={f.id}
                      className="page-thumb-frame"
                      style={{
                        left: `${f.x * 100}%`,
                        top: `${f.y * 100}%`,
                        width: `${f.w * 100}%`,
                        height: `${f.h * 100}%`,
                        zIndex: f.zIndex,
                      }}
                    >
                      {photo && !photo.missing && (
                        <img src={getImageUrl(photo.id, 'thumb')} alt="" draggable={false} />
                      )}
                    </div>
                  );
                })}
              </div>
              {isEditing ? (
                <input
                  ref={renameInputRef}
                  className="page-thumb-input"
                  value={draftName}
                  aria-label="Rename page"
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={() => commitRename(page.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRename(page.id);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                />
              ) : (
                <div className="page-thumb-label">
                  <span className="page-seq-badge">{idx + 1}</span>
                  <span className="page-thumb-name">{page.name}</span>
                </div>
              )}
              <button
                type="button"
                className={`page-lock-toggle ${page.locked ? 'lock-badge page-lock-badge locked' : ''}`}
                title={page.locked ? 'Unlock page' : 'Lock page (finished, block edits)'}
                aria-label={page.locked ? 'Unlock page' : 'Lock page'}
                onClick={(e) => {
                  e.stopPropagation();
                  togglePageLock(page.id);
                }}
              >
                <Lock size={12} className={page.locked ? 'lock-icon' : undefined} />
              </button>
            </div>
          );
        })}
        <button id="btn-add-page" className="page-add" onClick={addPage} title="Add page (same canvas & layout, empty)">
          <Plus size={15} />
          <span>Add page</span>
        </button>
      </div>
    </div>
  );
};
