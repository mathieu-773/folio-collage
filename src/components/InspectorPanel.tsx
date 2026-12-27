import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpToLine,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Crop,
  FlipHorizontal2,
  Info,
  Link2,
  Lock,
  Pencil,
  RotateCcw,
  RotateCw,
  Shuffle,
  Sparkles,
  Trash2,
  Unlink2,
  Unlock,
} from 'lucide-react';
import { clampFrameImage, computeImageTransform, getDpiStatus } from '@shared/geometry';
import {
  BACKGROUND_SWATCHES,
  CANVAS_PRESETS,
  DPI_OPTIONS,
  FRAME_ASPECT_PRESETS,
  RATIO_COMBO_PRESETS,
  canvasToPixels,
  formatActualAspectRatio,
  matchCanvasPreset,
  mmToUnit,
  unitToMm,
} from '@shared/presets';
import { LAYOUT_TEMPLATES, buildTemplateSlots, templateFit } from '@shared/templates';
import { clampTemplateRange, templateInRange } from '../state/templateFilter';
import type { CanvasConfig, Frame, Unit } from '@shared/types';
import { getImageUrl } from '../api/client';
import { useCollage } from '../state/store';

const Disclosure: React.FC<{
  title: string;
  open: boolean;
  onToggle: () => void;
  rightSlot?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, open, onToggle, rightSlot, children }) => (
  <div className="disclosure">
    <button type="button" className="disclosure-trigger" onClick={onToggle}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {title}
      </span>
      {rightSlot}
    </button>
    {open && <div className="disclosure-body">{children}</div>}
  </div>
);


const PageSetupSection: React.FC<{
  canvas: CanvasConfig;
  onUpdate: (patch: Partial<CanvasConfig>, label?: string, coalesceKey?: string) => void;
  unit: Unit;
  onUnitChange: (unit: Unit) => void;
}> = ({ canvas, onUpdate, unit, onUnitChange }) => {
  const [pageMode, setPageMode] = useState<'presets' | 'custom' | null>(null);
  const pixels = canvasToPixels(canvas);
  return (
    <>
{/* Page Size & DPI */}
<div className="inspector-section">
  <div className="section-title">
    <span>Format & DPI</span>
    <span className="mono" style={{ fontSize: 'var(--text-micro)' }}>
      {pixels.widthPx} × {pixels.heightPx} px
    </span>
  </div>
  {(() => {
    const matchedPreset = matchCanvasPreset(canvas);
    const showCustom = pageMode === 'custom' || (pageMode === null && !matchedPreset);
    const landscape = canvas.widthMm >= canvas.heightMm;
    const isSquare = Math.abs(canvas.widthMm - canvas.heightMm) < 0.5;
    const setOrientation = (land: boolean) => {
      if (land === landscape || isSquare) return;
      onUpdate(
        { widthMm: canvas.heightMm, heightMm: canvas.widthMm },
        land ? 'Landscape orientation' : 'Portrait orientation'
      );
    };
    const printPresets = CANVAS_PRESETS.filter((p) => p.category === 'Print');
    const isoPresets = CANVAS_PRESETS.filter((p) => p.category === 'ISO Paper');
    const ratioPresets = CANVAS_PRESETS.filter((p) => p.category === 'Aspect Ratio');
    const applyPreset = (id: string) => {
      const pr = CANVAS_PRESETS.find((x) => x.id === id);
      if (!pr) return;
      const shortSide = Math.min(pr.widthMm, pr.heightMm);
      const longSide = Math.max(pr.widthMm, pr.heightMm);
      const nextW = shortSide === longSide ? shortSide : landscape ? longSide : shortSide;
      const nextH = shortSide === longSide ? shortSide : landscape ? shortSide : longSide;
      setPageMode('presets');
      onUpdate(
        { id: pr.id, name: pr.name, widthMm: nextW, heightMm: nextH, dpi: pr.defaultDpi },
        `Canvas preset ${pr.name}`
      );
    };
    return (
      <>
        <div className="segmented full" role="tablist" aria-label="Page size mode">
          <button
            id="page-mode-presets"
            type="button"
            role="tab"
            aria-selected={!showCustom}
            className={`seg-btn ${!showCustom ? 'active' : ''}`}
            onClick={() => setPageMode('presets')}
          >
            Presets
          </button>
          <button
            id="page-mode-custom"
            type="button"
            role="tab"
            aria-selected={showCustom}
            className={`seg-btn ${showCustom ? 'active' : ''}`}
            onClick={() => setPageMode('custom')}
          >
            Custom
          </button>
        </div>

        {!showCustom ? (
          <div style={{ display: 'flex', gap: 6 }}>
            <select
              id="canvas-preset-select"
              className="select"
              style={{ flex: 1, minWidth: 0 }}
              value={matchedPreset?.id ?? '__custom__'}
              onChange={(e) => applyPreset(e.target.value)}
            >
              {!matchedPreset && (
                <option value="__custom__" disabled>
                  Custom ({Math.round(canvas.widthMm)} × {Math.round(canvas.heightMm)} mm)
                </option>
              )}
              <optgroup label="Photo Prints">
                {printPresets.map((pr) => (
                  <option key={pr.id} value={pr.id}>{pr.name} ({pr.label})</option>
                ))}
              </optgroup>
              <optgroup label="ISO Paper">
                {isoPresets.map((pr) => (
                  <option key={pr.id} value={pr.id}>{pr.name} ({pr.label})</option>
                ))}
              </optgroup>
              <optgroup label="Aspect Ratios">
                {ratioPresets.map((pr) => (
                  <option key={pr.id} value={pr.id}>{pr.name} ({pr.label})</option>
                ))}
              </optgroup>
            </select>
            <div className="segmented" role="group" aria-label="Orientation">
              <button
                id="canvas-orient-portrait"
                type="button"
                className={`seg-btn ${!isSquare && !landscape ? 'active' : ''}`}
                disabled={isSquare}
                title={isSquare ? 'Square format' : 'Portrait'}
                onClick={() => setOrientation(false)}
              >
                <span className="orient-icon portrait" />
              </button>
              <button
                id="canvas-orient-landscape"
                type="button"
                className={`seg-btn ${!isSquare && landscape ? 'active' : ''}`}
                disabled={isSquare}
                title={isSquare ? 'Square format' : 'Landscape'}
                onClick={() => setOrientation(true)}
              >
                <span className="orient-icon landscape" />
              </button>
            </div>
          </div>
        ) : (
          <div className="custom-size-row">
            <label className="custom-size-field">
              <span>W</span>
              <input
                id="canvas-custom-w"
                className="input mono"
                type="number"
                min={1}
                step={unit === 'in' ? 0.1 : unit === 'cm' ? 0.1 : 1}
                value={Number(mmToUnit(canvas.widthMm, unit, canvas.dpi).toFixed(unit === 'mm' ? 0 : 2))}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v > 0) onUpdate({ id: 'custom', name: 'Custom', widthMm: Math.max(10, unitToMm(v, unit, canvas.dpi)) }, 'Resize canvas width', 'cw');
                }}
              />
            </label>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              disabled={isSquare}
              title="Swap W and H"
              onClick={() => setOrientation(!landscape)}
            >
              <ArrowLeftRight size={13} />
            </button>
            <label className="custom-size-field">
              <span>H</span>
              <input
                id="canvas-custom-h"
                className="input mono"
                type="number"
                min={1}
                step={unit === 'in' ? 0.1 : unit === 'cm' ? 0.1 : 1}
                value={Number(mmToUnit(canvas.heightMm, unit, canvas.dpi).toFixed(unit === 'mm' ? 0 : 2))}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v > 0) onUpdate({ id: 'custom', name: 'Custom', heightMm: Math.max(10, unitToMm(v, unit, canvas.dpi)) }, 'Resize canvas height', 'ch');
                }}
              />
            </label>
            <select
              className="select"
              style={{ width: 62 }}
              value={unit}
              aria-label="Unit"
              onChange={(e) => onUnitChange(e.target.value as Unit)}
            >
              <option value="mm">mm</option>
              <option value="cm">cm</option>
              <option value="in">in</option>
            </select>
          </div>
        )}

        <div className="field">
          <span className="field-label">Print DPI</span>
          <select
            id="canvas-dpi-select"
            className="select mono"
            value={canvas.dpi}
            onChange={(e) => onUpdate({ dpi: Number(e.target.value) }, 'Change DPI')}
          >
            {DPI_OPTIONS.map((d) => (
              <option key={d} value={d}>{d} DPI</option>
            ))}
          </select>
        </div>
      </>
    );
  })()}
