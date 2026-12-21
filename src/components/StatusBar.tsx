import React, { useMemo } from 'react';
import { computeImageTransform, getDpiStatus } from '@shared/geometry';
import { canvasToPixels, formatLength } from '@shared/presets';
import { useCollage } from '../state/store';

export const StatusBar: React.FC = () => {
  const {
    doc,
    photosById,
    selectedFrame,
    editingFrameId,
    swapSourceFrameId,
    settings,
    toasts,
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

  const modeLabel = editingFrameId
    ? 'Image Crop Mode'
    : swapSourceFrameId
      ? 'Swap Pick Mode'
      : selectedFrame
        ? 'Frame Mode'
        : 'Ready';

  return (
    <>
      <footer className="statusbar">
        <div className="statusbar-group">
          <span>
            <span className="status-dot" />
            <span className={editingFrameId || swapSourceFrameId ? 'status-badge-active' : ''}>
              {modeLabel}
            </span>
          </span>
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
            style={{ height: 20, padding: '0 4px', fontSize: 10.5 }}
            onClick={() => setActiveModal('shortcuts')}
          >
            <span className="status-kbd">?</span> Shortcuts
          </button>
        </div>
      </footer>

      {toasts.length > 0 && (
        <div className="toast-container" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.tone}`}>
              {t.message}
            </div>
          ))}
        </div>
      )}
    </>
  );
};
