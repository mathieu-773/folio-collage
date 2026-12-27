# Decisions

Mathieu's product/technical calls and why. Brief on purpose; the spec
(`docs/`) stays the detailed source of truth.

- **Linux-first, libheif for HEIC.** Folio targets Mathieu's Ubuntu
  desktop (Tauri + WebKitGTK); native libheif decoding instead of
  hoping a WASM fallback keeps up. Other platforms are not a goal.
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
- **Linux packaging and native dependencies (`scripts/package-deb.sh`).**
  - `libheif1`: dynamically linked (`libheif.so.1`) and declared via
    `DEBIAN/control` `Depends:` so `apt` installs the distro library and
    HEVC decoders. Never bundle distro `.so` files inside the `.deb`.
  - `libwebp`: statically compiled from the `webp` crate's vendored C
    source by default (not in `NEEDED`). `scripts/package-deb.sh`
    checks `readelf -d` and only adds `libwebp7` to `Depends:` if a
    build actually links `libwebp.so.7`.
  - `libonnxruntime.so` (v1.32.0): dynamically `dlopen`ed inside the
    isolated `--index-worker` subprocess (`ort` `load-dynamic`).
    Bundled into `/usr/share/folio/smart/libonnxruntime.so` (with
    `cp -L` to dereference symlinks) alongside `yunet.onnx`,
    `dfine.onnx`, `THIRD_PARTY.md`, and `ThirdPartyNotices.txt`. The
    app degrades gracefully to centre crop if those files are absent.
  - Build-order invariant: always run `npm run build` before
    `cargo build --profile dist`. `scripts/package-deb.sh` rejects
    binaries containing `127.0.0.1:8080`, missing
    `/fonts/InterVariable.woff2`, or bad permissions/payloads.

- **Bundles: all changes since Mathieu's last pull.** Handovers are one
  zip (bundle + patches + short summary) covering everything since the
  base commit he actually has, base stated explicitly — never a bundle
  whose prerequisite is a branch tip only the agent has. Only bundle
  when he says; fixes accumulate first.
- **Smart-crop ML runs adhoc on place, not over the whole tray.**
  ~400 tray photos, ~50 used: precomputing all is mostly wasted
  compute. Place with centre crop instantly, run ML in the background,
  glide to the smart crop when done — the motion reads as "found the
  best crop", not a loading glitch. Cache per photo so re-placing is
  instant.
- **Command palette (Ctrl+Shift+P) for rare actions.** "Rescan
  Library (EXIF / Stars)" and similar infrequent actions live
  in the palette and context menus, not as permanent UI buttons —
  no clutter for things used rarely.
- **Rescan is metadata only.** "Rescan Library (EXIF / Stars)"
  re-checks EXIF/stars/dates from file headers; it must not
  re-decode the library or re-run smart-crop ML. Unchanged photos
  keep thumbs and detections; only a changed file is re-inspected,
  and only that photo's detections are invalidated.
