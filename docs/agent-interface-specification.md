# Folio Collage — Agent-Native Interface Specification (CLI & MCP)

## 1. Overview & Goals

Enable external AI agents (e.g., Antigravity, OpenCode, Claude Code) to assemble and refine photo collages in Folio Collage—either **autonomously** on disk or **collaboratively** alongside the user in a live desktop window—with minimal token overhead.

* **No embedded agent pane:** Folio remains a focused, collage editor. External agents drive Folio via CLI or MCP.

* **Visual taste over GUI scripting:** Layout geometry, templates, and smart-crop stay inside Folio. The agent operates in a closed visual loop to curate photos, choose layouts, and refine framing with taste:

```
state -> photos/contact -> edit (batch) -> look -> edit -> export

```

* **One core, two transports:** A single schema powers both the CLI (`folio agent <verb>`) and the MCP server (`folio mcp`, stdio).

## 2. Dual-Mode Architecture (Live IPC + Headless)

Instead of deferring live integration, the interface supports both execution modes from the start via automatic transport resolution:

### 2.1 Live Session Mode (Local IPC)

When the Folio desktop app (Tauri) is running, it exposes a local IPC server over a Unix domain socket (e.g., `$XDG_RUNTIME_DIR/folio/ipc.sock`, scoped to the user session with `0600` permissions).

* **Auto-discovery:** CLI/MCP checks for an active socket serving the target project (or the currently open project if none is specified).

* **Permission gate:** Read-only verbs (`state`, `photos`, `contact`, `look`, `guide`) can be allowed by default or gated by setting; mutating verbs (`edit`, `export`) require explicit user approval when connected to a live window (e.g., a non-intrusive per-session "Allow Agent Edits" toggle or confirmation prompt in Folio).

* **Native pipeline:** Live mode reuses Folio's in-memory project state, native image decoding (including HEIC), media index (photoRefs/scan metadata; Folio has no SQLite), YuNet face detection, and live canvas updates—eliminating file-sync conflicts.

### 2.2 Headless Mode (Direct File)

When Folio is closed (or when invoked with `--headless` on a closed `.folio.json` file):

* CLI/MCP loads the `.folio.json` project and reads project photoRefs / scans folders natively (no SQLite in Folio; filters use existing captureDate/rating/dimension fields only).

* Mutations use **atomic temp-file writes** (write to `.folio.json.tmp`, `fsync`, rename) so a crash never corrupts the project.

* Falls back to headless rendering for `contact`, `look`, and `export`.

## 3. Human + Agent Co-Creation Semantics

### 3.1 Respecting Locks & Pins

Folio already supports locking/pinning frames and pages/canvases. The agent interface enforces these strictly:

* `state` exposes `locked: true` on any locked page or frame.

* `edit` **refuses** any operation that modifies, swaps, clears, crops, or re-layouts a locked frame or locked page.

* Rejected edits return an actionable error (e.g., `cannot edit f2: frame is locked (unlock in Folio or target another frame)`) and abort the conflicting op cleanly.

### 3.2 Shared Spatial Context (Selection & Agent Overlay)

To let the user say *"adjust the crop on the frame I selected"* or reference frames unambiguously:

* **Live Selection:** In Live IPC mode, `state` includes the user's active GUI selection: `selection: { page: "pg2", frame: "f4" }` (or `null`).

* **Agent ID Overlay (GUI Hotkey):** Add a toggleable overlay in Folio's canvas (bound to a dedicated hotkey, e.g., `Alt+I` / configurable) that renders the exact short IDs (`f1..f6`, assigned photo `p12`, and lock badge) directly over the frames. Both human and agent see identical coordinates.

### 3.3 Undo Integration

* **Live Mode:** Every `edit` batch executes as a **single grouped transaction** on Folio's existing Undo/Redo stack. Pressing `Ctrl+Z` once in Folio reverts an entire agent turn, regardless of how many frames were modified in the batch.

* **Headless Mode:** Before writing a mutated `.folio.json`, save a rolling pre-edit snapshot (e.g., `.folio-snapshots/<timestamp>.json`) and support `folio agent undo` (or rollback) so headless batches remain safe and reversible.

## 4. The 6-Verb Surface (CLI & MCP Parity)

Catalog size stays fixed at **6 verbs** (plus `guide`) to minimize per-turn MCP tool-definition token cost. MCP tools are named `folio_state`, `folio_photos`, `folio_contact`, `folio_look`, `folio_edit`, `folio_export` (plus `folio_guide`), returning compact JSON/text and **local file paths** for images (never base64).

