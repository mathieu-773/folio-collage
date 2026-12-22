# Tauri + Rust backend — feasibility

Status: spike planning, 2026-12-22. Frontend (React/Vite) stays; the
Express server (~1,700 lines, 13 routes) becomes Rust commands.
Rune (Anomaly) was considered and rejected for this step: it is a native
Rust UI framework with no webview, so adopting it means rewriting the
~10,600-line TypeScript UI, not packaging it. It is also pre-release
(pin a git rev, API moves).

## Architecture: render plan boundary

Geometry stays in TypeScript (`shared/geometry.ts` is the single source
of truth). For export the frontend sends Rust a pure pixel-space
`RenderPlan`:

- Canvas: output width/height px, background colour, DPI (for PDF).
- Per frame, in z-order: source path, source crop rect in
  post-EXIF-orientation pixels, rotation (90° steps + fine angle),
  destination rect in output px, corner radius in output px.

Rust executes only: decode → EXIF orient → ICC to sRGB → crop →
Lanczos3 resize → rounded mask → composite → encode. No layout logic,
no 1–2 px parity drift from duplicated math.

Routes → commands: health (drop), fs/list (native dialog instead),
media/scan, media/sample, media/upload (native drop/dialog),
media/image (asset protocol + generated thumbs in app cache),
media/cache/clear, export, export/batch, project/save|open|relink|
relink-file. Autosave moves from localStorage to an app-data file.

## Risk 1 — ICC colour (Display P3 → sRGB)

Current Node pipeline: sharp/libvips + lcms2 via
`.toColorspace('srgb').withIccProfile('srgb')` in `imagePipeline.ts`
and `exporter.ts`; exports embed sRGB ICC + density.

Rust: the `image` crate reads/writes ICC bytes but does not transform.
Use **moxcms** (pure Rust, no C deps): extract ICC from the decoder
(JPEG/PNG/WebP/TIFF) or libheif colour profile (HEIC), build a
transform to sRGB, convert the buffer before compositing. Everything
downstream is uniform sRGB; embed sRGB ICC in final JPEG/PDF.
Optional quality step: 16-bit/linear resize. The P3 sample photo
(`IMG_20260618_coast_sunset_p3.jpg`) is the regression test: export
must not wash out vs the sharp baseline.

## Risk 2 — HEIC (libheif-rs packaging)

No mature pure-Rust HEVC decoder; `libheif-rs` wraps C libheif +
libde265. `embedded-libheif` does not statically link codecs.

- Linux (target): dynamic link system libheif, pin matching feature
  (v1_17…v1_21), declare `libheif1` in `bundle.deb.depends`.
- Windows/macOS later: vcpkg DLLs / bundled dylibs, or swap the HEIC
  branch per-OS (ImageIO on macOS, WIC on Windows).

Design: all decoding behind one `decode_to_srgb(path)` function so the
HEIC branch is swappable via `#[cfg(target_os = ...)]`; put it behind
a Cargo feature (`heic`) for fast spike compiles.

## Risk 3 — WebKitGTK vs Chromium

Tauri on Linux renders in WebKitGTK; everything so far was verified in
Chromium. Code audit 2026-12-22:

- Frame move/resize/crop pan: Pointer Events already. Good.
- **HTML5 drag-and-drop is used** for tray→frame
  (`application/x-folio-photo`), frame swap handle
  (`application/x-folio-swap`), and OS file drop (`Files`) in
  `CanvasWorkspace.tsx`, `FrameView.tsx`, `MediaTray.tsx`.
  Tauri's native file-drop handler intercepts webview drag events and
  can break internal HTML5 DnD. Options: disable Tauri drag-drop
  (`dragDropEnabled: false`, lose OS drop) or convert tray/swap drags
  to Pointer Events and keep native OS drop. Pointer conversion is the
  clean end state.
- No `image-orientation` CSS anywhere; thumbnails must have EXIF
  orientation baked in by Rust (they already are, via sharp pipeline).
- CSS compositing (clip-path, border-radius + overflow, transforms,
  HiDPI) needs one visual pass.

First test (before Rust): run the current localhost app in GNOME Web
(Epiphany = same WebKitGTK engine) and check layout, canvas,
drag interactions, template picker.

Result 2026-12-22 (Epiphany 46.5, WebKitGTK, Xvfb): layout, canvas,
template picker with fit labels, page strip and status bar all render
correctly. Two issues found:

- Native `<select>` elements (Group/Sort, Page Format, Print DPI)
  render as blank white boxes — WebKitGTK form-control styling ignores
  the dark theme. Fix: explicit `color`/`background` + `appearance`
  styling, or custom dropdowns. Cosmetic but must-fix.
- Several media-tray thumbnails showed black/grey while canvas images
  loaded. Thumbs are WebP; possibly lazy-load timing in the headless
  run, needs one re-check with longer wait before blaming WebKitGTK.

Drag interaction was not conclusively tested headless (synthetic X11
input); tray/swap HTML5 DnD conversion to Pointer Events stands.

## Spike plan (prove/kill the risks)

1. WebKitGTK smoke test of current app (Epiphany). ← first test
2. Install Rust toolchain; Tauri shell loading existing `dist/`.
3. `decode_to_srgb` with moxcms; export one page from a RenderPlan;
   pixel-compare against sharp export incl. P3 + HEIC samples.
4. Folder scan + thumbnails via asset protocol; native dialogs.
5. Pointer-Events conversion for tray/swap drags if DnD conflicts.

Estimate: spike ~1 day, usable MVP 1–2 weeks part-time, parity +
packaging (.deb/AppImage) on top. Expected app size 15–30 MB.
Android: not realistic, UI is desktop-shaped.

## Spike result (2026-12-22)

Implemented in `src-tauri/`: Tauri 2 shell (frontendDist `../dist`),
`export_render_plan` command, plus headless CLI mode
`folio --export <plan.json> <out.png>` for testing. Rust release
binary 21 MB. Render plan generated from `computeImageTransform`
(4 frames: Matterhorn, Display P3 rotated 3°, HEIC, Display P3 pano;
A4 landscape @150 DPI, 1754×1240), exported by Rust and by sharp,
pixel-compared:

- Overall mean abs diff 1.0/255, p99 17, 0.16% pixels >32.
- Non-rotated frames: mean 0.21–0.25 — moxcms P3→sRGB and HEIC
  decode match sharp/libvips+lcms2 essentially exactly.
- Rotated frame: mean 5.25, p99 29 — bilinear rotation in the spike
  vs sharp's interpolation; needs a better resampler
  (e.g. `fast_image_resize` / Lanczos rotation) for parity.
- Rust export wall time ~1.0 s for the page.

HEIC in the spike shells out to system `heif-convert` (same first
choice as the Node pipeline); libheif-rs still to wire up — note the
VM's custom libheif 1.23 has no matching -dev package, on stock
Ubuntu 24.04 libheif-dev 1.17 + feature v1_17 applies.

Decision 2026-12-22 (Mathieu): target Linux first, only for now.
libheif-rs against the system library is acceptable; Windows/macOS
HEIC packaging is explicitly out of scope.
