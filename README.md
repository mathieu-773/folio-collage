# Folio — Collage Studio

A fast, local-first desktop collage editor inspired by the simplicity of **ifolor** and the offline focus of **PhotoCollage**. Runs entirely locally with zero cloud dependencies, zero external font requests, canonical EXIF/ICC color management, native `.heic` decoding, and exact mathematical parity between live preview and full-resolution export.

## Features

- **Three-Pane Collapsible Studio Workspace**
  - **Smart Media Tray (left, resizable & collapsible):** Drag-and-drop OS files or open any local folder (with recursive subfolder scanning). Defaults to **Group by Month → Sort by Star Rating (high → low, unrated last)**. Features fuzzy filename/folder search (`/`), prominent **Hide used** toggle (`U`), semi-transparent **white film + checkmark** overlay and `Used N×` badge on placed photos, and a collapsible **Filters** drawer (Orientation, Minimum Rating slider, Year/Date range, Usage).
  - **Interactive Print Canvas (center):** Real-quality WebP previews (`preview` upgrading to `hi` on deep zoom), neutral desk backdrop with pan (`Space` + drag / middle-click) and zoom (`Ctrl` + scroll), and **Fullscreen Preview** (`F`) hiding all panels and editor chrome.
  - **Context-Sensitive Inspector (right, collapsible):** **Canvas** tab (print/ratio presets including `10×15`, `10×17`, `13×18`, `15×20`, `20×30`, `A4/A3`, `4:3`, `3:2`, `16:9`, `1:1`; DPI; solid background swatches; live-reflowing linked Gutter & Outer Margin; 16 curated SVG-preview templates; collapsible **Layout Generator** & **Layers** list) and **Frame** tab (aspect ratio presets, quick `W ↔ H` flip, 4 z-order layer buttons, corner radius, live effective DPI meter, `−90°`/`+90°` & fine rotation, zoom, Reset/Auto-Fit, collapsible exact geometry & Cover-Lock toggle).
- **Precision Interaction & Snapping**
  - **Unmistakable Modes:** Single-click for **Frame Mode** (solid cobalt border + 8 resize handles + floating quick bar); double-click / `I` / `Enter` for **Image Crop Mode** (dimmed inactive frames, bright active frame, translucent ghost overflow, rule-of-thirds grid).
  - **Magnetic Snapping:** Snaps edges and centers to canvas edges, outer margin, centerlines, other frames' edges/centers, exact physical gutter offsets, and equal gaps. Hold **`Shift` or `Ctrl`** to bypass snapping and gutter enforcement.
  - **Overlapping & Swapping:** `Alt+Click` cycles buried overlapping frames (plus the **Layers** list). Swap photos via drag grip (`⇄`), Swap Pick Mode (`X`), or right-click menu. Drag photos directly from the tray or OS desktop onto any frame to replace, or onto the canvas to create new frames.
- **Phased Layout Generation (Preserving Photos)**
  - **Phase 1:** 16 curated normalized templates + **BSP / guillotine randomizer** respecting exact physical margins and gutters.
  - **Phase 2:** **Harmonious aspect-ratio slicing trees** with preset combos and toggleable custom allowed ratio chips (`4:3`, `3:4`, `3:2`, `2:3`, `1:1`, `16:9`, `4:5`) + Hungarian optimal **orientation auto-matching** on shuffle.
  - **Phase 3:** **Smart Compose** using multi-start simulated annealing to match actual photo aspect ratios while awarding larger focal area to higher-rated (5★) photographs.
- **Bulletproof Edge Cases**
  - **Mandatory Undo/Redo:** 150-step immutable stack with drag transactions and 400 ms coalescing for nudges, wheel zoom, and sliders.
  - **Cover-Lock Math:** Exact rotated-corner clamping in `shared/geometry.ts` guarantees zero empty background corner triangles at any free rotation angle (overrideable per frame under Advanced Image).
  - **Canonical Decode & Color Management:** Supports `.jpg`, `.jpeg`, `.png`, `.webp`, and **`.heic` / `.heif`** (via native `heif-convert` CLI with `libheif-js` WASM fallback). Normalizes EXIF Orientation 1–8 and converts embedded wide-gamut ICC profiles (e.g., Display P3) to sRGB identically for previews and exports.
  - **Effective DPI Warnings:** Live badges (`< 150 DPI` warning, `< 200 DPI` info) toggleable and tunable in Settings.
  - **Metadata Fallback:** Missing EXIF dates fall back cleanly to file modification time with a subtle clock indicator; unrated photos sort neatly after rated ones.
  - **Project Persistence & Relinking:** Save/open `.folio.json` with relative + absolute fallback paths, missing-photo placeholders, and batch folder or single-file relinking.
- **Full-Resolution Export**
  - Renders directly from original full-resolution files using the shared `computeImageTransform` geometry math.
  - Formats: **JPEG** (quality 70–100%, `4:4:4` crisp print or `4:2:0`), **Print-Ready PDF** (exact physical page size in mm), **PNG**, **TIFF** (LZW), and **WebP**. Download in browser or save straight to disk.

