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
- **Tray Mode** — T focuses the media tray, h/j/k/l moves the highlight in
  the grid, Enter places the highlighted photo, Esc/T leaves.
  `/` jumps to fuzzy search from anywhere; Esc in search unfocuses it
  (query kept) so hjkl works again. Space opens a fullscreen quick-look
  preview of the highlighted photo (Space/Esc closes, Left/Right steps
  through tray order; preview only, selection unchanged).
- **Tray selection** — highlight and selection are separate. A plain click
  only moves the highlight (same as hjkl) and never opens selection UI.
  Selection UI (checkboxes + toolbar: Auto-Arrange / Remove / Done) appears
  via the tray's **Select** button (stays until Done/Esc), or automatically
  on Ctrl/Cmd+click, Shift+click range, Ctrl+A, Shift+hjkl, or Shift+Space
  marking; auto-entered selection hides again at one photo or fewer.
  Enter/Delete act on the selected set only in selection mode, otherwise
  on the highlighted photo. Esc exits selection mode and clears it.
- **Page Locked** — edits rejected with a toast until unlocked in the strip.

## Page flow
Alt+Left / Alt+Right switches pages (and Alt+Shift+Left / Alt+Shift+Right
reorders the active page from anywhere). **4** (or clicking the strip) enters
the Pages zone: hjkl/arrows move the selected page and show it immediately
(cursor is the open page, no Enter needed), Alt+Left / Alt+Right (or Alt+h/l)
reorders the active page, and Esc returns to Canvas. Zone keys own hjkl/arrows,
so they never nudge frames or move the tray cursor. Page strip: drag to reorder
smoothly, click the top-left lock icon to lock finished pages, and right-click
any page for rename, lock, duplicate, reorder, and delete. Ctrl+E export
(single page or all-pages ZIP), Ctrl+S save project, Ctrl+O open.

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