| Verb | Purpose | Output | 
| ----- | ----- | ----- | 
| `state` | Project structure: pages, frames, short IDs, locks, live `selection`, crop + `slack`, smart-crop reason, QA `warnings` | \~170–250 tokens | 
| `photos` | Filtered query over photoRefs/scan metadata (`date_range`, `month`, `min_rating`, `orientation`, `unused_only`, `limit`/`offset`) | \~25 tokens/photo | 
| `contact` | Labelled contact sheet image of filtered candidates (`p1..pN`, capped at \~1024px wide, paginated) | 1 image path | 
| `look` | Page render with frame-ID/photo-ID/lock overlays, **or** single-frame crop-context render (`--frame f3`) | 1 image path | 
| `edit` | Atomic batch of ops (`place`, `swap`, `crop`, `clear`, `layout`, `page_add, page_setup`), optional `look: true` for post-edit render | updated `state` (+ optional 1 image path) | 
| `export` | Clean full-resolution render via Folio's export pipeline | output file path(s) | 

### 4.1 `look` Modes & Future Canvas Chrome

1. **Page View (`look pg1`):** Renders the full collage page at \~1200px on the long edge with unobtrusive corner labels (`f3 p7`, lock icon if locked).

   * *Scope & Future-Proofing Note:* Folio is currently a pure photo collage editor (commonly used to build the top collage pages for external DIY online calendars; Folio does not render calendar grids or typography itself). If future versions of Folio add page chrome, margins, borders, or typography, `look` must render the full composed canvas so the agent evaluates true visual balance.

2. **Frame Crop-Context View (`look pg1 f3`):** Renders a single frame at \~512px with the **uncropped overflow of the source photo shown dimmed (\~30% opacity)** outside the frame boundary. This lets the agent see what lies just outside the crop (e.g., a clipped head or elbow) and nail `pan`/`zoom` in a single turn.

### 4.2 Smart-Crop on `place`

When `edit` executes a `place` op without explicit crop coordinates, Folio automatically runs its deterministic YuNet/smart-crop solver to give the agent a face-framed starting point. The agent only overrides framing where visual taste requires adjustment.

## 5. Data Contracts & Agent-Native Ergonomics

### 5.1 Short Stable IDs

* Never expose UUIDs or raw file paths in agent state. Use compact IDs: `pg1..pgN`, `f1..fN`, `p1..pN`.

* **Stability rule (decided 2026-12-26):** `pgN`/`fN` are deterministic by order (page order / frame order in page), recomputed per state — `.folio.json` stays clean, no agent IDs persisted in it. `pN` is monotonic via a session/sidecar index (`.folio-agent/<project>.ids.json` headless, app data in GUI) so photos keep numbers across deletions. Renumbering between `state` and `edit` is caught by `base_rev` (below).

### 5.2 Normalized Crop & Slack

Vision models struggle with arbitrary pixel offsets and waste turns panning along axes with zero overflow.

* Parameterize `pan_x` and `pan_y` strictly on the clamped cover-fit overflow in `[-1.0, 1.0]` (`-1.0` = flush left/top, `0.0` = centered, `1.0` = flush right/bottom), with `zoom >= 1.0` relative to cover-fit. Empty gaps are mathematically impossible.

* Round all numbers to 2 decimal places.

* Expose available overflow in `state` as `slack: [dx, dy]` (e.g., `slack: [0.42, 0.00]`) so the agent immediately knows it can pan horizontally but cannot pan vertically without zooming in.

### 5.3 Inline Deterministic QA (`warnings`)

Cheap CPU/index checks eliminate visual guesswork and extra turns. Both `state` and `edit` append a compact `warnings` list (omitted if empty):

* **Low print resolution:** Effective DPI drops below print threshold after zoom (e.g., `f2: 148 DPI (low)`).

* **Duplicate usage:** Same photo placed across multiple pages (`p14 used on pg1, pg4`).

* **Severe crop loss:** Aspect mismatch discards excessive image area (`f4: 64% cropped — consider portrait slot`).

* **Edge proximity:** YuNet face bounding box sits too close to a frame edge (`f3: face near top edge`).

### 5.4 Actionable Errors

Every error message states what failed and lists the valid recovery options:

* `bad frame f9 on pg1 (have f1..f6)`

* `cannot edit pg1/f2: frame is locked`

* `unknown photo p99 (run photos or contact to list candidates)`

## 6. Agent Skill & Self-Documentation

The tool ships with a compact **Agent Skill** (`skills/folio-collage/SKILL.md`) and exposes the same condensed instructions via both `folio agent guide` and the MCP `initialize` `instructions` field (\~120 words):

```
# Folio Collage Skill
Folio Collage is a desktop photo collage editor. Use it via `folio_*` MCP tools (or `folio agent <verb>` CLI) to curate photos, pick layouts, and refine crops visually.

Workflow:
1. Call `state` to inspect pages, frames, locks, live selection, and QA warnings.
2. Filter candidates server-side with `photos` / `contact` (use date, rating, orientation, unused_only). Never inspect full-res photos.
3. Batch changes in one `edit` call (`place`, `swap`, `crop`, `layout`, `clear`) with `look: true` to inspect the result. Smart-crop runs automatically on `place`.
4. Respect `locked: true` frames/pages. Use `look` on a specific frame to see dimmed overflow before tweaking `pan_x`/`pan_y` (`-1..1`) and `zoom` (`>=1`).
5. Fix `warnings` (low DPI, duplicates, clipped faces) before calling `export`.

```

