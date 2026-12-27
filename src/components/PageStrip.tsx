import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Layers,
  Lock,
  Plus,
  Trash2,
} from 'lucide-react';
import { getImageUrl } from '../api/client';
import { useCollage } from '../state/store';

/** Compact bottom page bar (1 page) / expandable thumbnail strip (multi-page or overview). */
export const PageStrip: React.FC = () => {
  const {
    pages,
    activePageId,
    switchPage,
    addPage,
    duplicatePage,
    deletePage,
    renamePage,
    movePage,
    reorderPage,
    togglePageLock,
    photosById,
    activeZone,
    setActiveZone,
    focusedPageId,
    setFocusedPageId,
  } = useCollage();

  const [expanded, setExpanded] = useState(pages.length > 1);
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const prevCountRef = useRef(pages.length);
  const [dragPageId, setDragPageId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const suppressClickRef = useRef(false);

  const startPageDrag = (e: React.PointerEvent, pageId: string) => {
    if (e.button !== 0 || editingPageId) return;
    if ((e.target as HTMLElement).closest('button, input')) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    const onMove = (ev: PointerEvent) => {
      if (!active && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      active = true;
      setDragPageId(pageId);
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-page-id]') as HTMLElement | null;
      if (el?.dataset.pageId) {
        const targetIdx = pages.findIndex((pg) => pg.id === el.dataset.pageId);
        const rect = el.getBoundingClientRect();
        const after = ev.clientX > rect.left + rect.width / 2;
        setDropIndex(Math.max(0, Math.min(pages.length - 1, targetIdx + (after ? 1 : 0) - (pages.findIndex(pg=>pg.id===pageId) < targetIdx + (after?1:0) ? 1 : 0))));
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (active) {
        suppressClickRef.current = true;
        window.setTimeout(() => { suppressClickRef.current = false; }, 50);
        setDropIndex((di) => {
          if (di !== null) reorderPage(pageId, di);
          return null;
        });
      }
      setDragPageId(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  // Auto-expand when user adds/duplicates/loads a second page; auto-collapse back only when dropping to 1 page if untouched? Keep explicit user toggle once >1, but expand on 1 -> 2+.
  useEffect(() => {
    if (pages.length > 1 && prevCountRef.current <= 1) {
      setExpanded(true);
    }
    prevCountRef.current = pages.length;
  }, [pages.length]);

  // Pages keyboard zone (4): entering it expands the overview so the
  // cursor is visible; leaving it does not collapse (user's toggle wins).
  useEffect(() => {
    if (activeZone === 'pages') setExpanded(true);
  }, [activeZone]);

  // Keep the pages-zone cursor in view inside the strip (horizontal only,
  // never scrolls the app vertically).
  const stripRef = useRef<HTMLDivElement | null>(null);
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

  useEffect(() => {
    if (editingPageId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [editingPageId]);

  const startRename = (pageId: string, currentName: string) => {
    setEditingPageId(pageId);
    setDraftName(currentName);
  };

  const commitRename = (pageId: string) => {
    const trimmed = draftName.trim();
    if (trimmed) renamePage(pageId, trimmed);
    setEditingPageId(null);
  };

  const cancelRename = () => {
    setEditingPageId(null);
    setDraftName('');
  };

  const activeIdx = Math.max(0, pages.findIndex((p) => p.id === activePageId));
  const activePage = pages[activeIdx] || pages[0];

  if (!expanded) {
    return (
      <div
        id="page-strip-compact"
        className="page-strip-compact"
        aria-label="Collage pages"
        onPointerDownCapture={() => setActiveZone('pages')}
      >
        <div className="page-strip-compact-left">
          <Layers size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          {pages.length > 1 && (
            <button
              className="btn btn-ghost btn-icon btn-sm"
              style={{ width: 22, height: 22, padding: 0 }}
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
          {activePage && editingPageId === activePage.id ? (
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
              title="Double-click to rename page"
              onDoubleClick={() => activePage && startRename(activePage.id, activePage.name)}
            >
              {activePage?.name ?? 'Page 1'}
            </span>
          )}
          {activePage?.locked && (
            <Lock size={12} className="lock-icon" aria-label="Page locked" />
          )}
          {pages.length > 1 && (
            <button
              className="btn btn-ghost btn-icon btn-sm"
              style={{ width: 22, height: 22, padding: 0 }}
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
            style={{ height: 24, padding: '0 8px', fontSize: 'var(--text-label)' }}
            onClick={addPage}
            title="Add page (same canvas & layout, empty)"
          >
            <Plus size={12} />
            Add page
          </button>
          <button
            id="btn-toggle-page-strip"
            className="btn btn-ghost btn-sm"
            style={{ height: 24, padding: '0 8px', fontSize: 'var(--text-label)' }}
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
          style={{ height: 20, padding: '0 6px', fontSize: 'var(--text-label)' }}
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
          const isEditing = editingPageId === page.id;
          return (
            <div
              key={page.id}
              data-page-id={page.id}
              className={`page-thumb ${active ? 'active' : ''} ${activeZone === 'pages' && focusedPageId === page.id ? 'focused' : ''} ${dragPageId === page.id ? 'dragging' : ''} ${dragPageId && dropIndex === idx ? 'drop-target' : ''}`}
              aria-current={active ? 'page' : undefined}
              title={`${page.name}: ${frames.filter((f) => f.image).length}/${frames.length} photos placed. Drag to reorder, double-click to rename.`}
              onPointerDown={(e) => startPageDrag(e, page.id)}
              onClick={() => {
                if (!isEditing && !suppressClickRef.current) {
                  setFocusedPageId(page.id);
                  switchPage(page.id);
                }
              }}
              onDoubleClick={() => startRename(page.id, page.name)}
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
              {page.locked && (
                <div className="lock-badge page-lock-badge" title="Page locked (finished)">
                  <Lock size={12} className="lock-icon" />
                </div>
              )}
              {active && (
                <div className="page-thumb-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    className={`btn btn-ghost btn-icon btn-sm ${page.locked ? 'lock-active' : ''}`}
                    style={{ width: 20, height: 20, padding: 0 }}
                    title={page.locked ? 'Unlock page' : 'Lock page (finished, block edits)'}
                    onClick={() => togglePageLock(page.id)}
                  >
                    <Lock size={12} className={page.locked ? 'lock-icon' : undefined} />
                  </button>
                  <button
                    className="btn btn-ghost btn-icon btn-sm"
                    style={{ width: 20, height: 20, padding: 0 }}
                    title="Move page left"
                    disabled={idx === 0}
                    onClick={() => movePage(page.id, -1)}
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <button
                    className="btn btn-ghost btn-icon btn-sm"
                    style={{ width: 20, height: 20, padding: 0 }}
                    title="Move page right"
                    disabled={idx === pages.length - 1}
                    onClick={() => movePage(page.id, 1)}
                  >
                    <ChevronRight size={12} />
                  </button>
                  <button
                    className="btn btn-ghost btn-icon btn-sm"
                    style={{ width: 20, height: 20, padding: 0 }}
                    title="Duplicate page"
                    onClick={() => duplicatePage(page.id)}
                  >
                    <Copy size={12} />
                  </button>
                  <button
                    className="btn btn-ghost btn-icon btn-sm"
                    style={{ width: 20, height: 20, padding: 0 }}
                    title="Delete page"
                    disabled={pages.length <= 1}
                    onClick={() => deletePage(page.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              )}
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

