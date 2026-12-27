import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, FileCheck2, X } from 'lucide-react';
import { computeImageTransform, getDpiStatus } from '@shared/geometry';
import { DPI_OPTIONS, canvasToPixels } from '@shared/presets';
import type { ChromaSubsampling, ExportFormat } from '@shared/types';
import { exportBatchApi, exportCollageApi } from '../../api/client';
import { useCollage } from '../../state/store';

const FORMAT_META: Array<{ id: ExportFormat; label: string; desc: string }> = [
  { id: 'jpeg', label: 'JPEG', desc: 'Best for printing & sharing (configurable 4:4:4 chroma)' },
  { id: 'pdf', label: 'PDF', desc: 'Print-ready exact physical page dimensions' },
  { id: 'png', label: 'PNG', desc: 'Lossless sRGB raster image' },
  { id: 'tiff', label: 'TIFF', desc: 'Archival lossless print master (LZW)' },
  { id: 'webp', label: 'WebP', desc: 'Compact web & screen format (sRGB pixels, no print DPI)' },
];

export const ExportModal: React.FC = () => {
  const { activeModal, setActiveModal, doc, photos, photosById, settings, pushToast, pages } = useCollage();
  const [scope, setScope] = useState<'page' | 'all'>('page');
  const [format, setFormat] = useState<ExportFormat>('jpeg');
  const [quality, setQuality] = useState(95);
  const [chroma, setChroma] = useState<ChromaSubsampling>('4:4:4');
  const [dpi, setDpi] = useState<number>(doc.canvas.dpi);
  const [filename, setFilename] = useState<string>(doc.title || 'collage');
  const [saveToPath, setSaveToPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeModal === 'export') {
      setDpi(doc.canvas.dpi);
      setFilename(doc.title || 'collage');
      setError(null);
    }
  }, [activeModal, doc.canvas.dpi, doc.title]);

  const pixels = useMemo(
    () => canvasToPixels({ widthMm: doc.canvas.widthMm, heightMm: doc.canvas.heightMm, dpi }),
    [doc.canvas.heightMm, doc.canvas.widthMm, dpi]
  );

  const isBatchAll = scope === 'all' && pages.length > 1;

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

  const handleExport = async () => {
    setBusy(true);
    setError(null);
    try {
      if (isBatchAll) {
        const batch = await exportBatchApi(pages, photos, {
          format,
          quality,
          chromaSubsampling: chroma,
          dpi,
          filename,
          saveToPath: saveToPath.trim() || undefined,
        });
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
      const res = await exportCollageApi(doc, photos, {
        format,
        quality,
        chromaSubsampling: chroma,
        dpi,
        filename,
        saveToPath: saveToPath.trim() || undefined,
      });

      if (res.savedPath) {
        pushToast(`Saved ${res.widthPx}×${res.heightPx}px to ${res.savedPath}`, 'success');
      } else if (res.blob) {
        const url = URL.createObjectURL(res.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.filename || `${filename}.${format === 'jpeg' ? 'jpg' : format}`;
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

          {busy && (
            <div className="export-progress" role="progressbar" aria-label="Exporting">
              <i />
            </div>
          )}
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
              <span style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>leave blank to download</span>
            </span>
            <input
              className="input mono"
              value={saveToPath}
              onChange={(e) => setSaveToPath(e.target.value)}
              placeholder={
                isBatchAll
                  ? '/home/antigravity/collage-editor/collage-pages.zip'
                  : '/home/antigravity/collage-editor/output.jpg'
              }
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