## Quick Start

```bash
# Install dependencies (bun or npm)
bun install

# Build client & server bundles
npm run build

# Start local studio server (default port 8080)
npm start
```

Open `http://localhost:8080`. The bundled `sample-photos/` library loads automatically on startup and includes multi-month EXIF dates, XMP star ratings, an **EXIF Orientation=6** portrait photo, a real **`.heic`** photo, a **Display P3 ICC-tagged** sunset photo, and a stripped low-resolution `whatsapp_chat_photo.jpg` (file-mtime fallback + low-DPI warning test).

For development with hot reload:

```bash
npm run dev:server   # API server on :8080
npm run dev          # Vite dev server on :5173 (proxies /api to :8080)
```

### System Requirements for Native `.heic`

On Linux/Ubuntu, `libheif-examples`, `libheif-plugin-libde265`, and `libheif-plugin-x265` enable fast native `heif-convert` decoding (with automatic `libheif-js` WASM fallback if absent).

## Keyboard Shortcuts

Press **`?`** (works across international layouts, including Swiss CH `Shift + '`) to toggle the interactive shortcut cheat sheet.

| Context | Key | Action |
|---|---|---|
| Frame Mode | `h/j/k/l` or Arrows | Nudge frame (`Shift` = fine 0.5 mm) |
| Frame Mode | `w` / `x` / `Del` | Flip `W↔H` / Swap photo / Delete frame |
| Frame Mode | `[` `]` / `{` `}` | Send backward / Bring forward / Back / Front |
| Frame Mode | `Alt+Click` | Cycle buried overlapping frames |
| Drag / Resize | Hold `Shift` or `Ctrl` | Bypass magnetic snapping & gutter |
| Image Crop Mode | Double-click / `i` / `Enter` | Enter or exit crop mode |
| Image Crop Mode | `r` / `Shift+r` | Rotate inner image `+90°` / `−90°` |
| Image Crop Mode | `c` / `+` `-` / `Del` | Reset Auto-Fit / Zoom / Remove photo |
| Layout & UI | `s` / `a` / `u` / `g` | Shuffle / Smart Compose / Hide used / Toggle snap |
| Layout & UI | `/` / `,` `.` / `f` / `0` | Search / Toggle panels / Fullscreen / Reset zoom |
| Global | `Ctrl+Z` / `Ctrl+Shift+Z` | Undo / Redo |
| Global | `Ctrl+S` / `Ctrl+O` / `Ctrl+E` | Save / Open / Export |

Right-click any **frame** (with Aspect Ratio & Layer Order submenus), **empty canvas**, or **Media Tray thumbnail** for full context menus.

## Project Structure

```
shared/       # Pure TS engine shared by preview & export (geometry, snapping, templates, layouts, fuzzy, presets)
server/       # Express 5 API, EXIF/XMP reader, HEIC/ICC pipeline, folder scanner, exporter, project store
src/          # React 19 + Vanilla CSS studio workbench, Undo/Redo history store, modals, shortcuts
scripts/      # Sample library metadata stamper (EXIF, XMP, Orientation=6, Display P3 ICC, HEIC)
sample-photos/# Curated test photos across 3 subfolders (2025-12, 2026-06, 2026-08)
tests/        # Unit tests, integration tests (incl. HEIC, P3 ICC, pixel parity), Playwright E2E script
docs/         # Original product specification
```

## Agent interface (CLI & MCP)

External agents can drive Folio headless or live alongside you
(spec: `docs/agent-interface-specification.md`, skill:
`skills/folio-collage/SKILL.md`):

```bash
folio agent state [project.folio.json]   # pages/frames/locks/selection/warnings/revision
folio agent contact --project p.folio.json --month 2026-08 --unused-only --out sheet.jpg
folio agent edit p.folio.json '[{"op":"place","frame":"f1","photo":"p3"}]' --out look.jpg
folio agent look p.folio.json --frame f1 --out frame.jpg   # dimmed overflow
folio agent export p.folio.json --out final.jpg
folio agent undo p.folio.json
folio mcp                                # MCP stdio (folio_state/photos/contact/look/edit/export/undo/layouts/guide)
folio mcp --inline-images                # base64 images instead of paths
```

MCP client setup (copy-paste):

```bash
opencode mcp add folio --global -- /usr/bin/folio mcp   # OpenCode
```

```json
{ "mcpServers": { "folio": { "command": "folio", "args": ["mcp"] } } }
```

