import React from 'react';
import { ChevronLeft, ChevronRight, Copy, Plus, Trash2 } from 'lucide-react';
import { getImageUrl } from '../api/client';
import { useCollage } from '../state/store';

/** Overview strip of all collage pages in the project (e.g. calendar months). */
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
    photosById,
  } = useCollage();

  return (
    <div className="page-strip" aria-label="Collage pages">
      {pages.map((page, idx) => {
        const { canvas, frames } = page.document;
        const active = page.id === activePageId;
        return (
          <div
            key={page.id}
            className={`page-thumb ${active ? 'active' : ''}`}
            title={`${page.name} — ${frames.filter((f) => f.image).length}/${frames.length} photos placed. Double-click to rename.`}
            onClick={() => switchPage(page.id)}
            onDoubleClick={() => {
              const name = window.prompt('Page name', page.name);
              if (name?.trim()) renamePage(page.id, name.trim());
            }}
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
            <div className="page-thumb-label">
              {idx + 1}. {page.name}
            </div>
            {active && (
              <div className="page-thumb-actions" onClick={(e) => e.stopPropagation()}>
                <button className="btn btn-ghost btn-icon btn-sm" title="Move page left"
                  disabled={idx === 0} onClick={() => movePage(page.id, -1)}>
                  <ChevronLeft size={12} />
                </button>
                <button className="btn btn-ghost btn-icon btn-sm" title="Move page right"
                  disabled={idx === pages.length - 1} onClick={() => movePage(page.id, 1)}>
                  <ChevronRight size={12} />
                </button>
                <button className="btn btn-ghost btn-icon btn-sm" title="Duplicate page"
                  onClick={() => duplicatePage(page.id)}>
                  <Copy size={12} />
                </button>
                <button className="btn btn-ghost btn-icon btn-sm" title="Delete page"
                  disabled={pages.length <= 1} onClick={() => deletePage(page.id)}>
                  <Trash2 size={12} />
                </button>
              </div>
            )}
          </div>
        );
      })}
      <button className="page-add" onClick={addPage} title="Add page (same canvas & layout, empty)">
        <Plus size={16} />
        <span>Add page</span>
      </button>
    </div>
  );
};
