import React from 'react';
import { Keyboard, X } from 'lucide-react';
import { useCollage } from '../../state/store';

const GROUPS = [
  {
    title: 'Focus Zones (Lazygit-style)',
    rows: [
      ['1  or  t', 'Focus Library (Media Tray)'],
      ['2', 'Focus Canvas'],
      ['3', 'Focus Inspector'],
      ['4', 'Focus Pages (hjkl / Arrows switch, Alt+←/→ reorder, Esc back)'],
      ['Ctrl + 1 / 2 / 3 / 4', 'Jump zone from inside any input'],
      ['/', 'Fuzzy search Library (Enter jumps to photo)'],
      ['Esc', 'Back out: modal → edit → zone → selection'],
    ],
  },
  {
    title: 'Library & Numbered Placement',
    rows: [
      ['h / j / k / l  or  Arrows', 'Move photo cursor'],
      ['Shift + hjkl / Arrows', 'Extend photo range selection'],
      ['Space', 'Quick-look preview (Space/Esc closes, ←/→ steps)'],
      ['Shift + Space', 'Toggle photo selection'],
      ['Ctrl + A', 'Select all visible photos'],
      ['Enter', 'Show frame hint keys (1–9, a–z) & place'],
      ['Del / Backspace', 'Remove selected photos (with warning)'],
      ['o', 'Open folder'],
    ],
  },
  {
    title: 'Canvas & Frame Mode',
    rows: [
      ['Ctrl + A', 'Select all frames (batch inspector)'],
      ['Shift / Ctrl + Click', 'Toggle multi-frame selection'],
      ['h / j / k / l  or  Arrows', 'Nudge frame(s) (2 mm, past page edge)'],
      ['Shift + hjkl / Arrows', 'Fine nudge (0.5 mm)'],
      ['Alt + hjkl / Arrows', 'Resize selected frame (Shift = 1 mm)'],
      ['Shift + N', 'Add empty frame'],
      ['Tab / Shift + Tab', 'Cycle frames in reading order'],
      ['p', 'Pin / lock selected frame(s)'],
      ['w', 'Flip orientation W ↔ H'],
      ['x', 'Swap photo (click or press 1–9 / a–z)'],
      ['[ / ]  or  PgDn / PgUp', 'Send backward / Bring forward'],
      ['{ / }  or  End / Home', 'Send to back / Bring to front'],
      ['Ctrl + C / X / V / D', 'Copy / cut / paste / duplicate frame(s)'],
      ['Del / Backspace', 'Delete selected frame(s)'],
    ],
  },
  {
    title: 'Image Crop Mode & Workspace',
    rows: [
      ['Double-click  or  i  or  Enter', 'Enter / Exit crop mode'],
      ['Drag / Scroll / hjkl', 'Pan / Zoom inner photo'],
      ['r  /  Shift + r', 'Rotate +90° / −90°'],
      ['b', 'Mirror photo in frame'],
      ['c', 'Reset / Auto-Fit photo'],
      ['n / m  (or - / +)', 'Zoom out / in'],
      ['s  /  a', 'Shuffle layout / Smart Compose'],
      ['g  /  u', 'Toggle snap / Hide used photos'],
      ['Alt + Left / Right', 'Switch page (reorder when in Pages zone)'],
      ['Alt + Shift + Left / Right', 'Reorder active page'],
      ['Alt + I', 'Debug view: agent IDs (fN / pN / lock) + smart-crop boxes/eyes'],
      ['Space + Drag (Canvas)', 'Pan canvas desk'],
      ['0  /  f', 'Fit page / Fullscreen preview'],
      [',  /  .', 'Toggle Left / Right panel'],
      ['Ctrl + Z / Shift+Z / Y', 'Undo / Redo'],
      ['Ctrl + P / O / S / E', 'Projects / Save / Export'],
      ['Ctrl + ,  /  ?', 'Settings / This help sheet'],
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
                  <div key={`${g.title}:${desc}`} className="shortcut-row">
                    <span style={{ color: 'var(--text-secondary)' }}>{desc}</span>
                    <span className="shortcut-key">{keys}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>

        <div className="modal-footer">
          <span style={{ flex: 1, fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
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
