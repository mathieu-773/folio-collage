# Collage Editor — Product Specification

> **Vision:** A fast, local-first, customizable desktop collage editor inspired by the simplicity of the **ifolor** calendar creator and the offline focus of **PhotoCollage**, designed to be snappier, more versatile, and easy to iterate on with a coding agent.

## 1. Core Concepts & Terminology

* **Canvas:** The fixed-aspect-ratio or fixed-physical-dimension page (e.g., `4:3`, `10 cm × 17 cm`, A4/A3 at 300 DPI). Stored internally in normalized coordinates (`0.0–1.0` or `mm`) and rendered to exact pixel dimensions on export.

* **Background:** A solid static color by default (with potentially gradients/images/patterns,  out of scope for v1).

* **Frame (Slot):** An **axis-aligned** rectangular container placed on the canvas. Invisible on its own; it defines the visible crop boundary of the image placed inside it.

  * Frames **do not rotate** (for now in v1). To switch orientation (e.g., `4:3` → `3:4`), resize or use a quick aspect-ratio flip toggle in the right panel.

  * Frames support **z-index / layer ordering** (Bring Forward, Send Backward, Bring to Front, Send to Back) so they can overlap when desired.

* **Gutter & Outer Margin:** The uniform spacing between adjacent frames (and around the canvas edge) showing the background color. Adjustable with a single thickness control.

* **Inner Image:** The photo contained inside a Frame. It has an independent **pan `(x, y)`**, **zoom (`scale`)**, and **rotation (`θ`)**, and is cleanly clipped to the Frame's edges.

  * Supports quick `90°` step rotation (the common case) plus free-angle fine rotation.

## 2. UI Layout

Three-pane workspace optimized for focus and quick collage building:

* **Left Panel — Media Tray (Collapsible):**

  * **Import:** Drag-and-drop files or choose a local folder (with a toggle to recursively scan subfolders).

  * **Top Bar:** Grouping, sorting, and filter controls. Defaults to **Group by Month → Sort by Star Rating (high to low)**.

  * **Photo Grid:** Thumbnails showing `[star badge, capture date, and a subtle "used" indicator / count badge]` so you can track which photos are already placed.

* **Center — Canvas Workspace:**

  * Interactive collage canvas surrounded by neutral padding.

  * **Real-Quality Preview:** Renders sharp previews reflecting actual input image quality (not blurry placeholders), while staying responsive.

  * Collapse both side panels for an unobstructed fullscreen preview mode.

* **Right Panel — Inspector & Settings (Collapsible):**

  * Context-sensitive tabs:

    * **Canvas / Collage Settings:** Page size/aspect ratio, DPI, background color, gutter width, outer margin, template picker, and layout generator controls (layout generator controls may also be in a top bar).

    * **Selected Frame Settings:** Frame aspect ratio presets (e.g., `4:3`, `3:4`, `1:1`, `16:9`, Free, other common image formats), quick orientation flip (`W ↔ H`), z-order layer buttons, corner radius `[optional]`, inner image `90°` rotate / free rotate slider, and a "Reset / Auto-Fit" button.

* Hide less commonly used settings or more advanced settings behind dropdowns (keep state), So the interface stays relatively easy to navigate and understand

* Code and design with keyboard shortcuts in mind

  * create sensible keyboard shortcuts for commonly used actions

    * vim-style keybindings welcome (r for rotate for example, when in photo context as an examplle would be such a sensible thoughtful keyboard shortcut), or hjkl for adjusting images as well as arrowkeys (for fine adjustments where mouse is unsuitable)

## 3. Smart Media Tray (Filters & Sorting)

All metadata is read locally from **EXIF / XMP** tags (falling back gracefully to file creation/modification date when missing).

### Default Behavior

* **Group by:** Month (`YYYY-MM`, optionally nested under Year).

* **Sort within group by:** Star rating (`5` → `0`, unrated last), then capture date.

### Additional Practical Filters & Sorts

Hide advanced filters like most webpages behind a dropdown or some other form such that the normal view does not get cluttered.

* `[Orientation filter: Landscape / Portrait / Square — super helpful when filling a specific slot shape.]`

