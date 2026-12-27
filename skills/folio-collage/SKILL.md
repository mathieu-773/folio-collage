---
name: folio-collage
description: Assemble and refine photo collages in Folio Collage via folio agent CLI or folio_* MCP tools. Use when curating photos, choosing layouts, or fixing crops in a Folio project, live alongside the user or headless on a .folio.json file.
---

# Folio Collage Skill

Folio Collage is a desktop photo collage editor. Use it via `folio_*` MCP
tools (or `folio agent <verb>` CLI) to curate photos, pick layouts, and
refine crops visually.

Workflow:
1. Call `state` to inspect pages, frames, locks, live selection, QA
   warnings, and `revision`.
2. Filter candidates server-side with `photos` / `contact` (date, month,
   rating, orientation, unused_only). Never inspect full-res photos.
3. Batch changes in one `edit` call (`place`, `swap`, `crop`, `layout`,
   `clear`, `page_add, page_setup`) with `look: true` and `base_rev` from state.
   Smart-crop runs automatically on `place`. Batches are all-or-nothing;
   errors name the failing op index. A `CONFLICT` reply includes fresh
   state — re-plan from it.
4. Respect `locked: true` frames/pages. Use `look` on a specific frame
   to see dimmed overflow before tweaking `pan_x`/`pan_y` (`-1..1`,
   -1 = flush left/top) and `zoom` (`>=1`). `slack` shows travel per
   axis; 0 means zoom in before panning that way.
5. Fix `warnings` (low DPI, duplicates, clipped faces) before `export`.

IDs: `pgN`/`fN` deterministic by order, `pN` monotonic per project.
Live mode (Folio open) auto-discovers over a Unix socket; mutating
verbs need Settings > Allow Agent Edits. Headless has no toggle: file
access is the permission boundary (naming a writable project file
authorizes edit/export/undo on it). `base_rev` is optional but
recommended. Headless edits snapshot first;
`undo` restores. Live batches undo as one Ctrl+Z. Alt+I in Folio shows
the same IDs. MCP images are file paths by default; `inline: true`
returns base64 for sandboxed agents (capped; export is path-only).