</div>

{/* Background & Uniform Gutter/Margin */}
<div className="inspector-section">
  <div className="section-title">
    <span>Background & Spacing</span>
  </div>

  <div className="swatch-row">
    {BACKGROUND_SWATCHES.map((s) => (
      <button
        key={s.value}
        className={`swatch-btn ${
          canvas.backgroundColor.toLowerCase() === s.value.toLowerCase() ? 'active' : ''
        }`}
        style={{ background: s.value }}
        title={s.label}
        onClick={() => onUpdate({ backgroundColor: s.value }, 'Change background')}
      />
    ))}
    {/* Custom colour: rainbow circle + pencil, opens native picker.
        Active ring when the current background is not a preset swatch;
        centre dot shows the chosen custom colour. */}
    <label
      className={`swatch-btn swatch-custom ${
        BACKGROUND_SWATCHES.some(
          (sw) => sw.value.toLowerCase() === canvas.backgroundColor.toLowerCase()
        ) ? '' : 'active'
      }`}
      title="Custom background color…"
    >
      <span
        className="swatch-custom-centre"
        style={
          BACKGROUND_SWATCHES.some(
            (sw) => sw.value.toLowerCase() === canvas.backgroundColor.toLowerCase()
          ) ? undefined : { background: canvas.backgroundColor }
        }
      >
        <Pencil size={10} strokeWidth={2.5} />
      </span>
      <input
        type="color"
        className="color-input-native"
        aria-label="Custom background color"
        value={canvas.backgroundColor}
        onChange={(e) =>
          onUpdate({ backgroundColor: e.target.value }, 'Change background', 'bg')
        }
      />
    </label>
  </div>

  <div className="field">
    <div className="field-label">
      <span>{canvas.linkMargins ? 'Gutter & Outer Margin' : 'Gutter Width'}</span>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <span className="mono">{canvas.gutterMm.toFixed(1)} mm</span>
        <button
          className="btn btn-ghost btn-sm btn-icon"
          style={{ width: 20, height: 20 }}
          title={canvas.linkMargins ? 'Unlink outer margin' : 'Link gutter & outer margin'}
          onClick={() =>
            onUpdate(
              { linkMargins: !canvas.linkMargins },
              'Toggle margin link'
            )
          }
        >
          {canvas.linkMargins ? <Link2 size={11} /> : <Unlink2 size={11} />}
        </button>
      </div>
    </div>
    <input
      id="canvas-gutter-slider"
      className="range"
      type="range"
      min={0}
      max={20}
      step={0.5}
      value={canvas.gutterMm}
      onChange={(e) =>
        onUpdate({ gutterMm: Number(e.target.value) }, 'Adjust spacing', 'gutter')
      }
    />
  </div>

  {!canvas.linkMargins && (
    <div className="field">
      <div className="field-label">
        <span>Outer Margin</span>
        <span className="mono">{canvas.outerMarginMm.toFixed(1)} mm</span>
      </div>
      <input
        id="canvas-margin-slider"
        className="range"
        type="range"
        min={0}
        max={30}
        step={0.5}
        value={canvas.outerMarginMm}
        onChange={(e) =>
          onUpdate(
            { outerMarginMm: Number(e.target.value) },
            'Adjust outer margin',
            'margin'
          )
        }
      />
    </div>
  )}

</div>

    </>
  );
};

