import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpToLine,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  FlipHorizontal2,
  ImageOff,
  Lock,
  Maximize2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Shuffle,
  Sparkles,
  Trash2,
  Unlock,
} from 'lucide-react';
import { FRAME_ASPECT_PRESETS, formatActualAspectRatio } from '@shared/presets';
import { useCollage } from '../state/store';

export const ContextMenu: React.FC = () => {
  const {
    contextMenu,
    setContextMenu,
    doc,
    photosById,
    selectedFrameId,
    enterImageEdit,
    rotateFrameImage90,
    resetFrameImage,
    startSwapMode,
    flipFrame,
    setFrameAspect,
    reorderFrame,
    duplicateFrame,
    clearFrameImage,
    deleteFrame,
    toggleFrameLock,
    addEmptyFrame,
    shuffleHarmonious,
    smartCompose,
    resetView,
    setActiveModal,
    placePhotoInFrame,
    addFrameWithPhoto,
    selectedPhotoIds,
    photoSelectionMode,
    composeFromPhotos,
    requestDeletePhotos,
    pushToast,
    reindexLibrary,
    pages,
    duplicatePage,
    deletePage,
    movePage,
    togglePageLock,
    setRenamingPageId,
  } = useCollage();

  const [submenu, setSubmenu] = useState<'aspect' | 'layer' | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSubmenu(null);
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [contextMenu, setContextMenu]);

  if (!contextMenu) return null;

  // Keep menu cleanly inside viewport; flip above pointer when near bottom (page strip).
  const estHeight = contextMenu.kind === 'page' ? 236 : 360;
  const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - 235));
  const top =
    contextMenu.y + estHeight > window.innerHeight
      ? Math.max(8, contextMenu.y - estHeight)
      : Math.max(8, contextMenu.y);

  const close = () => setContextMenu(null);

  if (contextMenu.kind === 'frame') {
    const frame = doc.frames.find((f) => f.id === contextMenu.frameId);
    if (!frame) return null;
    const hasImg = Boolean(frame.image);

    return (
      <div
        ref={menuRef}
        id="context-menu"
        className="context-menu"
        style={{ left, top }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          className="ctx-item"
          disabled={!hasImg}
          onClick={() => {
            enterImageEdit(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Crop size={14} /> Edit / Crop Image
          </span>
          <span className="ctx-shortcut">I</span>
        </button>
        <button
          className="ctx-item"
          disabled={!hasImg}
          onClick={() => {
            rotateFrameImage90(frame.id, 90);
            close();
          }}
        >
          <span className="ctx-left">
            <RotateCw size={14} /> Rotate Image +90°
          </span>
          <span className="ctx-shortcut">R</span>
        </button>
        <button
          className="ctx-item"
          disabled={!hasImg}
          onClick={() => {
            rotateFrameImage90(frame.id, -90);
            close();
          }}
        >
          <span className="ctx-left">
            <RotateCcw size={14} /> Rotate Image −90°
          </span>
          <span className="ctx-shortcut">⇧R</span>
        </button>
        <button
          className="ctx-item"
          disabled={!hasImg}
          onClick={() => {
            resetFrameImage(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Maximize2 size={14} /> Reset / Auto-Fit Image
          </span>
          <span className="ctx-shortcut">C</span>
        </button>

        <div className="ctx-sep" />

        <button
          className="ctx-item"
          disabled={!hasImg || Boolean(frame.locked)}
          onClick={() => {
            startSwapMode(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            <ArrowLeftRight size={14} /> Swap Photo With…
          </span>
          <span className="ctx-shortcut">X</span>
        </button>
        <button
          className="ctx-item"
          disabled={Boolean(frame.locked)}
          onClick={() => {
            flipFrame(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            <FlipHorizontal2 size={14} /> Flip Orientation W↔H
          </span>
          <span className="ctx-shortcut">W</span>
        </button>

        <div
          className="ctx-submenu-wrap"
          onMouseEnter={() => {
            if (!frame.locked) setSubmenu('aspect');
          }}
          onMouseLeave={() => setSubmenu(null)}
        >
          <button
            className="ctx-item"
            disabled={Boolean(frame.locked)}
            onClick={() => {
              if (!frame.locked) setSubmenu(submenu === 'aspect' ? null : 'aspect');
            }}
          >
            <span className="ctx-left">Aspect Ratio</span>
            <ChevronRight size={13} />
          </button>
          {submenu === 'aspect' && !frame.locked && (
            <div className="ctx-submenu">
              {FRAME_ASPECT_PRESETS.map((p) => (
                <button
                  key={p.id}
                  className="ctx-item"
                  disabled={p.id === 'photo' && !hasImg}
                  onClick={() => {
                    setFrameAspect(frame.id, p.id);
                    close();
                  }}
                >
                  <span>
                    {p.id === 'free'
                      ? `${formatActualAspectRatio(frame.w * doc.canvas.widthMm, frame.h * doc.canvas.heightMm)} (Unlocked)`
                      : p.label}
                  </span>
                  {frame.aspectLock === p.id && <span className="ctx-shortcut">✓</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        <div
          className="ctx-submenu-wrap"
          onMouseEnter={() => setSubmenu('layer')}
          onMouseLeave={() => setSubmenu(null)}
        >
          <button className="ctx-item" onClick={() => setSubmenu(submenu === 'layer' ? null : 'layer')}>
            <span className="ctx-left">Layer Order</span>
            <ChevronRight size={13} />
          </button>
          {submenu === 'layer' && (
            <div className="ctx-submenu">
              <button
                className="ctx-item"
                onClick={() => {
                  reorderFrame(frame.id, 'front');
                  close();
                }}
              >
                <span className="ctx-left">
                  <ArrowUpToLine size={13} /> Bring to Front
                </span>
                <span className="ctx-shortcut">{'}'}</span>
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  reorderFrame(frame.id, 'forward');
                  close();
                }}
              >
                <span className="ctx-left">
                  <ArrowUp size={13} /> Bring Forward
                </span>
                <span className="ctx-shortcut">]</span>
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  reorderFrame(frame.id, 'backward');
                  close();
                }}
              >
                <span className="ctx-left">
                  <ArrowDown size={13} /> Send Backward
                </span>
                <span className="ctx-shortcut">[</span>
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  reorderFrame(frame.id, 'back');
                  close();
                }}
              >
                <span className="ctx-left">
                  <ArrowDownToLine size={13} /> Send to Back
                </span>
                <span className="ctx-shortcut">{'{'}</span>
              </button>
            </div>
          )}
        </div>

        <div className="ctx-sep" />

        <button
          className="ctx-item"
          onClick={() => {
            toggleFrameLock(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            {frame.locked ? <Unlock size={14} className="lock-icon" /> : <Lock size={14} />}
            {frame.locked ? 'Unlock Frame' : 'Lock Frame'}
          </span>
          <span className="ctx-shortcut">P</span>
        </button>
        <button
          className="ctx-item"
          onClick={() => {
            duplicateFrame(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Copy size={14} /> Duplicate Frame
          </span>
          <span className="ctx-shortcut">Ctrl+D</span>
        </button>
        {hasImg && (
          <button
            className="ctx-item"
            disabled={Boolean(frame.locked)}
            onClick={() => {
              clearFrameImage(frame.id);
              close();
            }}
          >
            <span className="ctx-left">
              <ImageOff size={14} /> Remove Photo
            </span>
          </button>
        )}
        <button
          className="ctx-item danger"
          disabled={Boolean(frame.locked)}
          onClick={() => {
            deleteFrame(frame.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Trash2 size={14} /> Delete Frame
          </span>
          <span className="ctx-shortcut">Del</span>
        </button>
      </div>
    );
  }

  if (contextMenu.kind === 'canvas') {
    return (
      <div
        ref={menuRef}
        id="context-menu"
        className="context-menu"
        style={{ left, top }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          className="ctx-item"
          onClick={() => {
            addEmptyFrame(contextMenu.normX, contextMenu.normY);
            close();
          }}
        >
          <span className="ctx-left">
            <Plus size={14} /> Add Frame Here
          </span>
        </button>
        <div className="ctx-sep" />
        <button
          className="ctx-item"
          onClick={() => {
            shuffleHarmonious();
            close();
          }}
        >
          <span className="ctx-left">
            <Shuffle size={14} /> Shuffle Layout
          </span>
          <span className="ctx-shortcut">S</span>
        </button>
        <button
          className="ctx-item"
          onClick={() => {
            smartCompose();
            close();
          }}
        >
          <span className="ctx-left">
            <Sparkles size={14} /> Smart Compose
          </span>
          <span className="ctx-shortcut">A</span>
        </button>
        <div className="ctx-sep" />
        <button
          className="ctx-item"
          onClick={() => {
            resetView();
            close();
          }}
        >
          <span className="ctx-left">
            <Maximize2 size={14} /> Reset Zoom to Fit
          </span>
          <span className="ctx-shortcut">0</span>
        </button>
        <button
          className="ctx-item"
          onClick={() => {
            setActiveModal('export');
            close();
          }}
        >
          <span className="ctx-left">
            <Download size={14} /> Export Collage…
          </span>
          <span className="ctx-shortcut">Ctrl+E</span>
        </button>
      </div>
    );
  }

  if (contextMenu.kind === 'page') {
    const pageIdx = pages.findIndex((p) => p.id === contextMenu.pageId);
    const page = pages[pageIdx];
    if (!page) return null;

    return (
      <div
        ref={menuRef}
        id="context-menu"
        className="context-menu"
        style={{ left, top }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          className="ctx-item"
          onClick={() => {
            setRenamingPageId(page.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Pencil size={14} /> Rename Page
          </span>
        </button>
        <button
          className="ctx-item"
          onClick={() => {
            togglePageLock(page.id);
            close();
          }}
        >
          <span className="ctx-left">
            {page.locked ? <Unlock size={14} className="lock-icon" /> : <Lock size={14} />}
            {page.locked ? 'Unlock Page' : 'Lock Page'}
          </span>
        </button>
        <button
          className="ctx-item"
          onClick={() => {
            duplicatePage(page.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Copy size={14} /> Duplicate Page
          </span>
        </button>

        <div className="ctx-sep" />

        <button
          className="ctx-item"
          disabled={pageIdx <= 0}
          onClick={() => {
            movePage(page.id, -1);
            close();
          }}
        >
          <span className="ctx-left">
            <ChevronLeft size={14} /> Move Left
          </span>
          <span className="ctx-shortcut">Alt+←</span>
        </button>
        <button
          className="ctx-item"
          disabled={pageIdx >= pages.length - 1}
          onClick={() => {
            movePage(page.id, 1);
            close();
          }}
        >
          <span className="ctx-left">
            <ChevronRight size={14} /> Move Right
          </span>
          <span className="ctx-shortcut">Alt+→</span>
        </button>

        <div className="ctx-sep" />

        <button
          className="ctx-item danger"
          disabled={pages.length <= 1 || Boolean(page.locked)}
          onClick={() => {
            deletePage(page.id);
            close();
          }}
        >
          <span className="ctx-left">
            <Trash2 size={14} /> Delete Page
          </span>
        </button>
      </div>
    );
  }

  // Media tray photo context menu
  const photo = photosById[contextMenu.photoId];
  if (!photo) return null;
  const inMultiSelection =
    photoSelectionMode !== 'none' && selectedPhotoIds.length > 1 && selectedPhotoIds.includes(photo.id);
  const targetIds = inMultiSelection ? selectedPhotoIds : [photo.id];
  const validTargetIds = targetIds.filter((id) => photosById[id] && !photosById[id].missing);

  return (
    <div
      ref={menuRef}
      id="context-menu"
      className="context-menu"
      style={{ left, top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {inMultiSelection ? (
        <button
          className="ctx-item"
          disabled={validTargetIds.length === 0}
          onClick={() => {
            composeFromPhotos(validTargetIds);
            close();
          }}
        >
          <span className="ctx-left">
            <Sparkles size={14} /> Auto-Arrange {validTargetIds.length} Selected Photos
          </span>
        </button>
      ) : (
        <>
          <button
            className="ctx-item"
            disabled={Boolean(photo.missing)}
            onClick={() => {
              addFrameWithPhoto(photo.id);
              close();
            }}
          >
            <span className="ctx-left">
              <Plus size={14} /> Place in New Frame
            </span>
          </button>
          <button
            className="ctx-item"
            disabled={!selectedFrameId || Boolean(photo.missing)}
            onClick={() => {
              if (selectedFrameId) placePhotoInFrame(selectedFrameId, photo.id);
              close();
            }}
          >
            <span className="ctx-left">
              <ArrowLeftRight size={14} /> Replace Selected Frame
            </span>
          </button>
        </>
      )}
      <div className="ctx-sep" />
      <button
        className="ctx-item"
        onClick={() => { void reindexLibrary(); close(); }}
      >
        <span className="ctx-left">
          <RefreshCw size={14} /> Rescan Library (EXIF / Stars)
        </span>
        <span className="ctx-shortcut">Ctrl+Shift+P</span>
      </button>
      <button
        className="ctx-item"
        onClick={() => {
          navigator.clipboard?.writeText(photo.absolutePath).catch(() => {});
          pushToast('Copied file path');
          close();
        }}
      >
        <span className="ctx-left">
          <Copy size={14} /> Copy File Path
        </span>
      </button>
      <div className="ctx-sep" />
      <button
        className="ctx-item danger"
        onClick={() => {
          requestDeletePhotos(targetIds);
          close();
        }}
      >
        <span className="ctx-left">
          <Trash2 size={14} />{' '}
          {inMultiSelection
            ? `Remove ${targetIds.length} Selected from Library…`
            : 'Remove from Library…'}
        </span>
        <span className="ctx-shortcut">Del</span>
      </button>
      <div className="ctx-sep" />
      <div style={{ padding: '4px 9px', fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>
        {photo.width}×{photo.height} px • {photo.format.toUpperCase()}
        {photo.rating > 0 ? ` • ${photo.rating}★` : ''}
        {photo.hasEmbeddedProfile ? ' • Color-managed' : ''}
      </div>
    </div>
  );
};
