import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, FileCheck2, X } from 'lucide-react';
import { computeImageTransform, getDpiStatus } from '@shared/geometry';
import { DPI_OPTIONS, canvasToPixels } from '@shared/presets';
import type { ChromaSubsampling, ExportFormat } from '@shared/types';
import { exportBatchApi, exportCollageApi, isTauri, type ExportProgressEvent } from '../../api/client';
import { useCollage } from '../../state/store';

const FORMAT_META: Array<{ id: ExportFormat; label: string; desc: string }> = [
  { id: 'jpeg', label: 'JPEG', desc: 'Best for printing & sharing (configurable 4:4:4 chroma)' },
  { id: 'pdf', label: 'PDF', desc: 'Print-ready exact physical page dimensions' },
  { id: 'png', label: 'PNG', desc: 'Lossless sRGB raster image' },
  { id: 'tiff', label: 'TIFF', desc: 'Archival lossless print master (LZW)' },
  { id: 'webp', label: 'WebP', desc: 'Compact web & screen format (sRGB pixels, no print DPI)' },
];

const EXT_MAP: Record<ExportFormat, string> = {
  jpeg: 'jpg',
  png: 'png',
  tiff: 'tif',
  webp: 'webp',
  pdf: 'pdf',
};

export const ExportModal: React.FC = () => {
  const { activeModal, setActiveModal, doc, photos, photosById, settings, pushToast, pages } = useCollage();
  const [scope, setScope] = useState<'page' | 'all'>('page');
  const [format, setFormat] = useState<ExportFormat>('jpeg');
  const [quality, setQuality] = useState(95);
  const [chroma, setChroma] = useState<ChromaSubsampling>('4:4:4');
  const [dpi, setDpi] = useState<number>(doc.canvas.dpi);
  const [filename, setFilename] = useState<string>(doc.title || 'collage');
  const [saveToPath, setSaveToPath] = useState('');
  const [defaultDir, setDefaultDir] = useState<string>('~/Pictures');
  const [progress, setProgress] = useState<ExportProgressEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeModal === 'export') {
      setDpi(doc.canvas.dpi);
      setFilename(doc.title || 'collage');
      setError(null);
      setProgress(null);
      if (isTauri) {
        let alive = true;
        void (async () => {
          try {
            const pathApi = await import('@tauri-apps/api/path');
            const dir =
              (await pathApi.pictureDir().catch(() => null)) ||
              (await pathApi.documentDir().catch(() => null)) ||
              (await pathApi.homeDir().catch(() => null));
            if (alive && dir) {
              setDefaultDir(dir.replace(/\/+$/, ''));
            }
          } catch {
            // keep ~/Pictures fallback
          }
        })();
        return () => {
          alive = false;
        };
      }
    }
  }, [activeModal, doc.canvas.dpi, doc.title]);

  const pixels = useMemo(
    () => canvasToPixels({ widthMm: doc.canvas.widthMm, heightMm: doc.canvas.heightMm, dpi }),
    [doc.canvas.heightMm, doc.canvas.widthMm, dpi]
  );

  const isBatchAll = scope === 'all' && pages.length > 1;
  const safeBase = useMemo(
    () => (filename || doc.title || 'collage').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim() || 'collage',
    [doc.title, filename]
  );
  const placeholderPath = `${defaultDir}/${isBatchAll ? `${safeBase}-pages.zip` : `${safeBase}.${EXT_MAP[format]}`}`;

  const warnings = useMemo(() => {
    const missing: string[] = [];
    const lowDpi: Array<{ name: string; dpi: number }> = [];
    const targets = isBatchAll
      ? pages.map((pg) => ({ label: pg.name, doc: pg.document }))
      : [{ label: '', doc }];

    for (const target of targets) {
      const prefix = target.label ? `[${target.label}] ` : '';
      for (const f of target.doc.frames) {
        if (!f.image) continue;
        const p = photosById[f.image.photoId];
        if (!p || p.missing) {
          missing.push(`${prefix}${p?.filename || 'Unknown photo'}`);
          continue;
        }
        const t = computeImageTransform(f, target.doc.canvas, p.width, p.height);
        const effAtExport = t.effectiveDpi;
        if (getDpiStatus(effAtExport, settings.dpiWarnThreshold, settings.dpiInfoThreshold) === 'warning') {
          lowDpi.push({ name: `${prefix}${p.filename}`, dpi: Math.round(effAtExport) });
        }
      }
    }
    return { missing, lowDpi };
  }, [doc, isBatchAll, pages, photosById, settings.dpiInfoThreshold, settings.dpiWarnThreshold]);

  if (activeModal !== 'export') return null;

  const progressPct = progress
    ? progress.stage === 'packaging'
      ? 99
      : progress.totalFrames > 0
        ? Math.min(98, Math.round((progress.completedFrames / progress.totalFrames) * 100))
        : Math.min(98, Math.round(((progress.currentPage - 1) / Math.max(1, progress.totalPages)) * 100))
    : 0;

  const progressLabel = progress
    ? progress.stage === 'packaging'
      ? 'Writing ZIP…'
      : progress.stage === 'encoding'
        ? isBatchAll
          ? `Encoding page ${progress.currentPage}/${progress.totalPages}${progress.pageName ? ` · ${progress.pageName}` : ''}…`
          : `Encoding ${format.toUpperCase()}…`
        : isBatchAll
          ? `Page ${progress.currentPage}/${progress.totalPages}${progress.pageName ? ` · ${progress.pageName}` : ''} · ${progress.completedFrames}/${progress.totalFrames} photos`
          : `Rendering ${progress.completedFrames}/${progress.totalFrames} photos…`
    : '';

  const handleExport = async () => {
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      if (isBatchAll) {
        const batch = await exportBatchApi(
          pages,
          photos,
          {
            format,
            quality,
            chromaSubsampling: chroma,
            dpi,
            filename,
            saveToPath: saveToPath.trim() || undefined,
          },
          setProgress
        );
        if (batch.savedPath) {
          pushToast(`Saved ${pages.length} pages ZIP to ${batch.savedPath}`, 'success');
        } else if (batch.blob) {
          const url = URL.createObjectURL(batch.blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = batch.filename || 'collage-pages.zip';
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 4000);
          pushToast(`Exported ${pages.length} pages as ${batch.filename || 'ZIP'}`, 'success');
        }
        setActiveModal(null);
        return;
      }
      const res = await exportCollageApi(
        doc,
        photos,
        {
          format,
          quality,
          chromaSubsampling: chroma,
          dpi,
          filename,
          saveToPath: saveToPath.trim() || undefined,
        },
        setProgress
      );

      if (res.savedPath) {
        pushToast(`Saved ${res.widthPx}×${res.heightPx}px to ${res.savedPath}`, 'success');
      } else if (res.blob) {
        const url = URL.createObjectURL(res.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.filename || `${filename}.${EXT_MAP[format]}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
        pushToast(`Exported ${res.widthPx}×${res.heightPx}px ${format.toUpperCase()}`, 'success');
      }
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Export Collage">
        <div className="modal-header">
          <h3 className="modal-title">
            <Download size={17} />
            Export High-Resolution Collage
          </h3>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="callout" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontWeight: 600 }}>Output Dimensions</div>
              <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
                {doc.canvas.widthMm.toFixed(1)} × {doc.canvas.heightMm.toFixed(1)} mm • sRGB color-managed from original files
              </div>
            </div>
            <div className="mono" style={{ fontWeight: 600, fontSize: 'var(--text-body)' }}>
              {pixels.widthPx} × {pixels.heightPx} px
            </div>
          </div>

          {warnings.missing.length > 0 && (
            <div className="callout danger">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <div>
                <strong>{warnings.missing.length} missing photo(s)</strong> will render blank:{' '}
                {warnings.missing.join(', ')}.
              </div>
            </div>
          )}

          {warnings.lowDpi.length > 0 && (
            <div className="callout warn">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <div>
                <strong>Low resolution warning:</strong>{' '}
                {warnings.lowDpi.map((w) => `${w.name} (${w.dpi} DPI)`).join(', ')}.
              </div>
            </div>
          )}

          {busy && progress ? (
            <div className="export-progress-wrap">
              <div className="export-progress-meta">
                <span>{progressLabel}</span>
                <span className="mono">{progressPct}%</span>
              </div>
              <div
                className="export-progress determinate"
                role="progressbar"
                aria-label="Exporting"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPct}
              >
                <div className="export-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          ) : busy ? (
            <div className="export-progress" role="progressbar" aria-label="Exporting">
              <i />
            </div>
          ) : null}
          {error && <div className="callout danger">{error}</div>}

          {pages.length > 1 && (
            <div className="field">
              <span className="field-label">Pages</span>
              <div className="chip-row">
                <button
                  id="export-scope-page"
                  className={`chip ${scope === 'page' ? 'active' : ''}`}
                  style={{ padding: '5px 11px', fontSize: 'var(--text-body)' }}
                  onClick={() => setScope('page')}
                >
                  This page
                </button>
                <button
                  id="export-scope-all"
                  className={`chip ${scope === 'all' ? 'active' : ''}`}
                  style={{ padding: '5px 11px', fontSize: 'var(--text-body)' }}
                  onClick={() => setScope('all')}
                >
                  All {pages.length} pages (ZIP)
                </button>
              </div>
            </div>
          )}

          <div className="field">
            <span className="field-label">Format</span>
            <div className="chip-row">
              {FORMAT_META.map((fm) => (
                <button
                  key={fm.id}
                  id={`export-format-${fm.id}`}
                  className={`chip ${format === fm.id ? 'active' : ''}`}
                  style={{ padding: '5px 11px', fontSize: 'var(--text-body)' }}
                  onClick={() => setFormat(fm.id)}
                >
                  {fm.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
              {FORMAT_META.find((f) => f.id === format)?.desc}
            </div>
          </div>

          <div className="field-grid-2">
            <div className="field">
              <span className="field-label">{isBatchAll ? 'ZIP Base Name' : 'Filename'}</span>
              <input
                className="input"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
              />
            </div>
            <div className="field">
              <span className="field-label">Export DPI</span>
              <select
                className="select mono"
                value={dpi}
                onChange={(e) => setDpi(Number(e.target.value))}
              >
                {DPI_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {d} DPI
                  </option>
                ))}
              </select>
            </div>
          </div>

          {(format === 'jpeg' || format === 'webp' || format === 'pdf') && (
            <div className="field">
              <div className="field-label">
                <span>Quality</span>
                <span className="mono">{quality}%</span>
              </div>
              <input
                id="export-quality-slider"
                className="range"
                type="range"
                min={70}
                max={100}
                step={1}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
              />
              {format === 'jpeg' && (
                <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
                  92–95% is print-identical; 100% creates much larger files
                </div>
              )}
            </div>
          )}

          {format === 'jpeg' && (
            <div className="field">
              <span className="field-label">Chroma Subsampling</span>
              <div className="segmented full">
                <button
                  className={`seg-btn ${chroma === '4:4:4' ? 'active' : ''}`}
                  onClick={() => setChroma('4:4:4')}
                >
                  4:4:4 (Crisp Print)
                </button>
                <button
                  className={`seg-btn ${chroma === '4:2:0' ? 'active' : ''}`}
                  onClick={() => setChroma('4:2:0')}
                >
                  4:2:0 (Smaller File)
                </button>
              </div>
            </div>
          )}

          <div className="field">
            <span className="field-label">
              <span>Optional: Save directly to disk path</span>
              <span style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>
                {isTauri ? 'leave blank for Save dialog' : 'leave blank to download'}
              </span>
            </span>
            <input
              id="export-save-path-input"
              className="input mono"
              value={saveToPath}
              onChange={(e) => setSaveToPath(e.target.value)}
              placeholder={placeholderPath}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-sm" onClick={() => setActiveModal(null)}>
            Cancel
          </button>
          <button
            id="btn-confirm-export"
            className="btn btn-sm btn-primary"
            disabled={busy}
            onClick={() => void handleExport()}
          >
            <FileCheck2 size={14} />
            {busy
              ? 'Rendering full resolution…'
              : isBatchAll
                ? `Export ${pages.length} Pages (ZIP)`
                : `Export ${format.toUpperCase()}`}
          </button>
        </div>
      </div>
    </div>
  );
};
