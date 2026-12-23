import React from 'react';
import {
  Download,
  FolderOpen,
  HelpCircle,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRight,
  Plus,
  Redo2,
  Settings,
  Shuffle,
  Sparkles,
  Undo2,
} from 'lucide-react';
import { useCollage } from '../state/store';

export const TopBar: React.FC = () => {
  const {
    doc,
    commitDoc,
    canUndo,
    canRedo,
    undoLabel,
    redoLabel,
    undo,
    redo,
    ui,
    updateUi,
    fullscreen,
    toggleFullscreen,
    shuffleHarmonious,
    smartCompose,
    addEmptyFrame,
    setActiveModal,
  } = useCollage();

  const openProjectPicker = () => window.dispatchEvent(new CustomEvent('folio:open-picker'));

  return (
    <header className="topbar" role="banner">
      <div className="topbar-left">
        <button
          type="button"
          className="brand-mark"
          title="Projects (Ctrl+P)"
          aria-label="Folio — open projects"
          onClick={openProjectPicker}
        >
          <img
            className="brand-icon"
            src="/folio-icon.svg"
            alt=""
            width={30}
            height={30}
            draggable={false}
          />
          <span className="brand-title">Folio</span>
        </button>

        <input
          id="doc-title-input"
          className="doc-title-input"
          value={doc.title}
          aria-label="Project title"
          placeholder="Project title"
          title="Project title — autosaved with the project. Export filenames use page names."
          onChange={(e) =>
            commitDoc((prev) => ({ ...prev, title: e.target.value }), 'Rename collage', 'title')
          }
        />

        <div className="toolbar-divider" />

        <button
          id="btn-open-project"
          className="btn btn-ghost btn-icon"
          title="Projects (Ctrl+P)"
          aria-label="Projects"
          onClick={openProjectPicker}
        >
          <FolderOpen size={15} />
        </button>

        <div className="toolbar-divider" />

        <button
          id="btn-undo"
          className="btn btn-ghost btn-icon"
          disabled={!canUndo}
          title={undoLabel ? `Undo ${undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)'}
          onClick={undo}
        >
          <Undo2 size={15} />
        </button>
        <button
          id="btn-redo"
          className="btn btn-ghost btn-icon"
          disabled={!canRedo}
          title={redoLabel ? `Redo ${redoLabel} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)'}
          onClick={redo}
        >
          <Redo2 size={15} />
        </button>
      </div>

      <div className="topbar-center">
        <button
          id="btn-add-frame"
          className="btn btn-sm"
          title="Add empty frame"
          onClick={() => addEmptyFrame()}
        >
          <Plus size={14} />
          Frame
        </button>
        <button
          id="btn-shuffle-layout"
          className="btn btn-sm"
          title="Shuffle harmonious layout while preserving photos (S)"
          onClick={() => shuffleHarmonious()}
        >
          <Shuffle size={13} />
          Shuffle
        </button>
        <button
          id="btn-smart-compose"
          className="btn btn-sm"
          title="Smart Compose optimizing aspect ratios & star ratings (A)"
          onClick={smartCompose}
        >
          <Sparkles size={13} />
          Smart Compose
        </button>
      </div>

      <div className="topbar-right">
        <button
          id="btn-toggle-left"
          className={`btn btn-ghost btn-icon ${!ui.leftCollapsed ? 'active' : ''}`}
          title="Toggle Media Tray (,)"
          onClick={() => updateUi({ leftCollapsed: !ui.leftCollapsed })}
        >
          <PanelLeft size={15} />
        </button>
        <button
          id="btn-toggle-right"
          className={`btn btn-ghost btn-icon ${!ui.rightCollapsed ? 'active' : ''}`}
          title="Toggle Inspector (.)"
          onClick={() => updateUi({ rightCollapsed: !ui.rightCollapsed })}
        >
          <PanelRight size={15} />
        </button>
        <button
          id="btn-fullscreen"
          className="btn btn-ghost btn-icon"
          title="Fullscreen Preview (F)"
          onClick={toggleFullscreen}
        >
          {fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        <button
          id="btn-shortcuts"
          className="btn btn-ghost btn-icon"
          title="Keyboard Shortcuts (?)"
          onClick={() => setActiveModal('shortcuts')}
        >
          <HelpCircle size={15} />
        </button>
        <button
          id="btn-settings"
          className="btn btn-ghost btn-icon"
          title="Settings (Ctrl+,)"
          onClick={() => setActiveModal('settings')}
        >
          <Settings size={15} />
        </button>

        <div className="toolbar-divider" />

        <button
          id="btn-export"
          className="btn btn-primary btn-sm"
          title="Export high-resolution collage (Ctrl+E)"
          onClick={() => setActiveModal('export')}
        >
          <Download size={14} />
          Export
        </button>
      </div>
    </header>
  );
};