export const InspectorPanel: React.FC = () => {
  const {
    doc,
    photosById,
    selectedFrame,
    selectedFrameId,
    selectedFrameIds,
    selectedFrames,
    setSelectedFrameId,
    toggleFrameSelection,
    editingFrameId,
    inspectorTab,
    setInspectorTab,
    ui,
    toggleDisclosure,
    updateUi,
    settings,
    updateSettings,
    updateCanvas,
    projectPageSetup,
    activePageSetupOverride,
    updateProjectPageSetup,
    applyProjectSetupToAll,
    resetPageSetup,
    pages,
    applyTemplate,
    generateBsp,
    shuffleHarmonious,
    smartCompose,
    commitDoc,
    setFrameAspect,
    updateSelectedFrames,
    deleteSelectedFrames,
    clearSelectedFramesImages,
    toggleSelectedFramesLock,
    setSelectedFramesAspect,
    toggleMirrorPhoto,
    toggleFrameLock,
    reorderFrame,
    rotateFrameImage90,
    resetFrameImage,
    enterImageEdit,
    startSwapMode,
    clearFrameImage,
    deleteFrame,
    clearAllFrames,
    activeZone,
    setActiveZone,
    inspectorPanelRef,
  } = useCollage();

  const [genCount, setGenCount] = useState<number>(Math.max(2, doc.frames.length || 4));
  // Never let a stale generator count sit below the placed frame count:
  // shuffling with fewer slots than frames used to silently drop photos.
  useEffect(() => {
    setGenCount((c) => Math.max(c, doc.frames.length));
  }, [doc.frames.length]);
  const [pageMode, setPageMode] = useState<'presets' | 'custom' | null>(null);
  const tplCountFloor = Math.min(...LAYOUT_TEMPLATES.map((t) => t.frameCount));
  const tplCountCeil = Math.max(...LAYOUT_TEMPLATES.map((t) => t.frameCount));
  const [tplRange, setTplRange] = useState({ min: tplCountFloor, max: tplCountCeil });
  const visibleTemplates = LAYOUT_TEMPLATES.filter((tpl) =>
    templateInRange(tpl, tplRange),
  );
  const ALLOWED_RATIO_OPTIONS: Array<{ id: string; label: string; value: number }> = [
    { id: '4:3', label: '4:3', value: 4 / 3 },
    { id: '3:4', label: '3:4', value: 3 / 4 },
    { id: '3:2', label: '3:2', value: 3 / 2 },
    { id: '2:3', label: '2:3', value: 2 / 3 },
    { id: '1:1', label: '1:1', value: 1 },
    { id: '16:9', label: '16:9', value: 16 / 9 },
    { id: '9:16', label: '9:16', value: 9 / 16 },
    { id: '5:4', label: '5:4', value: 5 / 4 },
    { id: '4:5', label: '4:5', value: 4 / 5 },
  ];
  const initialCombo =
    RATIO_COMBO_PRESETS.find((r) => r.id === doc.ratioComboId) ?? RATIO_COMBO_PRESETS[0];
  const [customRatios, setCustomRatios] = useState<string[]>(initialCombo.labels);

  const toggleCustomRatio = (label: string) => {
    setCustomRatios((prev) => {
      if (prev.includes(label)) {
        if (prev.length === 1) return prev; // Keep at least 1 active ratio
        return prev.filter((x) => x !== label);
      }
      return [...prev, label];
    });
  };

  const activeAllowedRatioValues = customRatios
    .map((lbl) => ALLOWED_RATIO_OPTIONS.find((o) => o.label === lbl)?.value)
    .filter((v): v is number => typeof v === 'number');

  const pixels = useMemo(() => canvasToPixels(doc.canvas), [doc.canvas]);
  const unit = settings.units;
  const unitSuffix = unit;

  const sortedLayers = useMemo(
    () => [...doc.frames].sort((a, b) => b.zIndex - a.zIndex),
    [doc.frames]
  );

  const selectedPhoto = selectedFrame?.image
    ? photosById[selectedFrame.image.photoId]
    : undefined;
  const selectedTransform =
    selectedFrame?.image && selectedPhoto && !selectedPhoto.missing
      ? computeImageTransform(selectedFrame, doc.canvas, selectedPhoto.width, selectedPhoto.height)
      : null;

  const updateSelectedFrame = (
    updater: (f: Frame) => Frame,
    label: string,
    coalesceKey?: string
  ) => {
    if (!selectedFrameId) return;
    commitDoc((prev) => ({
      ...prev,
      frames: prev.frames.map((f) => {
        if (f.id !== selectedFrameId) return f;
        const next = updater(f);
        const p = next.image ? photosById[next.image.photoId] : undefined;
        return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
      }),
    }), label, coalesceKey);
  };

  const applyRadiusToAllFrames = (radiusMm: number) => {
    commitDoc((prev) => ({
      ...prev,
      frames: prev.frames.map((f) =>
        f.locked ? f : { ...f, cornerRadiusMm: radiusMm }
      ),
    }), 'Apply corner radius to all frames');
  };

  return (
    <aside
      ref={inspectorPanelRef}
      id="inspector-panel"
      className={`inspector-panel ${ui.rightCollapsed ? 'collapsed' : ''} ${activeZone === 'inspector' ? 'zone-active' : ''}`}
      onPointerDown={() => setActiveZone('inspector')}
      aria-label="Inspector"
    >
      <div className="inspector-tabs">
        <div className="segmented full" role="tablist">
          <button
            id="tab-inspector-canvas"
            role="tab"
            aria-selected={inspectorTab === 'canvas'}
            className={`seg-btn ${inspectorTab === 'canvas' ? 'active' : ''}`}
            onClick={() => setInspectorTab('canvas')}
          >
            Canvas
          </button>
          <button
            id="tab-inspector-frame"
            role="tab"
            aria-selected={inspectorTab === 'frame'}
            className={`seg-btn ${inspectorTab === 'frame' ? 'active' : ''}`}
            onClick={() => setInspectorTab('frame')}
          >
            Frame{selectedFrames.length > 1 ? `s (${selectedFrames.length})` : selectedFrame ? '' : ' (None)'}
          </button>
          <button
            id="tab-inspector-project"
            role="tab"
            aria-selected={inspectorTab === 'project'}
            className={`seg-btn ${inspectorTab === 'project' ? 'active' : ''}`}
            onClick={() => setInspectorTab('project')}
          >
            Project
          </button>
        </div>
      </div>

      <div className="panel-scroll">
        {inspectorTab === 'project' ? (
          <>
            <Disclosure
              title="Page Setup"
              open={ui.disclosures.projectPageSetup !== false}
              onToggle={() => toggleDisclosure('projectPageSetup')}
            >
              <PageSetupSection canvas={projectPageSetup} onUpdate={updateProjectPageSetup} unit={unit} onUnitChange={(u) => updateSettings({ units: u })} />
              <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
                {pages.filter((pg) => pg.pageSetupOverride).length} custom page(s) · {pages.filter((pg) => pg.locked).length} locked. New pages inherit this setup.
              </div>
              <button
                className="btn btn-sm btn-primary btn-full"
                onClick={applyProjectSetupToAll}
                title="Overrides custom page setups. Locked pages unchanged."
              >
                Apply to all pages
                <Info size={13} aria-hidden />
              </button>
            </Disclosure>
          </>
        ) : inspectorTab === 'canvas' ? (
          <>
            <Disclosure
              title="Page Setup"
              open={Boolean(ui.disclosures.canvasPageSetup)}
              onToggle={() => toggleDisclosure('canvasPageSetup')}
            >
              <PageSetupSection canvas={doc.canvas} onUpdate={updateCanvas} unit={unit} onUnitChange={(u) => updateSettings({ units: u })} />
              {activePageSetupOverride && (
                <button className="btn btn-sm btn-ghost" onClick={resetPageSetup}>Reset page setup to project</button>
              )}
              {!doc.activeTemplateId && doc.frames.length > 1 && (
                <button className="btn btn-sm btn-ghost" onClick={() => generateBsp(doc.frames.length || 4)}>Re-apply spacing to current layout</button>
              )}
            </Disclosure>


            {/* Templates (collapsible, open by default) */}
            <Disclosure
              title="Templates"
              open={Boolean(ui.disclosures.canvasTemplates)}
              onToggle={() => toggleDisclosure('canvasTemplates')}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="field">
                  <div className="field-label">
                    <span>Photos per layout</span>
                    <span className="mono" aria-live="polite">
                      {tplRange.min}–{tplRange.max}
                    </span>
                  </div>
                  <div className="tpl-range-row">
                  <div className="dual-range-wrap">
                  <div
                    className="dual-range"
                    style={{
                      ['--range-min' as string]: `${((tplRange.min - tplCountFloor) / Math.max(1, tplCountCeil - tplCountFloor)) * 100}%`,
                      ['--range-max' as string]: `${((tplRange.max - tplCountFloor) / Math.max(1, tplCountCeil - tplCountFloor)) * 100}%`,
                    }}
                  >
                    <span className="dual-range-ticks" aria-hidden="true">
                      {Array.from({ length: tplCountCeil - tplCountFloor + 1 }, (_, i) => {
                        const value = tplCountFloor + i;
                        const major = value === tplCountFloor || value === tplCountCeil || value % 5 === 0;
                        const inRange = value >= tplRange.min && value <= tplRange.max;
                        return (
                          <span
                            key={value}
                            className={`${major ? 'major' : ''} ${inRange ? 'in-range' : ''}`}
                            style={{ left: `calc(7px + (100% - 14px) * ${(i / Math.max(1, tplCountCeil - tplCountFloor)).toFixed(4)})` }}
                          />
                        );
                      })}
                    </span>
                    <input
                      id="tpl-count-min"
                      className="range dual-range-input"
                      type="range"
                      aria-label="Minimum photos per layout"
                      min={tplCountFloor}
                      max={tplCountCeil}
                      step={1}
                      value={tplRange.min}
                      onChange={(e) =>
                        setTplRange((r) =>
                          clampTemplateRange(
                            { min: Math.min(Number(e.target.value), r.max), max: r.max },
                            tplCountFloor,
                            tplCountCeil,
                          ),
                        )
                      }
                    />
                    <input
                      id="tpl-count-max"
                      className="range dual-range-input"
                      type="range"
                      aria-label="Maximum photos per layout"
                      min={tplCountFloor}
                      max={tplCountCeil}
                      step={1}
                      value={tplRange.max}
                      onChange={(e) =>
                        setTplRange((r) =>
                          clampTemplateRange(
                            { min: r.min, max: Math.max(Number(e.target.value), r.min) },
                            tplCountFloor,
                            tplCountCeil,
                          ),
                        )
                      }
                    />
                  </div>
                  <div className="dual-range-labels" aria-hidden="true">
                    {Array.from({ length: tplCountCeil - tplCountFloor + 1 }, (_, i) => tplCountFloor + i)
                      .filter((v) => v === tplCountFloor || v === tplCountCeil || v % 5 === 0)
                      .map((v) => (
                        <span
                          key={v}
                          style={{ left: `calc(7px + (100% - 14px) * ${((v - tplCountFloor) / Math.max(1, tplCountCeil - tplCountFloor)).toFixed(4)})` }}
                        >
                          {v}
                        </span>
                      ))}
                  </div>
                  </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-icon btn-ghost tpl-range-reset"
                      title="Reset photo count"
                      aria-label="Reset photo count filter"
                      disabled={tplRange.min === tplCountFloor && tplRange.max === tplCountCeil}
                      onClick={() => setTplRange({ min: tplCountFloor, max: tplCountCeil })}
                    >
                      <RotateCcw size={13} />
                    </button>
                  </div>
                  <div aria-live="polite" style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)' }}>
                    {visibleTemplates.length} of {LAYOUT_TEMPLATES.length} layouts match
                  </div>
                </div>
                <label className="toggle-row" style={{ fontSize: 'var(--text-label)' }}>
                  <span>Auto-adapt to page orientation</span>
                  <button
                    id="toggle-auto-adapt"
                    type="button"
                    role="switch"
                    aria-checked={ui.autoAdaptTemplates}
                    className={`toggle-switch ${ui.autoAdaptTemplates ? 'on' : ''}`}
                    onClick={() => updateUi({ autoAdaptTemplates: !ui.autoAdaptTemplates })}
                  />
                </label>
              </div>
              <div className="templates-scroll" style={{ height: ui.templatesHeight ?? 290 }}>
                <div className="template-grid">
                  {visibleTemplates
                    .map((tpl) => ({ tpl, fit: templateFit(tpl, doc.canvas, ui.autoAdaptTemplates) }))
                    .sort((a, b) => b.fit.fitPercent - a.fit.fitPercent || a.fit.slivers - b.fit.slivers)
                    .map(({ tpl, fit }) => {
                      const previewSlots = buildTemplateSlots(
                        tpl,
                        {
                          ...doc.canvas,
                          gutterMm: Math.max(4, doc.canvas.gutterMm),
                          outerMarginMm: Math.max(4, doc.canvas.outerMarginMm),
                        },
                        ui.autoAdaptTemplates
                      );
                      const pvW = 56;
                      const pvH = Math.min(
                        64,
                        Math.max(24, (pvW * doc.canvas.heightMm) / Math.max(1, doc.canvas.widthMm))
                      );
                      return (
                        <button
                          key={tpl.id}
                          className={`template-card ${doc.activeTemplateId === tpl.id ? 'active' : ''}`}
                          data-template-id={tpl.id}
                          style={fit.fitPercent < 50 ? { opacity: 0.55 } : undefined}
                          aria-label={`${tpl.name}, ${fit.fitPercent}% fit`}
                          title={`${tpl.name}: ${tpl.description}\nTuned for ${fit.tunedFor} pages${fit.adapted ? ' (arrangement transposed for this page)' : ''} · ${fit.fitPercent}% of slots match a standard photo shape${fit.slivers ? ` · ${fit.slivers} sliver slot(s)` : ''}`}
                          onClick={() => applyTemplate(tpl.id)}
                        >
                          <svg viewBox={`0 0 ${pvW} ${pvH}`} width={pvW} height={pvH} aria-hidden="true">
                            <rect
                              x="0.5"
                              y="0.5"
                              width={pvW - 1}
                              height={pvH - 1}
                              rx="2"
                              fill="var(--bg-panel)"
                              stroke="var(--border-default)"
                            />
                            {previewSlots.map((s, i) => (
                              <rect
                                key={i}
                                x={s.x * pvW}
                                y={s.y * pvH}
                                width={Math.max(1, s.w * pvW)}
                                height={Math.max(1, s.h * pvH)}
                                rx="1"
                                fill="var(--accent)"
                                fillOpacity={tpl.category === 'Overlap' ? 0.65 : 0.85}
                                stroke="var(--bg-panel)"
                                strokeWidth={tpl.category === 'Overlap' ? 0.7 : 0}
                              />
                            ))}
                          </svg>
                          <span
                            className="template-fit-dot"
                            aria-hidden="true"
                            style={{
                              background:
                                fit.fitPercent >= 80
                                  ? 'var(--success)'
                                  : fit.fitPercent >= 50
                                    ? 'var(--warn)'
                                    : 'var(--danger)',
                            }}
                          />
                        </button>
                      );
                    })}
                </div>
              </div>
              <div
                className="templates-resizer"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize templates"
                title="Drag to resize templates"
                onPointerDown={(e) => {
                  e.preventDefault();
                  const startY = e.clientY;
                  const startH = ui.templatesHeight ?? 290;
                  const onMove = (ev: PointerEvent) => {
                    updateUi({ templatesHeight: Math.max(140, Math.min(720, startH + ev.clientY - startY)) });
                  };
                  const onUp = () => {
                    window.removeEventListener('pointermove', onMove);
                    window.removeEventListener('pointerup', onUp);
                  };
                  window.addEventListener('pointermove', onMove);
                  window.addEventListener('pointerup', onUp);
                }}
              />
            </Disclosure>

            {/* Phased Layout Generator (hidden in disclosure to keep UI clean) */}
            <Disclosure
              title="Layout Generator"
              open={Boolean(ui.disclosures.canvasGenerator)}
              onToggle={() => toggleDisclosure('canvasGenerator')}
            >
              <div className="field">
                <div className="field-label">
                  <span>Frame Count</span>
                  <span className="mono">{genCount} slots</span>
                </div>
                <input
                  className="range"
                  type="range"
                  min={1}
                  max={Math.max(12, doc.frames.length)}
                  step={1}
                  value={genCount}
                  onChange={(e) => setGenCount(Number(e.target.value))}
                />
              </div>

              <div className="field">
                <span className="field-label">Harmonious Ratios (Phase 2)</span>
                <select
                  id="generator-ratio-preset"
                  className="select"
                  value={doc.ratioComboId ?? RATIO_COMBO_PRESETS[0].id}
                  onChange={(e) => {
                    const preset = RATIO_COMBO_PRESETS.find((r) => r.id === e.target.value);
                    if (preset) {
                      setCustomRatios(preset.labels);
                      shuffleHarmonious(genCount, preset.ratios, preset.id);
                    }
                  }}
                >
                  {RATIO_COMBO_PRESETS.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.labels.join(', ')})
                    </option>
                  ))}
                </select>
                <div className="chip-row" style={{ marginTop: 4 }}>
                  {ALLOWED_RATIO_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      id={`ratio-chip-${opt.id.replace(':', 'x')}`}
                      className={`chip ${customRatios.includes(opt.label) ? 'active' : ''}`}
                      onClick={() => toggleCustomRatio(opt.label)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="toggle-row">
                <span>Auto-match photo orientation</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={ui.autoMatchOrientation}
                  className={`toggle-switch ${ui.autoMatchOrientation ? 'on' : ''}`}
                  onClick={() => updateUi({ autoMatchOrientation: !ui.autoMatchOrientation })}
                />
              </label>

              <div className="field-grid-2">
                <button className="btn btn-sm" onClick={() => generateBsp(genCount)}>
                  BSP Random (P1)
                </button>
                <button
                  id="btn-shuffle-p2"
                  className="btn btn-sm"
                  onClick={() => shuffleHarmonious(genCount, activeAllowedRatioValues)}
                >
                  <Shuffle size={12} />
                  Shuffle (P2)
                </button>
              </div>

              <button className="btn btn-sm btn-primary btn-full" onClick={smartCompose}>
                <Sparkles size={13} />
                Smart Compose (Phase 3)
              </button>
            </Disclosure>

            {/* Layers List (solves buried overlapping frame selection frustration) */}
            <Disclosure
              title="Layers"
              open={Boolean(ui.disclosures.canvasLayers)}
              onToggle={() => toggleDisclosure('canvasLayers')}
              rightSlot={<span className="mono" style={{ fontSize: 'var(--text-micro)' }}>{doc.frames.length}</span>}
            >
              {sortedLayers.length === 0 ? (
                <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>No frames on canvas.</div>
              ) : (
                <div className="layer-list">
                  {sortedLayers.map((f, idx) => {
                    const p = f.image ? photosById[f.image.photoId] : undefined;
                    return (
                      <div
                        key={f.id}
                        className={`layer-item ${selectedFrameIds.includes(f.id) ? 'active' : ''}`}
                        onClick={(e) => {
                          if (e.ctrlKey || e.metaKey || e.shiftKey) {
                            toggleFrameSelection(f.id);
                          } else {
                            setSelectedFrameId(f.id);
                          }
                        }}
                      >
                        {p && !p.missing ? (
                          <img className="layer-thumb" src={getImageUrl(p.id, 'thumb')} alt="" />
                        ) : (
                          <div className="layer-thumb-empty" />
                        )}
                        <div className="layer-info">
                          <span className="layer-name">
                            {p ? p.filename : `Empty Frame ${sortedLayers.length - idx}`}
                          </span>
                          <span className="layer-sub">
                            z:{f.zIndex} • {Math.round(f.w * doc.canvas.widthMm)}×
                            {Math.round(f.h * doc.canvas.heightMm)} mm
                          </span>
                        </div>
                        <button
                          className="btn btn-ghost btn-sm btn-icon"
                          title="Bring forward"
                          onClick={(e) => {
                            e.stopPropagation();
                            reorderFrame(f.id, 'forward');
                          }}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          className="btn btn-ghost btn-sm btn-icon"
                          title="Send backward"
                          onClick={(e) => {
                            e.stopPropagation();
                            reorderFrame(f.id, 'backward');
                          }}
                        >
                          <ArrowDown size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {doc.frames.length > 0 && (
                <button
                  className="btn btn-sm btn-danger btn-full"
                  onClick={clearAllFrames}
                >
                  Clear All Frames
                </button>
              )}
            </Disclosure>
          </>
        ) : selectedFrames.length > 1 ? (
          (() => {
            const firstRadius = selectedFrames[0].cornerRadiusMm;
            const sameRadius = selectedFrames.every(
              (f) => Math.abs(f.cornerRadiusMm - firstRadius) < 0.01
            );
            const anyRadius = selectedFrames.some((f) => f.cornerRadiusMm > 0);
            const anyImage = selectedFrames.some((f) => Boolean(f.image));
            const anyUnlocked = selectedFrames.some((f) => !f.locked);
            const unlockedCount = selectedFrames.filter((f) => !f.locked).length;
            const allAspect = selectedFrames[0].aspectLock;
            const sameAspect = selectedFrames.every((f) => f.aspectLock === allAspect);
            return (
              <>
                <div className="inspector-section">
                  <div className="section-title">
                    <span>{selectedFrames.length} Frames Selected</span>
                    <button
                      id="inspector-btn-lock-multi"
                      className={`btn btn-sm ${!anyUnlocked ? 'lock-active' : 'btn-ghost'}`}
                      style={{ height: 22, padding: '0 6px' }}
                      onClick={toggleSelectedFramesLock}
                      title="Toggle lock on all selected frames (P)"
                    >
                      {anyUnlocked ? <Lock size={12} /> : <Unlock size={12} className="lock-icon" />}
                      {anyUnlocked ? 'Lock All' : 'Unlock All'}
                    </button>
                  </div>

                  <div className="field">
                    <div className="field-label">
                      <span>Corner Radius</span>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <span className="mono">
                          {sameRadius ? `${firstRadius.toFixed(1)} mm` : 'Mixed'}
                        </span>
                        {anyRadius && anyUnlocked && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ height: 18, padding: '0 4px', fontSize: 'var(--text-micro)' }}
                            onClick={() =>
                              updateSelectedFrames(
                                (f) => ({ ...f, cornerRadiusMm: 0 }),
                                'Reset corner radius'
                              )
                            }
                          >
                            0 mm
                          </button>
                        )}
                      </div>
                    </div>
                    <input
                      id="multi-corner-radius-slider"
                      className="range"
                      type="range"
                      min={0}
                      max={25}
                      step={0.5}
                      disabled={!anyUnlocked}
                      value={sameRadius ? firstRadius : 0}
                      onChange={(e) =>
                        updateSelectedFrames(
                          (f) => ({ ...f, cornerRadiusMm: Number(e.target.value) }),
                          'Adjust corner radius',
                          'radius:multi'
                        )
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-full"
                      disabled={!sameRadius || !doc.frames.some((f) => !f.locked && Math.abs(f.cornerRadiusMm - firstRadius) >= 0.01)}
                      title={sameRadius ? 'Locked frames unchanged' : 'Set a single radius first'}
                      onClick={() => applyRadiusToAllFrames(firstRadius)}
                    >
                      Apply to all frames on page
                    </button>
                  </div>

                  <div className="field">
                    <span className="field-label">Aspect Ratio</span>
                    <div className="preset-chip-grid">
                      {FRAME_ASPECT_PRESETS.map((p) => {
                        const isFree = p.id === 'free';
                        const isPhoto = p.id === 'photo';
                        return (
                          <button
                            key={p.id}
                            disabled={!anyUnlocked || (isPhoto && !anyImage)}
                            className={`ratio-btn ${sameAspect && allAspect === p.id ? 'active' : ''}`}
                            onClick={() => setSelectedFramesAspect(p.id)}
                          >
                            {isFree ? 'Unlock' : p.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="inspector-section">
                  <button
                    className="btn btn-sm btn-full"
                    disabled={!anyImage || !anyUnlocked}
                    onClick={clearSelectedFramesImages}
                  >
                    Remove Photos
                  </button>
                  <button
                    className="btn btn-sm btn-danger btn-full"
                    disabled={!anyUnlocked}
                    onClick={deleteSelectedFrames}
                  >
                    <Trash2 size={13} />
                    Delete {unlockedCount} Frame{unlockedCount === 1 ? '' : 's'}
                  </button>
                </div>
              </>
            );
          })()
        ) : !selectedFrame ? (
          <div className="inspector-section" style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '32px 16px' }}>
            <div>Select a frame on the canvas to adjust aspect ratio, layers, rotation, and crop.</div>
            <div style={{ fontSize: 'var(--text-label)', marginTop: 6 }}>
              Tip: <span className="status-kbd">Alt+Click</span> cycles buried overlapping frames.
            </div>
          </div>
        ) : (
          <>
            {/* Selected Frame Aspect Ratio & Flip */}
            <div className="inspector-section">
              <div className="section-title">
                <span>Frame Shape</span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <button
                    id="inspector-btn-lock"
                    className={`btn btn-sm ${selectedFrame.locked ? 'lock-active' : 'btn-ghost'}`}
                    style={{ height: 22, padding: '0 6px' }}
                    onClick={() => toggleFrameLock(selectedFrame.id)}
                    title={selectedFrame.locked ? 'Unlock frame (P)' : 'Lock frame (P)'}
                  >
                    {selectedFrame.locked ? <Lock size={12} className="lock-icon" /> : <Unlock size={12} />}
                    {selectedFrame.locked ? 'Locked' : 'Lock'}
                  </button>
                  <button
                    className={`btn btn-sm ${selectedFrame.image?.mirror ? 'active' : 'btn-ghost'}`}
                    style={{ height: 22, padding: '0 6px' }}
                    disabled={!selectedFrame.image}
                    onClick={() => toggleMirrorPhoto(selectedFrame.id)}
                    title="Mirror photo horizontally (B). Flip frame orientation is in the right-click menu (W)."
                  >
                    <FlipHorizontal2 size={12} />
                    Mirror
                  </button>
                </div>
              </div>

              <div className="preset-chip-grid">
                {FRAME_ASPECT_PRESETS.map((p) => {
                  const isActual = p.id === 'free';
                  const isPhoto = p.id === 'photo';
                  const actualLabel = isActual
                    ? formatActualAspectRatio(
                        selectedFrame.w * doc.canvas.widthMm,
                        selectedFrame.h * doc.canvas.heightMm
                      )
                    : p.label;
                  const isActive = selectedFrame.aspectLock === p.id;
                  return (
                    <button
                      key={p.id}
                      id={`frame-aspect-${p.id.replace(':', '-')}`}
                      disabled={Boolean(selectedFrame.locked) || (isPhoto && !selectedFrame.image)}
                      className={`ratio-btn ${isActual ? 'mono' : ''} ${isActive ? 'active' : ''}`}
                      title={
                        isActual
                          ? 'Actual ratio (unlocked, drag edges freely)'
                          : isPhoto
                            ? 'Match placed photo aspect ratio'
                            : isActive
                              ? `Unlock from ${p.label}`
                              : `Lock frame to ${p.label}`
                      }
                      onClick={() =>
                        setFrameAspect(
                          selectedFrame.id,
                          !isActual && isActive ? 'free' : p.id
                        )
                      }
                    >
                      {actualLabel}
                    </button>
                  );
                })}
              </div>

              <div className="field">
                <div className="field-label">
                  <span>Corner Radius</span>
                  <span className="mono">{selectedFrame.cornerRadiusMm.toFixed(1)} mm</span>
                </div>
                <input
                  className="range"
                  type="range"
                  min={0}
                  max={25}
                  step={0.5}
                  value={selectedFrame.cornerRadiusMm}
                  onChange={(e) =>
                    updateSelectedFrame(
                      (f) => ({ ...f, cornerRadiusMm: Number(e.target.value) }),
                      'Adjust corner radius',
                      `radius:${selectedFrame.id}`
                    )
                  }
                />
                <button
                  type="button"
                  className="btn btn-sm btn-full"
                  disabled={!doc.frames.some((f) => !f.locked && Math.abs(f.cornerRadiusMm - selectedFrame.cornerRadiusMm) >= 0.01)}
                  title="Locked frames unchanged"
                  onClick={() => applyRadiusToAllFrames(selectedFrame.cornerRadiusMm)}
                >
                  Apply to all frames on page
                </button>
              </div>

              <div className="field">
                <span className="field-label">Layer Order (z-index: {selectedFrame.zIndex})</span>
                <div className="field-grid-4">
                  <button
                    className="btn btn-sm btn-icon"
                    title="Send to Back ({)"
                    onClick={() => reorderFrame(selectedFrame.id, 'back')}
                  >
                    <ArrowDownToLine size={13} />
                  </button>
                  <button
                    className="btn btn-sm btn-icon"
                    title="Send Backward ([)"
                    onClick={() => reorderFrame(selectedFrame.id, 'backward')}
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    className="btn btn-sm btn-icon"
                    title="Bring Forward (])"
                    onClick={() => reorderFrame(selectedFrame.id, 'forward')}
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    className="btn btn-sm btn-icon"
                    title="Bring to Front (})"
                    onClick={() => reorderFrame(selectedFrame.id, 'front')}
                  >
                    <ArrowUpToLine size={13} />
                  </button>
                </div>
              </div>
            </div>

            {/* Inner Image Controls */}
            {selectedFrame.image && selectedPhoto && !selectedPhoto.missing && selectedTransform ? (
              <div className="inspector-section">
                <div className="section-title">
                  <span>Inner Image</span>
                  <span className="mono" style={{ fontSize: 'var(--text-micro)' }}>
                    {selectedPhoto.width}×{selectedPhoto.height}
                  </span>
                </div>

                {(() => {
                  const status = getDpiStatus(
                    selectedTransform.effectiveDpi,
                    settings.dpiWarnThreshold,
                    settings.dpiInfoThreshold
                  );
                  return (
                    <div className={`dpi-meter ${status}`}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        {status === 'ok' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                        {status === 'ok'
                          ? 'Print Quality Optimal'
                          : status === 'info'
                            ? 'Moderate Resolution'
                            : 'Low Print Resolution'}
                      </span>
                      <span className="mono">{Math.round(selectedTransform.effectiveDpi)} DPI</span>
                    </div>
                  );
                })()}

                <div className="field-grid-2">
                  {editingFrameId !== selectedFrame.id && (
                    <button
                      className="btn btn-sm"
                      onClick={() => enterImageEdit(selectedFrame.id)}
                    >
                      <Crop size={13} />
                      Edit Crop
                    </button>
                  )}
                  <button
                    className="btn btn-sm"
                    style={
                      editingFrameId === selectedFrame.id
                        ? { gridColumn: '1 / -1' }
                        : undefined
                    }
                    disabled={Boolean(selectedFrame.locked)}
                    onClick={() => startSwapMode(selectedFrame.id)}
                  >
                    <ArrowLeftRight size={13} />
                    Swap Photo
                  </button>
                </div>

                <div className="field">
                  <div className="field-label">
                    <span>Rotation</span>
                    <span className="mono">
                      {selectedFrame.image.rotation90}°
                      {selectedFrame.image.fineRotationDeg !== 0
                        ? ` ${selectedFrame.image.fineRotationDeg > 0 ? '+' : ''}${selectedFrame.image.fineRotationDeg.toFixed(1)}°`
                        : ''}
                    </span>
                  </div>
                  <div className="field-grid-2">
                    <button
                      className="btn btn-sm"
                      onClick={() => rotateFrameImage90(selectedFrame.id, -90)}
                    >
                      <RotateCcw size={13} />
                      −90°
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => rotateFrameImage90(selectedFrame.id, 90)}
                    >
                      <RotateCw size={13} />
                      +90°
                    </button>
                  </div>
                  <input
                    id="frame-fine-rotate-slider"
                    className="range"
                    style={{ marginTop: 4 }}
                    type="range"
                    min={-45}
                    max={45}
                    step={0.5}
                    value={selectedFrame.image.fineRotationDeg}
                    onChange={(e) =>
                      updateSelectedFrame(
                        (f) => ({
                          ...f,
                          image: f.image
                            ? { ...f.image, fineRotationDeg: Number(e.target.value) }
                            : null,
                        }),
                        'Fine rotate image',
                        `frot:${selectedFrame.id}`
                      )
                    }
                  />
                </div>

                <div className="field">
                  <div className="field-label">
                    <span>Zoom</span>
                    <span className="mono">{Math.round(selectedTransform.zoom * 100)}%</span>
                  </div>
                  <input
                    id="frame-zoom-slider"
                    className="range"
                    type="range"
                    min={selectedFrame.image.coverLock ? 1 : 0.2}
                    max={4}
                    step={0.02}
                    value={selectedTransform.zoom}
                    onChange={(e) =>
                      updateSelectedFrame(
                        (f) => ({
                          ...f,
                          image: f.image ? { ...f.image, zoom: Number(e.target.value), manualOverride: true } : null,
                        }),
                        'Zoom image',
                        `zoom:${selectedFrame.id}`
                      )
                    }
                  />
                </div>

                <div className="field-grid-2">
                  <button
                    className="btn btn-sm"
                    onClick={() => resetFrameImage(selectedFrame.id)}
                  >
                    Reset / Auto-Fit
                  </button>
                  <button
                    className="btn btn-sm"
                    disabled={Boolean(selectedFrame.locked)}
                    onClick={() => clearFrameImage(selectedFrame.id)}
                  >
                    Remove Photo
                  </button>
                </div>
              </div>
            ) : (
              <div className="inspector-section" style={{ color: 'var(--text-muted)', fontSize: 'var(--text-body)' }}>
                Drag any photo from the Media Tray into this frame to fill it.
              </div>
            )}

            {/* Collapsible Exact Position/Size */}
            <Disclosure
              title="Exact Position & Size"
              open={Boolean(ui.disclosures.framePosition)}
              onToggle={() => toggleDisclosure('framePosition')}
            >
              <div className="field-grid-2">
                <div className="field">
                  <span className="field-label">X ({unitSuffix})</span>
                  <input
                    className="input mono"
                    type="number"
                    disabled={Boolean(selectedFrame.locked)}
                    step={unit === 'px' ? 5 : 0.5}
                    value={Number(mmToUnit(selectedFrame.x * doc.canvas.widthMm, unit, doc.canvas.dpi).toFixed(1))}
                    onChange={(e) => {
                      const mm = unitToMm(Number(e.target.value), unit, doc.canvas.dpi);
                      updateSelectedFrame(
                        (f) => ({ ...f, x: mm / doc.canvas.widthMm }),
                        'Move frame X',
                        `fx:${selectedFrame.id}`
                      );
                    }}
                  />
                </div>
                <div className="field">
                  <span className="field-label">Y ({unitSuffix})</span>
                  <input
                    className="input mono"
                    type="number"
                    disabled={Boolean(selectedFrame.locked)}
                    step={unit === 'px' ? 5 : 0.5}
                    value={Number(mmToUnit(selectedFrame.y * doc.canvas.heightMm, unit, doc.canvas.dpi).toFixed(1))}
                    onChange={(e) => {
                      const mm = unitToMm(Number(e.target.value), unit, doc.canvas.dpi);
                      updateSelectedFrame(
                        (f) => ({ ...f, y: mm / doc.canvas.heightMm }),
                        'Move frame Y',
                        `fy:${selectedFrame.id}`
                      );
                    }}
                  />
                </div>
                <div className="field">
                  <span className="field-label">W ({unitSuffix})</span>
                  <input
                    className="input mono"
                    type="number"
                    disabled={Boolean(selectedFrame.locked)}
                    min={1}
                    step={unit === 'px' ? 5 : 0.5}
                    value={Number(mmToUnit(selectedFrame.w * doc.canvas.widthMm, unit, doc.canvas.dpi).toFixed(1))}
                    onChange={(e) => {
                      const mm = Math.max(5, unitToMm(Number(e.target.value), unit, doc.canvas.dpi));
                      updateSelectedFrame(
                        (f) => ({ ...f, w: mm / doc.canvas.widthMm }),
                        'Resize frame W',
                        `fw:${selectedFrame.id}`
                      );
                    }}
                  />
                </div>
                <div className="field">
                  <span className="field-label">H ({unitSuffix})</span>
                  <input
                    className="input mono"
                    type="number"
                    disabled={Boolean(selectedFrame.locked)}
                    min={1}
                    step={unit === 'px' ? 5 : 0.5}
                    value={Number(mmToUnit(selectedFrame.h * doc.canvas.heightMm, unit, doc.canvas.dpi).toFixed(1))}
                    onChange={(e) => {
                      const mm = Math.max(5, unitToMm(Number(e.target.value), unit, doc.canvas.dpi));
                      updateSelectedFrame(
                        (f) => ({ ...f, h: mm / doc.canvas.heightMm }),
                        'Resize frame H',
                        `fh:${selectedFrame.id}`
                      );
                    }}
                  />
                </div>
              </div>
            </Disclosure>

            {/* Collapsible Advanced Image Controls */}
            {selectedFrame.image && (
              <Disclosure
                title="Advanced Image"
                open={Boolean(ui.disclosures.frameAdvancedImage)}
                onToggle={() => toggleDisclosure('frameAdvancedImage')}
              >
                <label className="toggle-row">
                  <span>Cover-Lock (prevent corner voids)</span>
                  <button
                    id="toggle-cover-lock"
                    type="button"
                    role="switch"
                    aria-checked={selectedFrame.image.coverLock}
                    className={`toggle-switch ${selectedFrame.image.coverLock ? 'on' : ''}`}
                    onClick={() =>
                      updateSelectedFrame(
                        (f) => ({
                          ...f,
                          image: f.image
                            ? { ...f.image, coverLock: !f.image.coverLock }
                            : null,
                        }),
                        'Toggle Cover-Lock'
                      )
                    }
                  />
                </label>
                <div className="field-grid-2">
                  <div className="field">
                    <span className="field-label">Pan X (%)</span>
                    <input
                      className="input mono"
                      type="number"
                      step={1}
                      value={Math.round((selectedTransform?.panX ?? 0) * 100)}
                      onChange={(e) =>
                        updateSelectedFrame(
                          (f) => ({
                            ...f,
                            image: f.image
                              ? { ...f.image, panX: Number(e.target.value) / 100, manualOverride: true }
                              : null,
                          }),
                          'Adjust pan X',
                          `px:${selectedFrame.id}`
                        )
                      }
                    />
                  </div>
                  <div className="field">
                    <span className="field-label">Pan Y (%)</span>
                    <input
                      className="input mono"
                      type="number"
                      step={1}
                      value={Math.round((selectedTransform?.panY ?? 0) * 100)}
                      onChange={(e) =>
                        updateSelectedFrame(
                          (f) => ({
                            ...f,
                            image: f.image
                              ? { ...f.image, panY: Number(e.target.value) / 100, manualOverride: true }
                              : null,
                          }),
                          'Adjust pan Y',
                          `py:${selectedFrame.id}`
                        )
                      }
                    />
                  </div>
                </div>
              </Disclosure>
            )}

            <div className="inspector-section">
              <button
                className="btn btn-sm btn-danger btn-full"
                disabled={Boolean(selectedFrame.locked)}
                onClick={() => deleteFrame(selectedFrame.id)}
              >
                <Trash2 size={13} />
                Delete Frame
              </button>
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
