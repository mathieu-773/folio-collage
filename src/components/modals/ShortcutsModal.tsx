import React from 'react';
import { Keyboard, X } from 'lucide-react';
import { useCollage } from '../../state/store';

const GROUPS = [
  {
    title: 'Frame Mode',
    rows: [
      ['h / j / k / l  or  Arrows', 'Nudge frame (2 mm)'],
      ['Shift + hjkl / Arrows', 'Fine nudge (0.5 mm)'],
      ['Drag + Hold Shift / Ctrl', 'Bypass snap & gutter'],
      ['Alt + Click', 'Cycle buried overlapping frames'],
      ['Alt + drag frame', 'Swap photos with target frame'],
      ['Tab / Shift + Tab', 'Cycle frame selection'],
      ['p', 'Pin / lock frame (no move, resize, delete)'],
      ['w', 'Flip orientation W ↔ H'],
      ['x', 'Swap photo with another frame'],
      ['[ / ]  or  PgDn / PgUp', 'Send backward / Bring forward'],
      ['{ / }  or  End / Home', 'Send to back / Bring to front'],
      ['Ctrl + C / X / V', 'Copy / cut / paste frame'],
      ['Ctrl + D', 'Duplicate frame'],
      ['Del / Backspace', 'Delete frame'],
    ],
  },
  {
    title: 'Image Crop Mode',
    rows: [
      ['Double-click  or  i  or  Enter', 'Enter / Exit crop mode'],
      ['Drag / Scroll wheel', 'Pan / Zoom inner photo'],
      ['h / j / k / l  or  Arrows', 'Pan inner photo'],
      ['r  /  Shift + r', 'Rotate +90° / −90°'],
      ['b', 'Mirror photo in frame'],
      ['c', 'Reset / Auto-Fit photo'],
      ['n / m  (or - / +)', 'Zoom out / in (photo in edit mode, canvas otherwise)'],
      ['Del / Backspace', 'Remove photo from frame'],
      ['Esc', 'Exit crop mode'],
    ],
  },
  {
    title: 'Layout & Workspace',
    rows: [
      ['s', 'Shuffle harmonious layout'],
      ['a', 'Smart Compose (ratios + ratings)'],
      ['g', 'Toggle magnetic snapping'],
      ['u', 'Toggle Hide used photos'],
      ['/', 'Focus fuzzy media search'],
      ['T, then h/j/k/l + Enter', 'Navigate media tray, place photo'],
      ['Alt + Left / Right', 'Previous / next page'],
      ['Space + Drag', 'Pan canvas desk'],
      ['0', 'Reset canvas zoom to fit'],
      ['f', 'Fullscreen preview'],
      [',  /  .', 'Toggle Left / Right panel'],
    ],
  },
  {
    title: 'History & Files',
    rows: [
      ['Ctrl + Z', 'Undo'],
      ['Ctrl + Shift + Z  /  Ctrl + Y', 'Redo'],
      ['Ctrl + P  /  Ctrl + O', 'Open projects'],
      ['Ctrl + S', 'Save now (autosaved)'],
      ['Ctrl + E', 'Export high-res collage'],
      ['Ctrl + ,', 'Open settings'],
      ['?  (CH: Shift + \')', 'Toggle this help sheet'],
      ['Esc', 'Close dialog / cancel mode'],
    ],
  },
];

export const ShortcutsModal: React.FC = () => {
  const { activeModal, setActiveModal } = useCollage();
  if (activeModal !== 'shortcuts') return null;

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div
        id="shortcuts-modal"
        className="modal modal-wide"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Keyboard Shortcuts"
      >
        <div className="modal-header">
          <h3 className="modal-title">
            <Keyboard size={17} />
            Keyboard Shortcuts
          </h3>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="shortcuts-grid">
            {GROUPS.map((g) => (
              <div key={g.title}>
                <h4 className="shortcut-group-title">{g.title}</h4>
                {g.rows.map(([keys, desc]) => (
                  <div key={desc} className="shortcut-row">
                    <span style={{ color: 'var(--text-secondary)' }}>{desc}</span>
                    <span className="shortcut-key">{keys}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>

        <div className="modal-footer">
          <span style={{ flex: 1, fontSize: 11.5, color: 'var(--text-muted)' }}>
            Tip: Right-click any frame, empty canvas, or photo thumbnail for quick context menus.
          </span>
          <button className="btn btn-sm btn-primary" onClick={() => setActiveModal(null)}>
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
