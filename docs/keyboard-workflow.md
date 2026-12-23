# Keyboard-first workflow

Goal: the full calendar workflow (import once, fill 13 pages, export) without
touching the mouse, lazygit-style: modes, single keys, status bar always shows
where you are.

## Modes (status bar, bottom left)
- **Ready / Frame Mode** — a frame is selected (or not). Tab/Shift+Tab cycles
  frames in z-order, hjkl/arrows nudge, Enter enters Image Crop Mode.
- **Image Crop Mode** — hjkl/arrows pan the photo, n/m zoom out/in,
  r/R rotate, B mirror, Esc back to Frame Mode. Tab still cycles frames
  (staying in crop mode).
- **Swap Pick Mode** — X, then Tab/click to the target, Enter/click swaps.
- **Tray Mode** — T focuses the media tray, h/j/k/l moves in the grid,
  Enter places into the selected frame (or adds a frame), Esc/T leaves.
  `/` jumps to fuzzy search from anywhere.
- **Page Locked** — edits rejected with a toast until unlocked in the strip.

## Page flow
Alt+Left / Alt+Right switches pages. Page strip: drag to reorder, lock icon
marks finished pages. Ctrl+E export (single page or all-pages ZIP),
Ctrl+S save project, Ctrl+O open.

## Frame ops
Ctrl+C / Ctrl+X / Ctrl+V copy/cut/paste frame (photo + crop included),
Ctrl+D duplicate, P lock frame, W flip frame orientation (also right-click),
Alt+drag onto another frame swaps photos (animated dashed arrow),
Delete removes frame/image depending on mode, Ctrl+Z / Ctrl+Shift+Z undo/redo.

## Canvas
n/m zoom (also -/+), 0 fit, F fullscreen, G snapping, ,/. collapse panels,
A Smart Compose, S shuffle, U hide used photos, ? cheat sheet.

## Future
- Template picker by keyboard (open, j/k, Enter).
- Multi-select frames (visual mode) for align/distribute.
- Custom templates with copy/paste of frame arrangements.
- Project switcher/overview (multiple projects); today the top field is the
  project title stored in the project file.
