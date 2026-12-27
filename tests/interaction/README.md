# Interaction regression suite

Scripted browser checks for the regression-shaped UI bugs (Dec 2026).
This is the safety net for the store split: refactor slices must keep
it green, one slice per commit, no behaviour change mixed in.

## Run

```bash
npm run test:interaction          # everything, ~1 min
ONLY=frame-drag,pages-zone npm run test:interaction
node tests/interaction/run.mjs --list
```

One command: spawns its own vite dev server on a free port, drives
headless Chromium against seeded projects (localStorage seed, API
intercepted — no backend, no network beyond localhost), prints
PASS/FAIL per check plus a summary, exits non-zero on failure.
Failure screenshots land in `test-results/interaction/<group>.png`.

Requirements: `npm install` (vite) and a Chromium. `puppeteer-core`
is resolved from node_modules, falling back to
`~/workspace/tools/headless-test/node_modules` on the Muse VM.
Chromium resolution: `CHROME_PATH`, then the headless-test browser
glob, then `chromium`/`google-chrome` on PATH.
`FOLIO_URL=http://127.0.0.1:5173/` reuses a running dev server.

## Groups

| Group | Guards against |
|---|---|
| frame-drag | marquee hijacking frame pointerdown; shift-click multi; desk deselect |
| crop-double-press | crop toggle lag, duplicate Done buttons, drag after crop exit |
| tray-scroll-drop | tray scrollTop jumping on click-select / drag-drop (499-photo tray) |
| selection-highlight | highlight ≠ selection; Esc clears selection |
| transition-no-tilt | page transition rotation/scale/vertical drift (G: pure translateX) |
| quick-look | Space preview, arrow stepping, selection untouched |
| rescan-no-ml | rescan metadata-only contract, placements preserved |
| undo-compose-shuffle-page | compose/shuffle/page-add as single undo entries, exact restore |
| gutter-reflow | gutter change reflows placed frames, photos preserved |
| apply-all-locked | apply-to-all overrides custom, locked unchanged |
| pages-zone | Pages zone arrows switch live, canvas arrows don't |
| slider-alignment | template slider thumbs centred on track, filter count label |
| export-dialog | bundle/project-file exclusivity, used count |

## Limits (honest)

- Chromium + vite, not WebKitGTK/Tauri. Native dialogs, real file
  drop and WebKit quirks are `tests/webdriver/` territory.
- Rescan zero-decode/zero-ML is Tauri-side; web mode asserts the
  observable contract (scan request issued, no ML endpoint,
  placements preserved). The decode-count proof stays unit/Rust.
- Frame geometry is compared relative to the paper, so page-strip
  expand/collapse layout shifts don't false-fail undo checks.
