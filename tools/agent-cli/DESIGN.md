# Folio agent CLI/MCP — design + prototype

Goal: an agent makes a good calendar/collage token-efficiently. The hard part
is not layout scripting, it is **positioning images in frames with taste**.
Smart crop is a starting point; the agent must SEE and correct. So the core
design is a visual loop, not a big API:

```
state -> contact (see candidates) -> edit (batch) -> look (see page) -> edit -> export
```

## Research takeaways

- **Anomaly/Baku** (headless Blender for agents): CLI + MCP over one identical
  schema, self-documenting (`ba guide`, `ba describe`), warm session,
  snapshots/rollback, labelled contact sheets, visual verification primitives.
  Lesson: one core, two transports, tool teaches itself in ~100 words.
- **Anomaly/Bloodshot**: `catalog` (discover API), `--pick` (inspect a pixel),
  `measure`/`qa` (cheap CPU checks before expensive render), `--set` (tweak
  params without rebuild), ships an agent skill. Lesson: cheap QA + inspect
  primitives beat re-rendering everything; ship the skill/guide with the tool.
- **MCP token practice**: few intent-shaped tools (catalog cost is paid every
  turn), compact outputs, filter server-side, batch ops, detail on demand,
  return file paths for images instead of base64 (client views at own cost).
- Comparable creative tools (Blender MCP etc.) fail by exposing GUI actions;
  winners expose state + render + edit verbs.

## The surface: 6 verbs, both transports

| Verb | Does | Output |
|---|---|---|
| `state` | project -> pages/frames/photos, short ids pg1/f1/p1, pan/zoom, smart reason | ~170 tokens |
| `photos` | folder -> candidates p1.. size/aspect | ~25 tokens/photo |
| `contact` | labelled contact sheet image of candidates | 1 image |
| `look` | page render + frame-id overlay (f3 p7) | 1 image |
| `edit` | batch ops place/swap/crop/clear, optional after-render | state + 1 image |
| `export` | clean render | file |

Plus `guide` (123 words, the whole manual). MCP mirrors exactly:
folio_state/photos/contact/look/edit/export, stdio, text+paths.

Design rules: short stable ids (never UUIDs in agent view), batch edits in
one call (one round trip per iteration, not per frame), errors name the fix
("bad frame f9 (have f1..f6)"), numbers rounded, no field the agent cannot
act on. Layout/templates/smart-crop stay inside Folio; agent overrides taste.

## Token math (image ≈ w*h/750 tokens, Claude-style)

| View | Size | ~Tokens | Covers |
|---|---|---|---|
| Contact sheet 8 photos | 1024x568 | 776 | all candidates |
| Contact sheet 24 photos | 1024x1704* | ~2,300 | a month of candidates |
| Page look | 1200x848 | 1,357 | whole page positioning |
| Per-photo views x24 | 512x512 ea | ~8,400 | same candidates, 3.6x cost |
| Full-res photo | 4000x3000 | ~16,000 | never needed for choice/crop |

*cap sheets at ~1024 wide; paginate by month. Crop judgement needs ~250px
per frame, not print resolution. One iteration = edit+look ≈ 1.5k tokens;
a 12-page calendar ≈ contact(12) + 12x look + fixes ≈ 25-35k image tokens.

## Prototype (branch muse/agent-cli, nothing pushed)

`tools/agent-cli/folio.mjs` (CLI) + `mcp.mjs` (MCP stdio) + `mkdemo.mjs`.
Headless, sharp-based, reads/writes real .folio.json project format.
Verified on sample-photos demo project: state, contact, look, batch
swap+crop edit with after-render, export, MCP initialize/list/call.
Proof: ~/workspace/your_files/folio-agent-cli-proof/{contact,look-before,look-after,export}.jpg

## Not yet / next

- Layout verbs (template apply, auto-arrange, add page/frame) — reuse shared/layouts.
- Smart-crop on place via index-worker (agent gets FaceFramed start, then taste).
- Crop variants view: 3 pan/zoom options per frame in one strip image.
- Snapshot/undo per edit batch (Baku lesson) — project file copy is enough v1.
- Rust port into folio binary (`folio --agent ...`) for shipped product; Node prototype proves the surface first.
- HEIC in contact/look (sharp cannot; route via existing decode path).