- **Picker fan: big consistent fan (C1).** The cleaned-up small
  right-peek fan is too timid and inconsistent (empty/single-page
  cards don't move). Mathieu prefers the wide C1 fan for all page
  counts. Final pick (2026-12-27): **4b, lift above the plane,
  zoom-limited** — fan rises with deep shadow; empty/single-page
  lift + tilt. Geometry revised same day after seeing a 3-page
  project fan at half width: **constant total fan at any count**
  (2 pages ±26px/±4°, 3 pages ±40px/±6°, 4+ ±44px/±7°), sheets
  capped at **7** (per-sheet step shrinks as sheets are added),
  scale .90, lift −65% so sheets cross the frame top. The initial
  auto-selected card stays stacked (no pre-fan); keyboard
  navigation / click fans it, hover always fans unless already
  fanned.
- **Tray scroll never moves on drop.** Dropping a photo into the
  canvas must not scroll the media tray; he's working in that month.
- **Agent interface (2026-12-26).** External agents via CLI/MCP, no
  embedded pane. Session-scoped short IDs, `.folio.json` stays clean;
  `base_rev` optimistic concurrency; edit batches all-or-nothing;
  image paths by default with an inline-images option for sandboxed
  MCP clients; live-instance discovery via runtime dir. Crop pan
  [-1,1] / zoom ≥1 is full compositional freedom within cover-fit —
  no empty gaps, nothing practical excluded.
  MCP hardening (2026-12-27): strict schemas + bounded outputs
  (render width ≤4096, limits/ops/state paginated); Allow Agent
  Edits gates live mutations only — headless permission boundary is
  file access itself; `base_rev` stays optional (recommended),
  omitting it is a deliberate unconditional edit.
- **Alt+I is the debug view.** One toggle shows agent IDs/lock
  badges and the smart-crop overlay (boxes, eyes, CropReason,
  subject/maybe/background colours) together; Esc or Alt+I turns
  it off. The Settings smart-debug toggle stays for smart-only.
- **Lock icons: one orange, everywhere.** Locked state uses a single
  orange token across frame badge, page overview badge, inspector,
  context menu, status bar and Alt+I overlay. Locked pages get the
  same top-left lock badge as locked frames in the bottom overview
  bar, visible whether the page is active or not.
- **Page transition G (locked 2026-12-27, supersedes D5).** No tilt,
  no scale — Mathieu hated the tilt: 0.6° at real paper width is a
  13px horizon slope, a rotation wheel, not a slide. Pure
  translateX + opacity: incoming 84px, outgoing 56px parallax
  beneath it, fade 0.1→1 / 1→0, 4px overshoot at 72%, 300ms.
  Distances scale with paper width (mockup 440px, real ~3x; capped
  x2, so 168/112px and 8px overshoot at full size), approved in a
  real-size mockup (variant G). Direction-aware, interruptible, off
  under prefers-reduced-motion. Only transform+opacity animate;
  will-change during the slide, paper colour transition suppressed,
  so WebKitGTK composites instead of repainting.
- **No marquee selection (2026-12-27).** Mathieu doesn't need a
  selection area; removed entirely. It also hijacked frame drags
  (desk pointerdown overwrote the move drag), so frames could not
  be dragged individually. Frame drag has absolute priority;
  multi-select is Shift/Ctrl+click, empty-desk click deselects.
- **16:9 story layouts (approved 2026-12-27).** Nine templates
  (story-*, 7-10 frames): 2-4 heroes carry the month plus smaller
  supporting frames, mixed landscape/portrait slots, deliberately
  bigger size variance — not one hero plus confetti. Tuned for
  16:9 landscape pages; portrait pages transpose like other
  landscape-tuned templates.
- **Layout heroes vary position (2026-12-27).** Don't put the hero
  always top-left across a template set — repetitive over months.
  The 16:9 phone-ratio pack (4:3/3:4 slots, 0-2 padding frames)
  distributes heroes TR/CR/BC/CL/BR/C/TL via mirrored/flipped
  variants, ratios unchanged.
- **Tray Space is quick-look, not selection (2026-12-27).** Space on
  the highlighted tray photo opens a fullscreen preview (macOS Quick
  Look / Nautilus Sushi style): Space/Esc closes, Left/Right steps
  through tray order, minimal filename/date/stars/print-size meta.
  Preview only — opening and navigating never change selection.
  Deliberate marking moved to Shift+Space.
- **Project page setup with per-page overrides (2026-12-27).** Page
  setup (format/size/orientation, DPI, background, inner gutter +
  outer margin) lives once as the project default in the right
  sidebar **Project** tab (Page Setup only; no templates/advanced).
  Canvas tab: Templates open, one collapsed Page Setup section,
  Advanced collapsed. A page inherits by default (`pageSetupOverride:
  null`); editing its setup creates a grouped override (format / DPI /
  background / spacing), so a cover can override margins only.
  Changing the project setup propagates to inheriting pages/groups;
  overridden pages stay until **Apply to all pages (overrides custom,
  locked unchanged)**, which clears every unlocked page's override —
  custom edits can then be made on top again. New pages inherit;
  duplicate keeps the source override. Locked pages keep their
  effective setup unchanged and are reported, never silently changed.
  `document.canvas` always stores the effective resolved setup, so
  rendering/export/old readers are unaffected; legacy projects migrate
  with the first page as project default and differing pages as
  overrides. Agent op: `page_setup {scope:project|page|apply_all|reset,set?}`.
- **Pages is keyboard zone 4.** Library 1 / Canvas 2 / Inspector 3 /
  Pages 4 (plain or Ctrl+number; clicking the page strip also enters
  it). In the Pages zone hjkl/arrows move the selected page and show it
  immediately — cursor is the open page, no Enter needed (Mathieu,
  2026-12-27); Esc returns to Canvas. This keeps page navigation from
  colliding with frame nudging (Canvas) and tray cursor movement (Library).
- **Packed 13-16 layouts (approved 2026-12-27).** Six templates
  (packed-*, 13-16 frames) for packed months on 16:9 pages: hero
  hierarchy and mixed landscape/portrait/square slots survive the
  count, heroes distributed rather than always top-left. Template
  count slider range is derived from frameCount, so its max adapts
  12 -> 16 automatically; nothing hardcoded.
- **Shuffle never drops placed work (2026-12-27).** Shuffle/BSP slot
  count is floored at the current frame count; a stale generator
  count (or the old harmonious 16-cap) can no longer silently remove
  frames/photos. Template apply with fewer slots than placed photos
  warns explicitly (undo available). Tray "Used" is derived from
  actual placements across all pages, recomputed on every change.
- **Smart Compose stars toggle (2026-12-27).** Palette command
  "Toggle Smart Compose Stars" + Settings switch, default on,
  persisted. Off = hero weighting ignores ratings (e.g. cover page),
  layout driven by aspect ratios only.
- **AVIF import (2026-12-27).** `.avif` joins HEIC/HEIF on the libheif
  decode path (same ISO-BMFF container, AV1 coding; needs libheif's
  dav1d/aom decoder plugin, present on Ubuntu). Import/decode/thumb/
  preview only — no AVIF export. **Import errors are never silent:**
  unsupported image formats (RAW, GIF, BMP, JXL, …) and undecodable
  files are reported with count + filenames in the toast and name +
  reason in the tray details panel, for folder scan and drag/drop
  upload alike. Non-image sidecars (.xmp/.txt) in a scanned folder
  stay ignored.
- **No disk-watcher poll (2026-12-27).** The 2.5s external-change
  watcher is removed: it kept misclassifying Folio's own writes
  (template apply, Smart Compose) and reloading mid-edit. The project
  file is private to Folio. Headless CLI/MCP writes ping the running
  GUI over live IPC (`project-changed`), which reloads when clean and
  warns when dirty; palette "Reload Project From Disk" covers the
  manual case; autosave checks the disk record before every write and
  refuses to silently overwrite an external change.
- **Export project dialog (2026-12-27).** One "Export project…"
  button, exclusive radio: Bundle (.folio.zip, used photos only by
  default, checkbox to include all library images) or Project file
  only (.folio.json, paths only, (i) hover explains restore needs the
  originals in place). Missing photo files in a bundle are reported
  in a toast, never silently skipped.