With the app open, verbs auto-discover the live window over a Unix
socket (`$XDG_RUNTIME_DIR/folio/`, per-instance discovery + token);
mutating live verbs require **Settings > Allow Agent Edits**
(default off) and undo as one Ctrl+Z batch. Headless mode has no GUI
toggle: **file access is the permission boundary** — naming a project
file you can read/write authorizes headless edit/export/undo on that
file (snapshots + undo keep it reversible), so only point agents at
files they may modify. `base_rev` is optional but strongly
recommended; omitting it is a deliberate unconditional edit. Agent
renders are bounded (width <= 4096px, photos limit <= 500, contact
<= 48, edit batch <= 100 ops, state paginated by page); export is
path-only, never inlined base64. The GUI export remains the
full-resolution print path. `Alt+I` shows the agent IDs in the GUI.
Agent crop is cover-fit only (`pan_x/pan_y` in [-1,1], `zoom >= 1`) —
note this intentionally overrides the GUI's full crop freedom for agent
edits. Headless edits are atomic with snapshots in `.folio-snapshots/`;
photo IDs live in a `.folio-agent/` sidecar, `.folio.json` stays clean.
Headless edit also accepts an app-data stored record
(`projects/project-*.json`) and preserves its wrapper shape
(id/createdAt kept, modifiedAt bumped); the live window reloads such
external edits automatically when the GUI editor has no unsaved edits,
and keeps GUI edits (with a warning) when it does.
The Node prototype in `tools/agent-cli/` mirrors the surface (exact
templates headless; sharp rendering can differ from the Rust binary's
native HEIC/ICC pipeline — prefer the binary for export parity).

## Verification

```bash
# Unit & integration tests (geometry Cover-Lock, layouts, snapping, HEIC, EXIF=6, Display P3 ICC, pixel parity, exports, relinking)
npx vitest run

# End-to-end Playwright verification against running server on :8080
python3 tests/e2e/verify_app.py
```

## Desktop app (Tauri, Linux)

Linux-first native build: React frontend in WebKitGTK, Rust backend
(scan, thumbnails, ICC-correct export via moxcms, HEIC via libheif).
No localhost server needed. App icon: v2 "stepped 3-sheet collage"
(`src-tauri/icons/`; transparent variant with a subtle baked sheet
outline at `public/folio-icon.svg`).

Prerequisites (Ubuntu 24.04+):

```bash
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev \
  librsvg2-dev libheif-dev libwebp-dev pkg-config libssl-dev
# Rust toolchain via https://rustup.rs
npm install
npm run desktop:dev     # build frontend + run the app
npm run desktop:build   # .deb / AppImage bundle
```

The browser/Express mode (`npm start`) still works for development.

Exports embed print DPI metadata and sRGB ICC profiles for JPEG
(JFIF density), PNG (pHYs + ICC), TIFF (resolution tags + ICC), and
PDF (physical page size in mm). WebP export is screen-only via vendored
libwebp at the chosen quality (100 = lossless) and does not embed print
DPI or ICC metadata.

Desktop notes:
- Hidden files and directories starting with `.` are skipped during folder scans.
- `folio --scan <folder> [--recursive] [--cache-dir <dir>] [--progress]` writes progress lines to `stderr` when `--progress` is passed, keeping `stdout` strictly valid JSON.
- The desktop GUI enforces a single-instance lock (`gui.lock` in app data); launching a second instance focuses the existing window.
- All live agent IPC sockets (per-instance and legacy `ipc.sock`) require the discovery token from `$XDG_RUNTIME_DIR/folio/instances/`.

### Packaging a `.deb` (and `.tar.xz`)

```bash
npm run build
cargo build --profile dist --manifest-path src-tauri/Cargo.toml
FOLIO_ORT_LIB=/path/to/onnxruntime-linux-x64-1.32.0/lib/libonnxruntime.so \
  ./scripts/package-deb.sh /tmp/folio-pkg
```

Always run `npm run build` before `cargo build --profile dist` so the
binary embeds the production frontend instead of a dev URL.
`scripts/package-deb.sh` enforces that invariant (checks zero
`127.0.0.1:8080` hits and embedded `/fonts/InterVariable.woff2`) and
handles native libraries as follows:

- **Declared via `Depends:` (not bundled):** `libwebkit2gtk-4.1-0`,
  `libjavascriptcoregtk-4.1-0`, `libsoup-3.0-0`,
  `libgtk-3-0t64 | libgtk-3-0`, and `libheif1` (dynamically linked as
  `libheif.so.1`; distro packaging avoids ABI mismatch and brings HEVC
  decoders).
- **`libwebp` (static by default):** compiled into `folio` from the
  `webp` crate's vendored C source, so `libwebp.so.7` is not in
  `NEEDED`. `package-deb.sh` checks `readelf -d` and only appends
  `libwebp7` if a build dynamically links it.
- **Bundled under `/usr/share/folio/`:** `smart/libonnxruntime.so`
  (v1.32.0, `dlopen`ed via `ort` `load-dynamic` inside `--index-worker`;
  copied with `cp -L` to dereference symlinks), `smart/yunet.onnx`,
  `smart/dfine.onnx`, `smart/THIRD_PARTY.md`,
  `smart/ThirdPartyNotices.txt`, and `skills/folio-collage/SKILL.md`.
  The app falls back cleanly to centre crop if the smart runtime is
  absent.

Building with `--no-default-features` drops libheif (falls back to
`heif-convert`) and lossy WebP (falls back to lossless-only) for
platforms without those libraries.

UI smoke tests drive the real Tauri window via WebDriver
(tauri-driver + WebKitWebDriver): see `tests/webdriver/README.md`.