* `Usage filter: Hide already-used photos / Show only unused photos / Show count badge (e.g., "Used 1×"). -> definitely needs to be incorporated, best choice is to overlay a white transparent film with a big checkmark to show it as already selected, also add toggle to hide already selected images`

* `[Date range / Year filter: Quickly narrow down to just 2026 when building an annual calendar.] `

* `[Minimum star rating slider: e.g., show only ≥ 3 stars.]`

* `[Quick search: Filename or subfolder text filter.] -> yes fuzzy search for filenames etc. to pinpoint a specific image that is desired`

* `[Secondary sort options: Capture date (oldest/newest first), filename, or aspect ratio.]`

## 4. Interaction, Snapping & Overrides

Not every action needs to have a button in the interface, make sensible choices what needs a button what can purely stay a keyboard shorcut (help sheet opens with ? (so shift+’ in Ch keyboard), and what belongs in a right click menu. I personally like good right click menus, many actions can be put there (e.g. rotation in addition to keyboard shorctu) common actions should also easily be done (e.g. keyboard shortcut + right click menu, or dedicated button/interface)

* **Dragging & Resizing Frames:**

  * Moving or resizing a frame automatically snaps to:

    * Canvas edges / outer margin.

    * Center lines (horizontal & vertical).

    * Other frames' edges and centers, **respecting the global gutter thickness** by default.

  * Visual guide lines appear proactively while dragging to show alignment and equal spacing.

* **Fine-Tuning Override:**

  * Holding `Shift` or `Ctrl` temporarily disables snapping and gutter enforcement for pixel-precise or overlapping placement.

* **Inner Image Manipulation:**

  * Drag inside a selected frame to pan; scroll/pinch to zoom; quick buttons for `-90°` / `+90°` and reset.

  * Double-click (or toggle edit mode) to switch cleanly between moving the **Frame** vs. panning the **Image inside the Frame**.

* **Frame Image Swapping:**

  * Dragging a photo from the tray onto an occupied frame replaces it.

  * `Option to swap a photo from one frame to another (easy to use UI)`

## 5. Templates & Phased Layout Generation

Because generating *universally* aesthetic layouts for arbitrary aspect ratios is hard, the layout system should be built in three clear phases:

* **Phase 1 — Premade Templates + Basic Randomizer:**

  * Curated JSON templates (grid, hero + side column, feature + bottom strip, overlapping stack, etc.) stored in normalized coordinates.

  * Basic **Binary Space Partitioning (BSP / guillotine cut)** randomizer taking `N` frames and subdividing the canvas with the configured `gutter`.

* **Phase 2 — Smart Mathematical Aspect-Ratio Combos:**

  * Allow the user to pick allowed frame aspect ratios (e.g., `{4:3, 3:4, 1:1}`).

  * Provide built-in **mathematically harmonious ratio presets** where cells naturally tile with zero awkward slivers (for example, pairs/trios of `4:3` and `3:4` around a `1:1` anchor, or classic grid ratios matched to the canvas aspect ratio).

  * A "Shuffle / Regenerate" button cycles layouts while **preserving already-placed photos** in the slots.

  * `[Optional: Smart auto-match that assigns landscape photos to landscape slots and portrait photos to portrait slots on shuffle.]`

* **Phase 3 — Smart Layout algorithm**

  ??? Agent may decide on its own, how to best achieve sth like that.

## 6. Supported Formats & Export

* **Input Formats:**

  * Standard: `.jpg` / `.jpeg`, `.png`, `.webp`.

  * **`.heic` / `.heif` support:** High priority for modern phone photos (especially iPhone, modern Androids).

    * *Implementation note:* Browsers generally **do not** decode HEIC natively outside Safari. Supporting `.heic` cleanly is much easier with a native/local backend (e.g., Rust + `libheif` bindings or bundled `heif-convert` / ImageMagick CLI fallback) that generates cached thumbnails for the UI and decodes full-resolution pixels on export.

  * Always respect **EXIF Orientation** tags automatically on both preview and export so photos never appear sideways.

* **Export Formats:**

  * **JPEG** (configurable quality, e.g., `90–100%`, chroma subsampling option for crisp print output).

  * **? (what is common format?)**

* **Resolution Fidelity:**

  * Export renders from the **original full-resolution files** using the exact same normalized coordinate math as the preview canvas.

## 7. Common Pitfalls & Edge Cases (Design & UX)

(Note: potentially add a settings page where more advanced in dept things like low DPI warnings could be toggled off if they annoy the user)

Reliable well designed UNDO is MANDATORY implemenation!

These are the subtle failure modes that make or break a collage editor:

 1. **Panning or zooming into the "void":**

    * *Problem:* Zooming out too far, panning too far, or rotating an image by a free angle (e.g., `12°`) leaves empty background triangles/bars showing inside the frame.

    * *Smart recovery:* Default to **Cover-Lock mode** (clamping zoom & pan so the image always fills 100% of its frame, automatically zooming in slightly when rotated). Provide a one-click **"Fit / Fill Frame"** reset button, and allow overriding Cover-Lock only if the user intentionally wants whitespace inside a frame.

 2. **Double-handling EXIF Orientation:**

    * *Problem:* Phone photos often store pixels sideways and rely on an EXIF tag (`Orientation: 6`). If preview and export handle it inconsistently, images rotate unexpectedly or crops shift.

    * *Mitigation:* Normalize image orientation immediately during decode so preview, thumbnails, and export share one canonical pixel orientation.

 3. **Printing blurry / low-res images silently:**

    * *Problem:* Dragging a small messenger image or zooming a photo `5×` into a large print slot looks fine on a laptop screen but prints pixelated.

    * *Mitigation:* Show a subtle **effective DPI / resolution warning badge** on a frame whenever the cropped image drops below a target threshold (e.g., `< 150 DPI` warning, `< 200 DPI` info) for the selected physical print size.

 4. **Accidental loss of photo adjustments on layout change:**

    * *Problem:* Switching templates or clicking "Shuffle" wipes out the photos you already placed or resets your careful pan/zoom crops.

    * *Mitigation:* Preserve placed images across template switches/shuffles (re-mapping by slot order) and keep a reliable **Undo / Redo** stack for both frame and inner-image edits.

 5. **Fighting the snapping system:**

    * *Problem:* Magnetic snapping makes fine micro-adjustments frustrating or keeps jumping between two competing guides.

    * *Mitigation:* Use a small snap threshold (e.g., `6–8 px` in screen space), clear visual guide lines showing *what* you snapped to, and instant bypass while holding `Shift` or `Ctrl`.

 6. **Ambiguous click target (Frame vs. Inner Image):**

    * *Problem:* Trying to drag a frame but accidentally panning the photo inside (or vice versa).

    * *Mitigation:* Make the active mode visually unmistakable (e.g., solid border with resize handles = Frame mode; dimmed outside area + image outline = Image Crop/Pan mode). (how to switch between? click twice on image to edit image once for frame maybe?) sth smart like that

 7. **Missing or inconsistent metadata (dates/ratings):**

    * *Problem:* Screenshots, WhatsApp downloads, or stripped JPEGs lack `DateTimeOriginal` or star ratings, causing them to vanish or sort randomly.

    * *Mitigation:* Fall back to file modification date (flagged with a subtle indicator) and put unrated photos cleanly after rated ones instead of hiding them.

 8. **Duplicate or missing source files on reopen:**

    * *Problem:* Moving a folder on disk breaks saved collage project files.

    * *Mitigation:* Store relative paths (when inside the project folder) plus absolute fallback paths in the project JSON, and show a clean "Relink missing photo" placeholder if a file disappears.

 9. **Overlapping frame selection frustration:**

    * *Problem:* A large transparent/overlapping frame sits on top and blocks clicking the frame beneath it.

    * *Mitigation:* Provide a simple layer list or cycle-select shortcut (`Alt+Click`) so buried frames are always reachable.

10. **`.heic` / color profile surprises:**

    * *Problem:* Modern phone photos use Display P3 color profiles or `.heic` containers; ignoring color profiles can make exported JPEGs look slightly washed out compared to the preview.

    * *Mitigation:* Convert embedded color profiles consistently to sRGB during preview/export decoding.