# Interaction regression suite

Scripted browser checks for the regression-shaped UI bugs (Dec 2026).
This is the safety net for the store split: refactor slices must keep
it green, one slice per commit, no behaviour change mixed in.

## Run

```bash
npm run test:interaction          # everything, ~3 min
ONLY=frame-drag,pages-zone npm run test:interaction
UPDATE_BASELINES=1 ONLY=visual-baselines npm run test:interaction  # refresh visual baselines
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
| apply-all-spacing | project gutter+margin change: inheriting follows, custom gets new spacing+reflow on apply, locked unchanged, one undo |
| pages-zone | Pages zone arrows switch live, canvas arrows don't |
| slider-alignment | template slider thumbs centred on track, filter count label |
| export-dialog | bundle/project-file exclusivity, used count |
| picker-fan | auto-selected stacked (pre-fan), keyboard/click fan, cap 7 sheets |
| marquee-removal | desk drag: no marquee, no pan, deselect; Shift preserves |
| no-external-toast | template apply + Smart Compose never look like external edits |
| shuffle-17-used | shuffle keeps 17/17 photos, Used badges exact |
| template-apply-warn | fewer slots warns photos removed, undo restores |
| month-search | january/Januar/jan/2026-02 capture-month filter |
| template-slider-range | count range filter 5–10, reset restores 1–20 |
| quick-look-mark | Shift+Space marks/unmarks, Esc exits selection |
| tray-scrollbar-resize | scrollbar vs resize handle no overlap, drag widens |
| corner-radius-apply | apply radius to page, locked unchanged, one undo |
| watcher-reload-palette | Reload Project From Disk command, unchanged reported |
| stars-toggle | Smart Compose stars palette toggle + persisted + toast |
| undo-library-removal | remove from library, undo restores card+frame |
| undo-relink | relink missing (intercepted API), undo restores missing |
| undo-rename | rename project, undo restores title |
| import-errors-avif | .avif accepted, import errors pill/details/dismiss |
| project-setup-inheritance | new page inherits, override stays, reset-to-project |
| frame-rotate-flip | R/Shift+R rotation, fine rotation, W flip |
| frame-swap | X swap mode click target, Esc cancel, undo |
| frame-clipboard | duplicate/copy/paste/cut/delete + undo each |
| frame-resize-aspect | handle drag, Alt+L resize, 1:1 aspect lock holds |
| frame-lock | locked: no drag/handles/delete; unlock restores |
| crop-controls | pan drag, M/N zoom, R rotate, B mirror, C reset |
| compose-stars-hero | 5-star hero area stars on vs off (avg of 3) |
| bsp-shuffle-template-match | BSP/shuffle preserve photos; template auto-match orientation |
| page-ops | duplicate/reorder/rename/lock/delete + undo |
| tray-filters | hide used, usage chips, min rating, folder grouping |
| tray-search-fuzzy | subsequence + folder search, clear restores |
| keyboard-zones | 1/2/3 zones, tray cursor vs canvas nudge, / search |
| palette-commands | palette fuzzy + run shortcuts/setup/toggles |
| tray-scroll-deep | scrollTop invariant: drag phases/cancel, hide-used places, compose/shuffle/template, page switch, search; resize anchor; keyboard nav reveals |
| background-swatch | rainbow+pencil custom colour circle, active state |
| visual-baselines | screenshot states vs baselines/ PNGs, 0.5% pixel diff |

## Limits (honest)

- Chromium + vite, not WebKitGTK/Tauri. Native dialogs, real file
  drop and WebKit quirks are `tests/webdriver/` territory.
- Rescan zero-decode/zero-ML is Tauri-side; web mode asserts the
  observable contract (scan request issued, no ML endpoint,
  placements preserved). The decode-count proof stays unit/Rust.
- Frame geometry is compared relative to the paper, so page-strip
  expand/collapse layout shifts don't false-fail undo checks.
- AVIF/HEIC real decode, native file/folder dialogs, OS drag/drop
  with paths, and the Tauri IPC project-changed ping are not
  web-feasible here; import-errors-avif asserts the accept list and
  the error-reporting UI with an intercepted upload response. Real
  decode stays Rust/unit territory.
- Relink uses an intercepted API response (same shape as the real
  endpoint); the filesystem search itself is backend territory.
- Rename of a non-current picker project has no undo transaction in
  the product, so only current-project rename is asserted.
- Disk-watcher pre-write guard is Tauri-side; web mode asserts no
  false external toast on own edits + the reload command contract.

- Visual baselines are Chromium-rendered; font/rendering changes on
  another machine can diff. Refresh deliberately with
  `UPDATE_BASELINES=1` and eyeball the PNGs before committing.
  Failures write `test-results/interaction/visual-<state>.png` and a
  `.diff.png` mask (red = differing pixels).
- Rescan: the web suite cannot prove zero-decode/zero-ML — decode
  happens in Rust/Tauri, which the browser harness never runs. It
  asserts the observable contract only (scan issued, no ML endpoint,
  placements preserved). The decode-count proof is Rust/unit.