## 7. Token Budget Reference

Using standard vision-token estimation ($\approx w \times h / 750$ tokens per image):

| View | Resolution | \~Tokens | Purpose | 
| ----- | ----- | ----- | ----- | 
| Contact sheet (8 photos) | 1024×568 | \~775 | Quick candidate scan | 
| Contact sheet (24 photos) | 1024×1704 | \~2,300 | Full month / batch of candidates | 
| Page `look` | 1200×848 | \~1,360 | Whole-page balance & framing | 
| Frame crop-context `look` | 512×512 | \~350 | Exact pan/zoom with dimmed overflow | 
| Full-res source photo | 4000×3000 | \~16,000 | Never sent to agent | 

A typical edit-and-verify turn costs \~1.5k tokens; assembling and polishing a 12-page collage set stays within \~25k–35k image tokens total.

## 8. Implementation Plan

1. **Phase 1 — Protocol Freeze (Node Prototype in `tools/agent-cli`):**

   * Add layout/template ops (`layout`), lock enforcement, normalized `pan`/`slack`, inline QA `warnings`, server-side `photos`/`contact` filters, and `look --frame` dimmed-overflow rendering.

   * Validate end-to-end with external agents (OpenCode / Antigravity) on real multi-page collages.

2. **Phase 2 — Live IPC & GUI Co-Creation (Tauri / Rust):**

   * Add local Unix domain socket IPC server to the Folio Tauri backend with the live-edit permission gate.

   * Wire `edit` batches directly into Folio's native Undo/Redo transaction stack.

   * Expose live `selection` in `state` and add the hotkey-toggleable **Agent ID Overlay** to the canvas.

3. **Phase 3 — Unified Rust Binary & Skill Packaging:**

   * Port `folio agent` and `folio mcp` into the main Rust binary so both live and headless modes share Folio's native HEIC decode, color management, and YuNet smart-crop (shared Rust core = export parity).

   * Bundle `skills/folio-collage/SKILL.md` in the repository and MCP `instructions`.

## 9. Decisions (Mathieu, 2026-12-26)

1. **Crop clamp is a non-issue:** agent `pan_x/pan_y` in [-1,1], `zoom >= 1`
   cover-fit only. (GUI keeps full crop freedom; agent edits force cover.)
2. **IDs:** session-scoped/sidecar, `.folio.json` clean. Deterministic
   `pgN`/`fN` by order; monotonic `pN` from the sidecar/session index.
3. **IPC security:** `project_path` must match on every call when given;
   mutating live verbs require the **Allow Agent Edits** toggle (default
   off). Socket 0600 + per-instance token; no further overengineering
   (same-user processes are trusted once the toggle is on).
4. **Optimistic concurrency:** `state` returns `revision`; `edit` accepts
   `base_rev`. Mismatch returns `CONFLICT` plus the updated state.
5. **Batch atomicity:** staged all-or-nothing; errors name the failing
   op index (`op 2 (crop): ...`).
6. **MCP images:** file paths by default; `inline: true` per call or
   `--inline-images` on the MCP server returns base64 ImageContent for
   sandboxed agents that cannot read local paths.
7. **Discovery:** `$XDG_RUNTIME_DIR/folio/instances/<pid>.json` per
   instance (dead instances pruned); ambiguous multi-instance calls
   error listing the instances. Export parity via the shared Rust core.
8. **No SQLite:** Folio has no SQLite schema; photo filters use only
   existing fields (captureDate, rating, dimensions/orientation,
   usage). Speculative index features are later work.

## 10. Rough-edge fixes (2026-12-27)

1. **Live revision is frontend-authoritative.** The frontend syncs its
   own `agentRevision()` with the snapshot; `state` returns it and
   `edit` checks `base_rev` against it. (Rust cannot recompute it:
   `ensure_ids` mutates the snapshot before hashing.) Conflict errors
   carry structured `expected`/`current` with the frontend's actual
   current revision; a mismatch against a just-synced snapshot is
   reported as an internal live-sync bug, not "retry state".
2. **Stored records keep their shape.** Headless edit/undo on an
   app-data record (`{id,title,createdAt,modifiedAt,state}`) preserves
   the wrapper (modifiedAt bumped); `.folio.json` is the flat export
   format and stays flat.
3. **External edits reload live.** The GUI watches the active stored
   record; a clean editor reloads external changes automatically,
   a dirty editor keeps its edits and warns. Same-project reopen
   follows the same rule.
4. **Discoverability:** MCP instructions name the Allow Agent Edits
   gate; `folio_layouts` is an MCP tool; `state.warnings` is always
   present (`[]` when none) and frame `locked/pan/zoom/slack/why`
   are always present (`false`/`null` when unset); `folio_photos`
   fields map file=filename, date=captureDate, ar=aspectRatio,
   w/h=width/height, paginated by limit (default 100) + offset.
