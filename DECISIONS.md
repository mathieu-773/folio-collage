# Decisions

Mathieu's product/technical calls and why. Brief on purpose; the spec
(`docs/`) stays the detailed source of truth.

- **Linux-first, libheif for HEIC.** Folio targets Mathieu's Ubuntu
  desktop (Tauri + WebKitGTK); native libheif decoding instead of
  hoping a WASM fallback keeps up. Other platforms are not a goal.
- **No overlapping templates.** Curated layouts tile the page without
  frames covering each other — print collages read cleaner and every
  photo stays fully visible.
- **Adaptive templates.** Templates reflow to the page's aspect ratio
  and photo count instead of forcing one fixed grid per page size.
- **`n`/`m` zoom keys.** Single-key zoom in/out fits the vim/lazygit
  keyboard-first workflow; no modifier chords for a constant action.
- **Page lock.** A finished page can be locked so later edits to other
  pages can't accidentally disturb it.
- **Mirror the photo, not flip the frame.** Mirroring applies to the
  image inside its frame; frame geometry (and the layout) stays put.
- **Project picker: grid + sidecar + card fan.** Projects open from a
  visual grid (Ctrl+P, brand click, folder button); each project keeps
  a sidecar metadata file, and cards fan their page thumbnails so a
  project is recognisable at a glance, not by filename.
- **Autosave per project, no manual save.** Every project saves itself;
  a Save button/Ctrl+S ritual only invites losing work or wondering
  which copy is current.
- **One "Export project bundle" button + Import in the picker.** A
  bundle is a single zip containing the project and its images, so a
  project can move/backup as one file; importing lives where projects
  are opened, not in a separate dialog.
- **Icon v2 is ground truth.** "Stepped 3-sheet collage + cobalt
  selection frame" from the v2 branding pack; don't redraw or restyle
  it. The in-app transparent variant only adds a subtle baked outline
  so the cream sheet doesn't blend into light backgrounds.
- **DPI metadata in exports.** Print files carry their physical size
  (JPEG JFIF density, PNG pHYs, TIFF resolution) so print shops and
  other tools size pages correctly without asking.
- **Lossy WebP via vendored libwebp.** Real quality-controlled lossy
  WebP (100 = lossless) instead of lossless-only output that's huge
  for photo pages.
- **WebDriver UI testing.** Smoke tests drive the real Tauri window
  (tauri-driver + WebKitWebDriver), because WebKitGTK rendering and
  behaviour are what actually ship — a browser test wouldn't catch
  platform differences.
