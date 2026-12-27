import React, { useMemo } from 'react';
import { Files, Images, LayoutGrid, Lock, SlidersHorizontal } from 'lucide-react';
import { computeImageTransform, getDpiStatus } from '@shared/geometry';
import { canvasToPixels, formatLength } from '@shared/presets';
import { useCollage, type WorkspaceZone } from '../state/store';

const ZONES: Array<{
  id: WorkspaceZone;
  key: string;
  label: string;
  Icon: typeof Images;
}> = [
  { id: 'tray', key: '1', label: 'Library', Icon: Images },
  { id: 'canvas', key: '2', label: 'Canvas', Icon: LayoutGrid },
  { id: 'inspector', key: '3', label: 'Inspector', Icon: SlidersHorizontal },
  { id: 'pages', key: '4', label: 'Pages', Icon: Files },
];

export const StatusBar: React.FC = () => {
  const {
    doc,
    photosById,
    selectedFrame,
    selectedFrameIds,
    editingFrameId,
    swapSourceFrameId,
    placementPhotoIds,
    activeZone,
    setActiveZone,
    activePageLocked,
    settings,
    setActiveModal,
  } = useCollage();

  const pixels = useMemo(() => canvasToPixels(doc.canvas), [doc.canvas]);

  const lowDpiCount = useMemo(() => {
    let count = 0;
    for (const f of doc.frames) {
      if (!f.image) continue;
      const p = photosById[f.image.photoId];
      if (!p || p.missing) continue;
      const t = computeImageTransform(f, doc.canvas, p.width, p.height);
      if (getDpiStatus(t.effectiveDpi, settings.dpiWarnThreshold, settings.dpiInfoThreshold) === 'warning') {
        count++;
      }
    }
    return count;
  }, [doc.canvas, doc.frames, photosById, settings.dpiInfoThreshold, settings.dpiWarnThreshold]);

  const modeLabel = activePageLocked
    ? 'Page Locked'
    : placementPhotoIds && placementPhotoIds.length > 0
      ? 'Placement Mode'
      : editingFrameId
        ? 'Image Crop Mode'
        : swapSourceFrameId
          ? 'Swap Pick Mode'
          : selectedFrameIds.length > 1
            ? `${selectedFrameIds.length} Frames Selected`
            : selectedFrame
              ? 'Frame Mode'
              : null;

  return (
    <footer className="statusbar">
      <div className="statusbar-group">
        <div className="zone-crumbs" role="group" aria-label="Workspace focus zones">
          {ZONES.map((z) => (
            <button
              key={z.id}
              type="button"
              className={`zone-crumb ${activeZone === z.id ? 'active' : ''}`}
              onClick={() => setActiveZone(z.id, { focusControl: true })}
              title={`Focus ${z.label} (${z.key} or Ctrl+${z.key})`}
            >
              <z.Icon size={12} aria-hidden="true" />
              {z.label}
              <span className="status-kbd zone-crumb-key">{z.key}</span>
            </button>
          ))}
        </div>
        {modeLabel && (
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
            className={
              editingFrameId || swapSourceFrameId || (placementPhotoIds && placementPhotoIds.length > 0)
                ? 'status-badge-active'
                : undefined
            }
          >
            {activePageLocked && <Lock size={12} className="lock-icon" />}
            {modeLabel}
          </span>
        )}
        <span className="mono">
          {formatLength(doc.canvas.widthMm, settings.units, doc.canvas.dpi)} ×{' '}
          {formatLength(doc.canvas.heightMm, settings.units, doc.canvas.dpi)}
        </span>
        <span className="mono">
          {pixels.widthPx}×{pixels.heightPx} px @ {doc.canvas.dpi} DPI
        </span>
        {settings.showDpiWarnings && lowDpiCount > 0 && (
          <span className="status-badge-warn">
            {lowDpiCount} low-DPI frame{lowDpiCount === 1 ? '' : 's'}
          </span>
        )}
      </div>

      <div className="statusbar-group">
        <span>
          Snap: <strong>{settings.snapEnabled ? 'On' : 'Off'}</strong> (hold{' '}
          <span className="status-kbd">Shift</span>/<span className="status-kbd">Ctrl</span> to bypass)
        </span>
        <button
          className="btn btn-ghost btn-sm"
          style={{ height: 20, padding: '0 4px', fontSize: 'var(--text-label)' }}
          onClick={() => setActiveModal('shortcuts')}
        >
          <span className="status-kbd">?</span> Shortcuts
        </button>
      </div>
    </footer>
  );
};