## Round 2 (2026-12-26)
- `layouts` verb: 40 real templates (shared/templates.ts via tsx) + auto modes.
- edit ops: layout{template}, auto{mode:smart|bsp|harmonious,count,seed}
  (shared/layouts.ts, photos preserved/orientation-matched), split{frame,dir},
  merge{a,b}, crop set{pan,zoom} absolute (variants pick).
- place smart-crops by default: folio --index-worker + new folio --smart-solve
  (exact Rust solver, no JS port); why in state; failure -> FallbackCentre+note.
  Detections cached on photoRef.smartDetections.
- `variants --frame f1`: A current / B centre / C smart / D tighter strip, ~756 tok.
- MCP mirrors: folio_layouts, folio_variants (8 tools total).
- Fix: EXIF rotate before extract (pan crop crash on rotated photos).

## Phase 1 (spec implementation, 2026-12-26)

Spec: `docs/agent-interface-specification.md`. Node CLI/MCP now implement:
lock enforcement (frame+page; layout/auto refuse pages with locked frames),
normalized `pan_x/pan_y` in [-1,1] (absolute; -1 flush left/top) + `zoom>=1`
+ `slack` in state, QA warnings (DPI<150, duplicate use, >=50% crop loss,
face near/clipped at edge from cached detections), server-side
photos/contact filters (date range, month, min rating, orientation,
unused_only, limit/offset), `look --frame` dimmed-overflow render, stable
short IDs persisted in `project.agentIds` (pg/p global, f page-scoped,
counters+internal-id maps; deletions never renumber), actionable errors,
atomic headless writes (tmp+fsync+rename) with rolling snapshots in
`.folio-snapshots/` + `undo` verb, `page_add` op, export all pages.
MCP catalog is the spec 6 verbs + guide + undo (layouts/variants CLI-only).
Breaking vs prototype: crop `pan`/`set` are now absolute normalized
(was internal delta); use `pan_delta`/`zoom_mult` for relative moves.
Conflict flagged: spec pan/zoom limits (cover-fit only, no empty gaps)
override Mathieu's earlier full crop freedom for agent edits — agent
place/crop force coverLock and zoom>=1; the GUI keeps full freedom.
Tests: `npm run test:agent`.

## Phases 2-3 + decisions (2026-12-26)

Live IPC in the Tauri app: per-instance Unix socket
`$XDG_RUNTIME_DIR/folio/ipc-<pid>.sock` (0600, discovery
`instances/<pid>.json` with token, dead instances pruned, ambiguous
multi-instance errors list instances; first instance also binds
`ipc.sock`). `project_path` must match when given; mutating verbs need
Settings > Allow Agent Edits (default off). Live selection in state;
Alt+I overlay (deterministic fN + monotonic pN + lock). Edit batches
apply as one undo transaction (whole-project snapshot keyed to edit
sequence; other pages' per-page histories reset — documented trade-off).
Layout/auto live batches execute in the frontend (exact shared TS
templates/smart, smart indexing awaited inside the transaction);
other ops execute in Rust and apply via event. Revision/base_rev
optimistic concurrency: CONFLICT + updated state. Batch errors name
the failing op index.

Rust binary: `folio agent <verb>` + `folio mcp [--inline-images]`
sharing native decode (HEIC/ICC), smart solver, and the GUI RenderPlan
export path. Gaps, honestly: Rust headless layout covers grid templates
+ aspect-grid auto only (exact templates/auto live or Node); frame
look approximates fine rotation; no SQLite exists in Folio — filters
use photoRefs/scan fields only. IDs: pg/f deterministic by order,
p monotonic in `.folio-agent/<project>.ids.json` sidecar (GUI: app
data), `.folio.json` written clean. MCP images are paths by default,
`inline:true`/`--inline-images` returns base64 ImageContent.
