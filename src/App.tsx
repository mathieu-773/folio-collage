import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Minimize2, X } from 'lucide-react';
import { CanvasWorkspace } from './components/CanvasWorkspace';
import { ContextMenu } from './components/ContextMenu';
import { CommandPalette } from './components/CommandPalette';
import { InspectorPanel } from './components/InspectorPanel';
import { MediaTray } from './components/MediaTray';
import { PageStrip } from './components/PageStrip';
import { ProjectPicker } from './components/ProjectPicker';
import { StatusBar } from './components/StatusBar';
import { TopBar } from './components/TopBar';
import { TrayQuickLook } from './components/TrayQuickLook';
import { BlockedActionModal } from './components/modals/BlockedActionModal';
import { ConfirmDeletePhotosModal } from './components/modals/ConfirmDeletePhotosModal';
import { ExportModal } from './components/modals/ExportModal';
import { FolderBrowserModal } from './components/modals/FolderBrowserModal';
import { RelinkModal } from './components/modals/RelinkModal';
import { SettingsModal } from './components/modals/SettingsModal';
import { ShortcutsModal } from './components/modals/ShortcutsModal';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { CollageProvider, useCollage } from './state/store';
import { inspectFileApi, isTauri, scanFolderApi } from './api/client';

const StudioShell: React.FC = () => {
  useKeyboardShortcuts();
  const {
    fullscreen,
    toggleFullscreen,
    ui,
    updateUi,
    missingPhotos,
    currentProjectId,
    diskConflict,
    saveError,
    forceSaveOverDisk,
    reloadProjectFromDisk,
    saveNow,
    setActiveModal,
    setLibrary,
    pushToast,
    placePhotoInFrame,
    addFrameWithPhoto,
    pickerOpen,
  } = useCollage();

  const missingKey = useMemo(
    () =>
      missingPhotos.length
        ? `${currentProjectId ?? ''}:${missingPhotos.map((p) => p.id).sort().join(',')}`
        : '',
    [currentProjectId, missingPhotos]
  );
  const [dismissedMissingKey, setDismissedMissingKey] = useState('');

  // Keep latest callbacks & picker state in refs so Tauri drag/drop listener never uses stale closures.
  const dragCtxRef = useRef({
    pickerOpen,
    setLibrary,
    pushToast,
    placePhotoInFrame,
    addFrameWithPhoto,
  });
  dragCtxRef.current = {
    pickerOpen,
    setLibrary,
    pushToast,
    placePhotoInFrame,
    addFrameWithPhoto,
  };

  // Native OS file/folder drop (Tauri): paths, not File objects.
  // Hover feedback + drop-onto-frame targeting via the event position.
  const [osDrag, setOsDrag] = useState<null | {
    kind: 'tray' | 'frame' | 'canvas' | 'other';
    frameId?: string;
    rect?: { left: number; top: number; width: number; height: number };
    label: string;
  }>(null);
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    const zoneAt = (pos: { x: number; y: number }) => {
      const dpr = window.devicePixelRatio || 1;
      const x = pos.x / dpr;
      const y = pos.y / dpr;
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      const frameEl = el?.closest('[data-frame-id]') as HTMLElement | null;
      if (frameEl?.dataset.frameId) {
        const r = frameEl.getBoundingClientRect();
        return { kind: 'frame' as const, frameId: frameEl.dataset.frameId, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, label: 'Drop to place in this frame' };
      }
      const trayEl = el?.closest('.media-panel') as HTMLElement | null;
      if (trayEl) {
        const r = trayEl.getBoundingClientRect();
        return { kind: 'tray' as const, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, label: 'Drop to import photos' };
      }
      const paperEl = document.getElementById('collage-paper');
      if (paperEl) {
        const r = paperEl.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          return { kind: 'canvas' as const, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, label: 'Drop to add as new frame' };
        }
      }
      return { kind: 'other' as const, label: 'Drop to import photos' };
    };
    void (async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      unlisten = await getCurrentWebview().onDragDropEvent(async (event) => {
        const ctx = dragCtxRef.current;
        if (ctx.pickerOpen) {
          setOsDrag(null);
          return;
        }
        const payload = event.payload;
        if (payload.type === 'enter' || payload.type === 'over') {
          setOsDrag(zoneAt(payload.position));
          return;
        }
        if (payload.type === 'leave') {
          setOsDrag(null);
          return;
        }
        if (payload.type !== 'drop') return;
        const zone = zoneAt(payload.position);
        setOsDrag(null);
        const photos = [];
        for (const path of payload.paths) {
          try {
            photos.push(await inspectFileApi(path));
          } catch {
            try {
              const res = await scanFolderApi(path, true);
              photos.push(...res.photos);
            } catch { /* not an image or folder */ }
          }
        }
        if (photos.length > 0 && !dragCtxRef.current.pickerOpen) {
          dragCtxRef.current.setLibrary(photos, undefined, true);
          if (zone.kind === 'frame' && zone.frameId) {
            dragCtxRef.current.placePhotoInFrame(zone.frameId, photos[0].id);
            dragCtxRef.current.pushToast(photos.length > 1 ? `Placed 1 photo, imported ${photos.length}` : 'Photo placed in frame', 'success');
          } else if (zone.kind === 'canvas' && zone.rect) {
            const dpr = window.devicePixelRatio || 1;
            const nx = (payload.position.x / dpr - zone.rect.left) / Math.max(1, zone.rect.width);
            const ny = (payload.position.y / dpr - zone.rect.top) / Math.max(1, zone.rect.height);
            dragCtxRef.current.addFrameWithPhoto(photos[0].id, Math.max(0, Math.min(1, nx)), Math.max(0, Math.min(1, ny)));
            dragCtxRef.current.pushToast(`Imported ${photos.length} photo(s)`, 'success');
          } else {
            dragCtxRef.current.pushToast(`Imported ${photos.length} photo(s)`, 'success');
          }
        }
      });
    })();
    return () => unlisten?.();
  }, []);

  const [resizingTray, setResizingTray] = useState(false);
  const startXRef = useRef(0);
  const startWRef = useRef(ui.trayWidth);

  const onStartResize = (e: React.PointerEvent) => {
    e.preventDefault();
    startXRef.current = e.clientX;
    startWRef.current = ui.trayWidth;
    setResizingTray(true);

    const onMove = (ev: PointerEvent) => {
      const next = Math.max(220, Math.min(480, startWRef.current + (ev.clientX - startXRef.current)));
      updateUi({ trayWidth: next });
    };
    const onUp = () => {
      setResizingTray(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div className="app-shell">
      {!fullscreen && <TopBar />}

      {fullscreen && (
        <div className="fullscreen-bar">
          <span>Fullscreen Preview</span>
          <button className="btn btn-sm" onClick={toggleFullscreen}>
            <Minimize2 size={13} />
            Exit (F / Esc)
          </button>
        </div>
      )}

      {!fullscreen && (diskConflict || saveError) && (
        <div className="conflict-banner" role="alert">
          <div className="missing-banner-left">
            <AlertTriangle size={15} color="var(--danger)" />
            <span>
              {diskConflict
                ? "Project changed on disk. Autosave is paused so your edits aren't lost."
                : `Autosave failed: ${saveError}`}
            </span>
          </div>
          <div className="conflict-banner-actions">
            {diskConflict ? (
              <>
                <button
                  id="btn-conflict-keep-mine"
                  className="btn btn-sm btn-primary"
                  onClick={() => void forceSaveOverDisk()}
                >
                  Keep My Edits &amp; Save
                </button>
                <button
                  id="btn-conflict-reload-disk"
                  className="btn btn-sm"
                  onClick={() => void reloadProjectFromDisk({ force: true })}
                >
                  Reload Disk Version
                </button>
              </>
            ) : (
              <button className="btn btn-sm" onClick={() => void saveNow()}>
                Retry Save
              </button>
            )}
          </div>
        </div>
      )}

      {!fullscreen && missingPhotos.length > 0 && dismissedMissingKey !== missingKey && (
        <div className="missing-banner">
          <div className="missing-banner-left">
            <AlertTriangle size={15} color="var(--warn)" />
            <span>
              <strong>{missingPhotos.length}</strong> photo{missingPhotos.length === 1 ? ' is' : 's are'} missing from disk.
            </span>
          </div>
          <div className="missing-banner-actions">
            <button className="btn btn-sm" onClick={() => setActiveModal('relink')}>
              Relink Missing Photos…
            </button>
            <button
              id="btn-dismiss-missing-banner"
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="Dismiss missing photos warning"
              title="Dismiss"
              onClick={() => setDismissedMissingKey(missingKey)}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      <div className="workbench">
        {!fullscreen && <MediaTray />}
        {!fullscreen && !ui.leftCollapsed && (
          <div
            className={`panel-resizer ${resizingTray ? 'active' : ''}`}
            onPointerDown={onStartResize}
            title="Drag to resize Media Tray"
          />
        )}

        {!fullscreen && ui.leftCollapsed && (
          <button
            className="edge-reopen-btn left"
            title="Show Media Tray (,)"
            onClick={() => updateUi({ leftCollapsed: false })}
          >
            <ChevronRight size={14} />
          </button>
        )}

        <div className="canvas-column">
          <CanvasWorkspace />
          {!fullscreen && <PageStrip />}
        </div>

        {!fullscreen && ui.rightCollapsed && (
          <button
            className="edge-reopen-btn right"
            title="Show Inspector (.)"
            onClick={() => updateUi({ rightCollapsed: false })}
          >
            <ChevronLeft size={14} />
          </button>
        )}

        {!fullscreen && <InspectorPanel />}
      </div>

      {!fullscreen && <StatusBar />}

      {osDrag?.rect && (
        <div
          className="os-drop-overlay"
          style={{ left: osDrag.rect.left, top: osDrag.rect.top, width: osDrag.rect.width, height: osDrag.rect.height }}
        >
          <span>{osDrag.label}</span>
        </div>
      )}
      <ProjectPicker />
      <ContextMenu />
      <CommandPalette />
      <FolderBrowserModal />
      <ExportModal />
      <SettingsModal />
      <ShortcutsModal />
      <RelinkModal />
      <ConfirmDeletePhotosModal />
      <BlockedActionModal />
      <TrayQuickLook />
    </div>
  );
};

export const App: React.FC = () => (
  <CollageProvider>
    <StudioShell />
  </CollageProvider>
);

export default App;
