//! Agent-native interface (spec: docs/agent-interface-specification.md).
//!
//! One core, two transports: `folio agent <verb>` CLI and `folio mcp`
//! stdio, plus the live IPC server the desktop window exposes on a Unix
//! socket. Headless mode operates on a `.folio.json` file (atomic writes,
//! snapshots, undo); live mode operates on the frontend-synced snapshot
//! and applies edit batches back into the GUI as one undo transaction.
//!
//! Honest gaps vs the Node prototype / GUI: Rust layout templates cover
//! the grid family exactly; other templates and auto modes run in the
//! live frontend (exact shared TS logic) or the Node prototype headless.
//! There is no SQLite media index in Folio — photo filters run over
//! project photoRefs / native folder scan metadata (captureDate, rating,
//! dimensions), degrading to rating 0 / file-date when metadata is absent.

use crate::export::{export_plan_sync, render_plan_buffer, PlanFrame, RenderPlan};
use crate::media::{decode_to_srgb, fallback_cache_dir, scan_folder_impl, write_atomic};
use image::{Rgba, RgbaImage};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use tauri::Emitter;

pub const INSTRUCTIONS: &str = "Folio Collage is a desktop photo collage editor. Use folio_* tools to curate photos, pick layouts, and refine crops visually. Live edits/exports need Settings > Allow Agent Edits (default off); headless file access is the permission boundary for a named project file. Workflow: 1. folio_state — pages, frames, locks, selection, QA warnings. 2. folio_layouts for template ids. 3. folio_photos/folio_contact with server-side filters (date, month, rating, orientation, unused_only; limit/offset paginate, max 500/48); never inspect full-res photos. 4. Batch changes in one folio_edit with look:true and base_rev from state (optional but recommended); smart-crop runs on place. 5. Respect locked frames/pages. folio_look on one frame shows dimmed overflow before tweaking pan_x/pan_y (-1..1) and zoom (>=1); slack shows travel per axis. 6. Fix warnings before folio_export.";

const GUIDE_FULL: &str = "Folio Collage agent interface — loop: state -> contact -> edit -> look -> edit -> export
  folio agent state [project]                 pages/frames/photos pg1 f1 p1, pan/zoom/slack, locks, selection, warnings, revision
  folio agent photos [dir] [--project f] [--date-from --date-to --month --min-rating --orientation --unused-only --limit --offset]
  folio agent contact [dir] --out s.jpg [same filters]   labelled sheet <=1024px wide (SEE candidates)
  folio agent look [project] [--page pg1] [--frame f3] --out p.jpg   page+overlay, or frame+dimmed overflow (SEE)
  folio agent layouts                         template ids + auto modes
  folio agent edit [project] '<ops>' [--out p.jpg] [--base-rev R]   atomic batch; ops:
    place {page?,frame,photo,smart?,pan_x?,pan_y?,zoom?}  swap {a,b}  clear {frame}
    crop {frame,pan_x,pan_y,zoom} absolute | crop {frame,pan_delta:[dx,dy],zoom_mult}
    layout {template}  auto {mode:smart|bsp|harmonious,count,seed}  split {frame,dir}  merge {a,b}
    page_add {template?,name?}  page_setup {scope:project|page|apply_all|reset,set?} (locked pages keep setup; batch all-or-nothing)
  folio agent export [project] [--page pg1] --out f.jpg  clean full-res render (all pages if no --page)
  folio agent undo [project]                  snapshot restore (headless) / one live batch
  folio mcp                                   MCP stdio server (folio_state/photos/contact/look/edit/export/undo/layouts/guide)
Live: with the Folio app open, verbs auto-discover its socket under
$XDG_RUNTIME_DIR/folio/ (per-instance discovery file + token; mutating
live verbs need Settings > Allow Agent Edits). --headless forces file
mode, --live forces the socket. Headless permission boundary is file
access itself: naming a readable/writable project file authorizes
headless edit/export/undo on it (snapshot + undo keep it reversible);
there is no GUI toggle in headless mode. base_rev is optional but
strongly recommended; omitting it is a deliberate unconditional edit.
Bounds: render width <=4096px, photos limit <=500, contact <=48,
edit batch <=100 ops, state pages paginated (page_offset/page_limit,
max 100). Inline images are capped; export is path-only. pan_x/pan_y in [-1,1] (-1 flush left/top),
zoom >=1 cover-fit; slack = travel per axis. Judge from images.";

// ---------- bounds + structured errors ----------
// Every agent-facing size is bounded before allocation: a single
// argument must never be able to OOM/abort the server process.
pub const MAX_RENDER_WIDTH: u32 = 4096;
const MAX_RENDER_HEIGHT: u32 = 8192;
const MAX_RENDER_PIXELS: u64 = 32 * 1024 * 1024;
const MAX_PHOTOS_LIMIT: usize = 500;
const MAX_CONTACT_LIMIT: usize = 48;
const MAX_OPS: usize = 100;
const MAX_STATE_PAGES: usize = 100;
const MAX_WARNINGS: usize = 100;
const MAX_INLINE_BYTES: u64 = 8 * 1024 * 1024;
const ERR_PREFIX: &str = "ERR_JSON:";
/// Encode a structured error into the String error channel shared by
/// CLI / MCP / live IPC, so codes survive every transport hop.
fn agent_error(code: &str, message: impl Into<String>) -> String {
    format!("{ERR_PREFIX}{}", json!({ "code": code, "error": message.into() }))
}
fn invalid(message: impl Into<String>) -> String { agent_error("invalid_argument", message) }
/// Classify plain internal errors so MCP/CLI always emit a code.
fn classify_error(message: &str) -> &'static str {
    let m = message.to_lowercase();
    if m.contains("locked") { "locked" }
    else if m.contains("not found") || m.starts_with("unknown photo")
        || m.starts_with("unknown frame") || m.starts_with("unknown page") { "not_found" }
    else if m.contains("permission") || m.contains("allow agent edits") { "permission_denied" }
    else if m.starts_with("bad ") || m.starts_with("unknown op") || m.starts_with("unknown verb")
        || m.starts_with("missing") || m.contains("needs a") || m.contains("needs pan")
        || m.contains("is empty") || m.contains("not valid json") { "invalid_argument" }
    else { "error" }
}
fn error_payload(e: &str) -> Value {
    if let Some(payload) = e.strip_prefix("CONFLICT_JSON:") {
        if let Ok(v) = serde_json::from_str::<Value>(payload) { return v; }
    }
    if let Some(payload) = e.strip_prefix(ERR_PREFIX) {
        if let Ok(v) = serde_json::from_str::<Value>(payload) { return v; }
    }
    json!({ "code": classify_error(e), "error": e })
}
fn checked_render_width(width: u32, canvas: &Value) -> Result<u32, String> {
    if width == 0 || width > MAX_RENDER_WIDTH {
        return Err(invalid(format!(
            "width {width} out of range (1..={MAX_RENDER_WIDTH}px; renders are bounded before allocation)")));
    }
    let height = ((width as f64) * f(canvas, "heightMm") / f(canvas, "widthMm").max(0.001)).round();
    if !height.is_finite() || height > MAX_RENDER_HEIGHT as f64
        || (width as u64) * (height.max(1.0) as u64) > MAX_RENDER_PIXELS {
        return Err(invalid(format!(
            "render {width}x{height:.0}px exceeds the bounded size (max {MAX_RENDER_WIDTH}px wide, {MAX_RENDER_HEIGHT}px tall); pass a smaller width")));
    }
    Ok(width)
}

// ---------- small Value helpers ----------
fn s(v: &Value, k: &str) -> String { v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string() }
fn f(v: &Value, k: &str) -> f64 { v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0) }
fn b(v: &Value, k: &str) -> bool { v.get(k).and_then(|x| x.as_bool()).unwrap_or(false) }
fn r2(n: f64) -> f64 { (n * 100.0).round() / 100.0 }
fn r3(n: f64) -> f64 { (n * 1000.0).round() / 1000.0 }
fn clamp(v: f64, lo: f64, hi: f64) -> f64 { v.min(hi).max(lo) }
fn arr(v: &Value, k: &str) -> Vec<Value> { v.get(k).and_then(|x| x.as_array()).cloned().unwrap_or_default() }

/// Content revision for optimistic concurrency: FNV-1a over the
/// edit-relevant project JSON. `state` exposes it; `edit` accepts
/// expect_revision and refuses if the project moved under the agent.
fn canonical(v: &Value) -> String {
    match v {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            format!("{{{}}}", keys.iter()
                .map(|k| format!("{}:{}", serde_json::to_string(k).unwrap(), canonical(&map[*k])))
                .collect::<Vec<_>>().join(","))
        }
        other => other.to_string(),
    }
}
pub fn revision_of(project: &Value) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    let empty = json!(null);
    let text = format!("{}|{}|{}",
        canonical(project.get("pages").unwrap_or(&empty)),
        canonical(project.get("photoRefs").unwrap_or(&empty)),
        canonical(project.get("agentIds").unwrap_or(&json!({}))));
    for byte in text.bytes() {
        // TS/Node hash the same canonical JSON as UTF-8 bytes
        // (TextEncoder), so revisions match across implementations.
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("r{hash:016x}")
}
fn conflict_error(j: &Value, base_rev: &str, selection: Value, dpi_threshold: f64) -> String {
    conflict_error_current(j, base_rev, &revision_of(j), selection, dpi_threshold, false)
}
/// `current` is authoritative (live: the frontend's own revision, which
/// Rust cannot recompute exactly — ensure_ids mutates the snapshot and
/// JS/Rust number/undefined canonicalization differ). `sync_bug` marks
/// expected == snapshot revision yet frontend disagreed: retrying state
/// cannot fix that, so say so instead of advising a retry.
fn conflict_error_current(j: &Value, base_rev: &str, current: &str, selection: Value,
                          dpi_threshold: f64, sync_bug: bool) -> String {
    let mut state = state_of(j, selection, dpi_threshold);
    state["revision"] = json!(current);
    let error = if sync_bug {
        format!("CONFLICT: internal live-sync mismatch: edit base_rev {base_rev} matched the                  synced snapshot but the Folio window reports current revision {current};                  re-running state will not fix this — please report it (workaround: --headless)")
    } else {
        format!("CONFLICT: edit base_rev {base_rev} but project is {current} (re-run state and retry)")
    };
    format!("CONFLICT_JSON:{}", json!({
        "error": error, "code": "conflict",
        "expected": base_rev, "current": current, "state": state,
    }))
}
/// Frontend ack for a revision mismatch carries structured
/// {code, expected, current}; fall back to parsing the message.
fn ack_revision_mismatch(ack: &Value) -> Option<(String, String)> {
    let e = ack.get("error").and_then(|v| v.as_str())?;
    if ack.get("code").and_then(|v| v.as_str()) == Some("revision_mismatch")
        || e.contains("revision mismatch") {
        let expected = ack.get("expected").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let current = ack.get("current").and_then(|v| v.as_str()).unwrap_or("").to_string();
        Some((expected, current))
    } else { None }
}

// ---------- stable short IDs (persisted, never renumbered) ----------
// pgN/pN project-global, fN page-scoped. Additive optional fields
// (agentId on entities + agentIds counters/maps): old readers ignore
// them, and a sidecar/session index was rejected because stored GUI
// projects have no file to sidecar against and copies/merges would lose
// or fork the mapping. Merging two projects: duplicate agentIds are
// reassigned by ensure_ids (first wins), counters stay monotonic.
// ---------- project page-setup inheritance (mirrors shared/pageSetup.ts) ----------
fn setup_group(canvas: &Value, keys: &[&str]) -> Value {
    let mut out = json!({});
    for k in keys { out[*k] = canvas.get(*k).cloned().unwrap_or(Value::Null); }
    out
}
fn diff_setup(project: &Value, effective: &Value) -> Value {
    let mut o = json!({});
    let fmt = ["id","name","widthMm","heightMm"];
    let spacing = ["gutterMm","outerMarginMm","linkMargins"];
    if setup_group(project,&fmt) != setup_group(effective,&fmt) { o["format"] = setup_group(effective,&fmt); }
    if project.get("dpi") != effective.get("dpi") { o["dpi"] = effective.get("dpi").cloned().unwrap_or(Value::Null); }
    if project.get("backgroundColor") != effective.get("backgroundColor") { o["backgroundColor"] = effective.get("backgroundColor").cloned().unwrap_or(Value::Null); }
    if setup_group(project,&spacing) != setup_group(effective,&spacing) { o["spacing"] = setup_group(effective,&spacing); }
    if o.as_object().map(|m| m.is_empty()).unwrap_or(true) { Value::Null } else { o }
}
fn resolve_setup(project: &Value, override_: &Value) -> Value {
    let mut out = project.clone();
    if override_.is_null() { return out; }
    for group in ["format","spacing"] {
        if let Some(obj) = override_.get(group).and_then(|v| v.as_object()) {
            for (k,v) in obj { out[k] = v.clone(); }
        }
    }
    for k in ["dpi","backgroundColor"] {
        if let Some(v) = override_.get(k) { out[k] = v.clone(); }
    }
    out
}
fn normalize_setup(j: &mut Value) {
    if j.get("pages").and_then(|p| p.as_array()).map(|a| a.is_empty()).unwrap_or(true) {
        let doc = j.get("document").cloned().unwrap_or_else(|| json!({}));
        j["pages"] = json!([{ "id": "page-1", "name": "Page 1", "document": doc }]);
    }
    if j.get("pageSetup").map(|v| v.is_null()).unwrap_or(true) {
        j["pageSetup"] = j["pages"][0]["document"]["canvas"].clone();
    }
    let project = j["pageSetup"].clone();
    if let Some(pages) = j["pages"].as_array_mut() {
        for pg in pages.iter_mut() {
            if pg.get("pageSetupOverride").is_none() {
                let ov = diff_setup(&project, &pg["document"]["canvas"].clone());
                pg["pageSetupOverride"] = ov;
            }
            let ov = pg["pageSetupOverride"].clone();
            pg["document"]["canvas"] = resolve_setup(&project, &ov);
        }
    }
}
fn validate_setup_patch(raw: Option<&Value>) -> Result<Value, String> {
    let set = raw.and_then(|v| v.as_object())
        .ok_or_else(|| invalid("page_setup set must be an object"))?;
    const FIELDS: &[&str] = &["id","name","widthMm","heightMm","dpi","backgroundColor","gutterMm","outerMarginMm","linkMargins"];
    for k in set.keys() {
        if !FIELDS.contains(&k.as_str()) { return Err(invalid(format!("unknown page_setup field {k}"))); }
    }
    if set.is_empty() { return Err(invalid("page_setup set needs at least one field")); }
    for (k, lo, hi) in [("widthMm",10.0,2000.0),("heightMm",10.0,2000.0),("dpi",50.0,1200.0),("gutterMm",0.0,100.0),("outerMarginMm",0.0,100.0)] {
        if let Some(v) = set.get(k) {
            if !v.as_f64().map(|n| n.is_finite() && n >= lo && n <= hi).unwrap_or(false) {
                return Err(invalid(format!("page_setup {k} must be a number in [{lo}, {hi}]")));
            }
        }
    }
    for k in ["id","name"] {
        if let Some(v) = set.get(k) {
            if !v.as_str().map(|x| !x.is_empty()).unwrap_or(false) {
                return Err(invalid(format!("page_setup {k} must be a non-empty string")));
            }
        }
    }
    if let Some(v) = set.get("backgroundColor") {
        let ok = v.as_str().map(|x| x.len()==7 && x.starts_with('#') && x[1..].bytes().all(|c| c.is_ascii_hexdigit())).unwrap_or(false);
        if !ok { return Err(invalid("page_setup backgroundColor must be #rrggbb")); }
    }
    if let Some(v) = set.get("linkMargins") {
        if !v.is_boolean() { return Err(invalid("page_setup linkMargins must be boolean")); }
    }
    Ok(Value::Object(set.clone()))
}
fn apply_setup_patch(canvas: &Value, patch: &Value) -> Value {
    let mut out = canvas.clone();
    if let Some(obj) = patch.as_object() {
        for (k,v) in obj { out[k] = v.clone(); }
    }
    if b(&out, "linkMargins") {
        if let Some(g) = patch.get("gutterMm") { out["outerMarginMm"] = g.clone(); }
    }
    out
}

// Gutter/margin re-solve for placed frames (mirrors shared/spacingReflow.ts):
// guillotine partition, split ratios preserved, new gutter/margin exact,
// images/crops untouched. No-split layouts fall back to content-box affine.
fn reflow_spacing(pg: &mut Value, prev: &Value, next: &Value) {
    if f(prev, "gutterMm") == f(next, "gutterMm")
        && f(prev, "outerMarginMm") == f(next, "outerMarginMm") { return; }
    if s(&pg["document"], "activeTemplateId") == "overlap-stack" { return; }
    let frames = arr(&pg["document"], "frames");
    if frames.is_empty() { return; }
    let rects: Vec<(f64,f64,f64,f64)> = frames.iter()
        .map(|fr| (f(fr,"x"), f(fr,"y"), f(fr,"w"), f(fr,"h"))).collect();
    let content = |c: &Value| {
        let mx = f(c,"outerMarginMm") / f(c,"widthMm").max(0.001);
        let my = f(c,"outerMarginMm") / f(c,"heightMm").max(0.001);
        (mx, my, (1.0-2.0*mx).max(0.01), (1.0-2.0*my).max(0.01))
    };
    let gx = f(next,"gutterMm") / f(next,"widthMm").max(0.001);
    let gy = f(next,"gutterMm") / f(next,"heightMm").max(0.001);
    let mut out = rects.clone();
    fn solve(idxs: &[usize], rects: &[(f64,f64,f64,f64)],
             old: (f64,f64,f64,f64), new: (f64,f64,f64,f64),
             gx: f64, gy: f64, out: &mut [(f64,f64,f64,f64)]) {
        let affine = |i: usize, out: &mut [(f64,f64,f64,f64)]| {
            let (x,y,w,h) = rects[i];
            out[i] = (new.0 + (x-old.0)/old.2*new.2, new.1 + (y-old.1)/old.3*new.3,
                      w/old.2*new.2, h/old.3*new.3);
        };
        if idxs.len() == 1 { affine(idxs[0], out); return; }
        // widest full-span corridor per axis
        let find = |axis: usize| -> Option<(f64,f64,Vec<usize>,Vec<usize>)> {
            let mut sorted: Vec<usize> = idxs.to_vec();
            sorted.sort_by(|&a,&b| {
                let (sa,sb) = if axis==0 {(rects[a].0,rects[b].0)} else {(rects[a].1,rects[b].1)};
                sa.partial_cmp(&sb).unwrap_or(std::cmp::Ordering::Equal)
            });
            let mut best: Option<(f64,f64,Vec<usize>,Vec<usize>)> = None;
            let mut max_end = f64::NEG_INFINITY;
            for i in 0..sorted.len()-1 {
                let r = rects[sorted[i]];
                max_end = max_end.max(if axis==0 {r.0+r.2} else {r.1+r.3});
                let n = rects[sorted[i+1]];
                let next_start = if axis==0 {n.0} else {n.1};
                if next_start > max_end + 1e-6
                    && best.as_ref().map(|b| next_start-max_end > b.1-b.0).unwrap_or(true) {
                    best = Some((max_end, next_start, sorted[..=i].to_vec(), sorted[i+1..].to_vec()));
                }
            }
            best
        };
        let sx = find(0); let sy = find(1);
        let score_x = sx.as_ref().map(|s| (s.1-s.0)/old.2).unwrap_or(-1.0);
        let score_y = sy.as_ref().map(|s| (s.1-s.0)/old.3).unwrap_or(-1.0);
        if score_x < 0.0 && score_y < 0.0 {
            for &i in idxs { affine(i, out); }
            return;
        }
        if score_x >= score_y {
            let (gs, ge, first, second) = sx.unwrap();
            let old_first_w = gs - old.0;
            let old_second_w = old.0 + old.2 - ge;
            let avail = (new.2 - gx).max(0.01);
            let first_w = avail * old_first_w / (old_first_w + old_second_w).max(1e-6);
            solve(&first, rects, (old.0,old.1,old_first_w,old.3),
                  (new.0,new.1,first_w,new.3), gx, gy, out);
            solve(&second, rects, (ge,old.1,old_second_w,old.3),
                  (new.0+first_w+gx,new.1,avail-first_w,new.3), gx, gy, out);
        } else {
            let (gs, ge, first, second) = sy.unwrap();
            let old_first_h = gs - old.1;
            let old_second_h = old.1 + old.3 - ge;
            let avail = (new.3 - gy).max(0.01);
            let first_h = avail * old_first_h / (old_first_h + old_second_h).max(1e-6);
            solve(&first, rects, (old.0,old.1,old.2,old_first_h),
                  (new.0,new.1,new.2,first_h), gx, gy, out);
            solve(&second, rects, (old.0,ge,old.2,old_second_h),
                  (new.0,new.1+first_h+gy,new.2,avail-first_h), gx, gy, out);
        }
    }
    let idxs: Vec<usize> = (0..rects.len()).collect();
    solve(&idxs, &rects, content(prev), content(next), gx, gy, &mut out);
    if let Some(frames) = pg["document"]["frames"].as_array_mut() {
        for (fr, (x,y,w,h)) in frames.iter_mut().zip(out.iter()) {
            fr["x"] = json!(r3(*x)); fr["y"] = json!(r3(*y));
            fr["w"] = json!(r3(*w)); fr["h"] = json!(r3(*h));
        }
    }
}
fn ensure_ids(j: &mut Value) -> bool {
    // Decision 2026-12-26: pgN/fN deterministic by order, recomputed,
    // never persisted in .folio.json; pN monotonic via sidecar/session.
    normalize_setup(j);
    let mut changed = false;
    if j.get("pages").and_then(|p| p.as_array()).map(|a| a.is_empty()).unwrap_or(true) {
        let doc = j.get("document").cloned().unwrap_or_else(|| json!({}));
        j["pages"] = json!([{ "id": "page-1", "name": "Page 1", "document": doc }]);
        changed = true;
    }
    if j.get("photoRefs").is_none() { j["photoRefs"] = json!([]); changed = true; }
    if j.get("agentIds").is_none() { j["agentIds"] = json!({}); changed = true; }
    if j["agentIds"]["byInternalId"]["photos"].is_null() {
        if j["agentIds"]["byInternalId"].is_null() { j["agentIds"]["byInternalId"] = json!({}); }
        j["agentIds"]["byInternalId"]["photos"] = json!({});
        changed = true;
    }
    if let Some(pages) = j["pages"].as_array_mut() {
        for (i, pg) in pages.iter_mut().enumerate() {
            let id = format!("pg{}", i + 1);
            if s(pg, "agentId") != id { pg["agentId"] = json!(id); changed = true; }
            if pg.get("agentFrameNext").is_some() {
                pg.as_object_mut().map(|o| o.remove("agentFrameNext"));
                changed = true;
            }
            if let Some(frames) = pg["document"]["frames"].as_array_mut() {
                for (fi, fr) in frames.iter_mut().enumerate() {
                    let fid = format!("f{}", fi + 1);
                    if s(fr, "agentId") != fid { fr["agentId"] = json!(fid); changed = true; }
                }
            }
        }
    }
    let is_valid_photo_id = |cand: &str| {
        cand.strip_prefix('p')
            .map(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or(false)
    };
    let mut map = j["agentIds"]["byInternalId"]["photos"].as_object().cloned().unwrap_or_default();
    map.retain(|_, v| v.as_str().map(is_valid_photo_id).unwrap_or(false));
    let mut used: Vec<String> = map.values().filter_map(|v| v.as_str().map(|x| x.to_string())).collect();
    let mut next_photo = j["agentIds"]["nextPhoto"].as_u64().unwrap_or(1);
    if let Some(photos) = j["photoRefs"].as_array_mut() {
        for ph in photos.iter_mut() {
            let internal = s(ph, "id");
            if let Some(remembered) = map
                .get(&internal)
                .and_then(|v| v.as_str())
                .filter(|r| is_valid_photo_id(r))
                .map(|x| x.to_string())
            {
                if s(ph, "agentId") != remembered { ph["agentId"] = json!(remembered); changed = true; }
            } else {
                let existing = s(ph, "agentId");
                if is_valid_photo_id(&existing) && !used.contains(&existing) {
                    map.insert(internal, json!(existing.clone()));
                    used.push(existing);
                    changed = true;
                } else {
                    let mut n = next_photo.max(1);
                    while used.contains(&format!("p{n}")) { n += 1; }
                    let id = format!("p{n}");
                    next_photo = n + 1;
                    ph["agentId"] = json!(id.clone());
                    map.insert(internal, json!(id.clone()));
                    used.push(id);
                    changed = true;
                }
            }
            if let Some(n) = s(ph, "agentId").strip_prefix('p').and_then(|d| d.parse::<u64>().ok()) {
                if next_photo <= n { next_photo = n + 1; changed = true; }
            }
        }
    }
    j["agentIds"]["nextPhoto"] = json!(next_photo);
    j["agentIds"]["byInternalId"]["photos"] = Value::Object(map);
    changed
}
fn strip_agent_ids(j: &Value) -> Value {
    let mut copy = j.clone();
    if let Some(obj) = copy.as_object_mut() { obj.remove("agentIds"); }
    if let Some(pages) = copy["pages"].as_array_mut() {
        for pg in pages.iter_mut() {
            if let Some(obj) = pg.as_object_mut() {
                obj.remove("agentId");
                obj.remove("agentFrameNext");
            }
            if let Some(frames) = pg["document"]["frames"].as_array_mut() {
                for fr in frames.iter_mut() {
                    if let Some(obj) = fr.as_object_mut() { obj.remove("agentId"); }
                }
            }
        }
    }
    if let Some(photos) = copy["photoRefs"].as_array_mut() {
        for ph in photos.iter_mut() {
            if let Some(obj) = ph.as_object_mut() { obj.remove("agentId"); }
        }
    }
    if let Some(frames) = copy["document"]["frames"].as_array_mut() {
        for fr in frames.iter_mut() {
            if let Some(obj) = fr.as_object_mut() { obj.remove("agentId"); }
        }
    }
    copy
}
fn sidecar_path(project: &str) -> PathBuf {
    let path = Path::new(project);
    let base = path.file_name().unwrap_or_default().to_string_lossy()
        .trim_end_matches(".folio.json").trim_end_matches(".json").to_string();
    path.parent().map(|p| p.join(".folio-agent").join(format!("{base}.ids.json")))
        .unwrap_or_else(|| PathBuf::from(format!(".folio-agent/{base}.ids.json")))
}
fn load_sidecar(project: &str, j: &mut Value) {
    if let Ok(text) = std::fs::read_to_string(sidecar_path(project)) {
        if let Ok(side) = serde_json::from_str::<Value>(&text) {
            if !side["agentIds"].is_null() { j["agentIds"] = side["agentIds"].clone(); }
        }
    }
}
fn save_sidecar(project: &str, j: &Value) {
    let dest = sidecar_path(project);
    let _ = write_atomic(&dest, json!({ "agentIds": j["agentIds"] }).to_string().as_bytes());
}
fn pages(j: &Value) -> Vec<Value> { arr(j, "pages") }
fn resolve_page_idx(j: &Value, id: Option<&str>) -> Result<usize, String> {
    let pgs = pages(j);
    match id {
        None | Some("") => {
            let active = s(j, "activePageId");
            Ok(pgs.iter().position(|p| s(p, "id") == active).unwrap_or(0))
        }
        Some(id) => pgs.iter().position(|p| s(p, "agentId") == id).ok_or_else(|| {
            format!("bad page {id} (have {})", pgs.iter().map(|p| s(p, "agentId")).collect::<Vec<_>>().join(", "))
        }),
    }
}
fn resolve_frame_idx(pg: &Value, id: &str) -> Result<usize, String> {
    let frames = arr(&pg["document"], "frames");
    frames.iter().position(|fr| s(fr, "agentId") == id).ok_or_else(|| {
        format!("bad frame {id} on {} (have {})", s(pg, "agentId"),
            frames.iter().map(|fr| s(fr, "agentId")).collect::<Vec<_>>().join(", "))
    })
}
fn guard_unlocked(pg: &Value, frame: Option<&Value>) -> Result<(), String> {
    if b(pg, "locked") {
        return Err(format!("cannot edit {}{}: page is locked (unlock it in Folio or target another page)",
            s(pg, "agentId"), frame.map(|fr| format!("/{}", s(fr, "agentId"))).unwrap_or_default()));
    }
    if let Some(fr) = frame {
        if b(fr, "locked") {
            return Err(format!("cannot edit {}/{}: frame is locked (unlock in Folio or target another frame)",
                s(pg, "agentId"), s(fr, "agentId")));
        }
    }
    Ok(())
}
fn photo_by_internal<'a>(j: &'a Value, id: &str) -> Option<&'a Value> {
    j["photoRefs"].as_array()?.iter().find(|p| s(p, "id") == id)
}

// ---------- normalized crop geometry (mirrors shared/geometry.ts) ----------
struct Geom { fw_mm: f64, fh_mm: f64, zoom: f64, max_pan_x: f64, max_pan_y: f64,
              dpi: f64, display_w_mm: f64, display_h_mm: f64, pan_x: f64, pan_y: f64 }
fn geometry(frame: &Value, canvas: &Value, photo: &Value, zoom_override: Option<f64>) -> Geom {
    let fw = (f(frame, "w") * f(canvas, "widthMm")).max(0.001);
    let fh = (f(frame, "h") * f(canvas, "heightMm")).max(0.001);
    let iw = f(photo, "width").max(1.0);
    let ih = f(photo, "height").max(1.0);
    let img = &frame["image"];
    let angle = (f(img, "rotation90") + f(img, "fineRotationDeg")).to_radians();
    let (cos, sin) = (angle.cos(), angle.sin());
    let bw = fw / 2.0 * cos.abs() + fh / 2.0 * sin.abs();
    let bh = fw / 2.0 * sin.abs() + fh / 2.0 * cos.abs();
    let cover = (2.0 * bw / iw).max(2.0 * bh / ih);
    let cover_lock = img.get("coverLock").and_then(|v| v.as_bool()).unwrap_or(true);
    let min_zoom = if cover_lock { 1.0 } else { 0.2 };
    let raw_zoom: f64 = zoom_override.unwrap_or_else(|| {
        let z = f(img, "zoom"); if z > 0.0 { z } else { 1.0 }
    });
    let zoom = if zoom_override.is_some() { clamp(raw_zoom, 1.0, 8.0) }
        else { clamp(raw_zoom, min_zoom, 8.0) };
    let mm_per_px = cover * zoom;
    let (img_w_mm, img_h_mm) = (iw * mm_per_px, ih * mm_per_px);
    let max_u = (img_w_mm / 2.0 - bw).max(0.0);
    let max_v = (img_h_mm / 2.0 - bh).max(0.0);
    // Clamp internal pan exactly like computeImageTransform.
    let (dx, dy) = (f(img, "panX") * fw, f(img, "panY") * fh);
    let (mut u, mut v) = (dx * cos + dy * sin, -dx * sin + dy * cos);
    if cover_lock {
        u = clamp(u, -max_u, max_u);
        v = clamp(v, -max_v, max_v);
    } else {
        u = clamp(u, -(img_w_mm / 2.0 + bw * 0.85), img_w_mm / 2.0 + bw * 0.85);
        v = clamp(v, -(img_h_mm / 2.0 + bh * 0.85), img_h_mm / 2.0 + bh * 0.85);
    }
    Geom { fw_mm: fw, fh_mm: fh, zoom, max_pan_x: max_u / fw, max_pan_y: max_v / fh,
        dpi: 25.4 / mm_per_px, display_w_mm: img_w_mm, display_h_mm: img_h_mm,
        pan_x: (u * cos - v * sin) / fw, pan_y: (u * sin + v * cos) / fh }
}
fn agent_crop(frame: &Value, canvas: &Value, photo: &Value) -> (f64, f64, f64, f64, f64, Geom) {
    let g = geometry(frame, canvas, photo, None);
    let pan = |internal: f64, max: f64| if max > 1e-9 { r2(clamp(-internal / max, -1.0, 1.0)) } else { 0.0 };
    (pan(g.pan_x, g.max_pan_x), pan(g.pan_y, g.max_pan_y), r2(g.zoom),
     r2(g.max_pan_x), r2(g.max_pan_y), g)
}
fn set_agent_crop(frame: &mut Value, canvas: &Value, photo: &Value,
                  pan_x: Option<f64>, pan_y: Option<f64>, zoom: Option<f64>) {
    let (cur_x, cur_y, _, _, _, _) = agent_crop(frame, canvas, photo);
    let z = clamp(zoom.unwrap_or_else(|| f(&frame["image"], "zoom").max(1.0)), 1.0, 8.0);
    let g = geometry(frame, canvas, photo, Some(z));
    let px = clamp(pan_x.unwrap_or(cur_x), -1.0, 1.0);
    let py = clamp(pan_y.unwrap_or(cur_y), -1.0, 1.0);
    frame["image"]["zoom"] = json!(r3(z));
    frame["image"]["panX"] = json!(r3(-px * g.max_pan_x));
    frame["image"]["panY"] = json!(r3(-py * g.max_pan_y));
    frame["image"]["coverLock"] = json!(true);
}
fn visible_window(frame: &Value, canvas: &Value, photo: &Value) -> (f64, f64, f64, f64) {
    let g = geometry(frame, canvas, photo, None);
    let img = &frame["image"];
    let angle = (f(img, "rotation90") + f(img, "fineRotationDeg")).to_radians();
    let (cos, sin) = (angle.cos(), angle.sin());
    let bw = g.fw_mm / 2.0 * cos.abs() + g.fh_mm / 2.0 * sin.abs();
    let bh = g.fw_mm / 2.0 * sin.abs() + g.fh_mm / 2.0 * cos.abs();
    let ww = ((2.0 * bw) / g.display_w_mm.max(0.001)).clamp(0.001, 4.0);
    let wh = ((2.0 * bh) / g.display_h_mm.max(0.001)).clamp(0.001, 4.0);
    let (dx, dy) = (g.pan_x * g.fw_mm, g.pan_y * g.fh_mm);
    let mut u = dx * cos + dy * sin;
    let v = -dx * sin + dy * cos;
    if b(img, "mirror") { u = -u; }
    let cx = 0.5 - u / g.display_w_mm.max(0.001);
    let cy = 0.5 - v / g.display_h_mm.max(0.001);
    (cx - ww / 2.0, cy - wh / 2.0, ww, wh)
}
fn qa_warnings(j: &Value, dpi_threshold: f64) -> Vec<String> {
    let mut warnings = Vec::new();
    let mut usage: HashMap<String, Vec<String>> = HashMap::new();
    for pg in pages(j) {
        let canvas = &pg["document"]["canvas"];
        // DPI is only meaningful with a physical page size; Folio canvas
        // always carries widthMm/heightMm, but skip if absent/zero.
        let physical = f(canvas, "widthMm") > 0.0 && f(canvas, "heightMm") > 0.0;
        for fr in arr(&pg["document"], "frames") {
            if fr["image"].is_null() { continue; }
            let photo = photo_by_internal(j, &s(&fr["image"], "photoId"));
            let pid = photo.map(|p| s(p, "agentId")).unwrap_or_else(|| s(&fr["image"], "photoId"));
            usage.entry(pid.clone()).or_default().push(s(&pg, "agentId"));
            let Some(photo) = photo else {
                warnings.push(format!("{}/{}: photo {pid} not in project library", s(&pg, "agentId"), s(&fr, "agentId")));
                continue;
            };
            let path = s(photo, "absolutePath");
            if !path.is_empty() && !Path::new(&path).exists() {
                warnings.push(format!("{pid}: file missing ({})", s(photo, "filename")));
            }
            let (_, _, _, _, _, g) = agent_crop(&fr, canvas, photo);
            if physical && g.dpi < dpi_threshold {
                warnings.push(format!("{}/{}: {} DPI (low)", s(&pg, "agentId"), s(&fr, "agentId"), g.dpi.round() as i64));
            }
            let zoom = f(&fr["image"], "zoom");
            if zoom > 0.0 && zoom < 1.0 {
                warnings.push(format!("{}/{}: zoom {} below cover (agent crop clamps >=1)",
                    s(&pg, "agentId"), s(&fr, "agentId"), r2(zoom)));
            }
            let (wx, wy, ww, wh) = visible_window(&fr, canvas, photo);
            let loss = ((1.0 - ww * wh) * 100.0).round() as i64;
            if loss >= 50 {
                let frame_aspect = (f(&fr, "w") * f(canvas, "widthMm"))
                    / (f(&fr, "h") * f(canvas, "heightMm")).max(0.001);
                let rot_rad = (f(&fr["image"], "rotation90") + f(&fr["image"], "fineRotationDeg")).to_radians();
                let swapped = rot_rad.sin().abs() > std::f64::consts::FRAC_1_SQRT_2;
                let (eff_w, eff_h) = if swapped {
                    (f(photo, "height"), f(photo, "width"))
                } else {
                    (f(photo, "width"), f(photo, "height"))
                };
                let hint = if eff_w >= eff_h && frame_aspect < 1.0 {
                    " (consider landscape slot)"
                } else if eff_w < eff_h && frame_aspect > 1.0 {
                    " (consider portrait slot)"
                } else { "" };
                warnings.push(format!("{}/{}: {loss}% cropped{hint}", s(&pg, "agentId"), s(&fr, "agentId")));
            }
            let faces = arr(&photo["smartDetections"], "faces");
            let classes = arr(&photo["smartDetections"], "classes");
            for (i, face) in faces.iter().enumerate() {
                if face.get("conf").and_then(|v| v.as_f64()).unwrap_or(1.0) < 0.5 { continue; }
                if classes.get(i).and_then(|v| v.as_str()) == Some("Background") { continue; }
                let bb = &face["bbox"];
                if bb.is_null() { continue; }
                let edges = [("left", (f(bb, "x") - wx) / ww),
                    ("right", (wx + ww - (f(bb, "x") + f(bb, "w"))) / ww),
                    ("top", (f(bb, "y") - wy) / wh),
                    ("bottom", (wy + wh - (f(bb, "y") + f(bb, "h"))) / wh)];
                for (edge, margin) in edges {
                    if margin < 0.0 {
                        warnings.push(format!("{}/{}: face clipped at {edge} edge", s(&pg, "agentId"), s(&fr, "agentId")));
                        break;
                    } else if margin < 0.03 {
                        warnings.push(format!("{}/{}: face near {edge} edge", s(&pg, "agentId"), s(&fr, "agentId")));
                        break;
                    }
                }
            }
        }
    }
    let mut dup: Vec<_> = usage.iter().filter(|(_, v)| v.len() > 1).collect();
    dup.sort_by(|a, b| a.0.cmp(b.0));
    for (pid, pgs) in dup {
        let mut uniq: Vec<String> = Vec::new();
        for p in pgs { if !uniq.contains(p) { uniq.push(p.clone()); } }
        warnings.push(format!("{pid} used {}x on {}", pgs.len(), uniq.join(", ")));
    }
    warnings
}
pub fn state_of(j: &Value, selection: Value, dpi_threshold: f64) -> Value {
    state_of_range(j, selection, dpi_threshold, 0, MAX_STATE_PAGES)
}
/// Bounded state: at most MAX_STATE_PAGES pages / MAX_WARNINGS
/// warnings per response, with totals so callers can paginate
/// (folio_state page_offset/page_limit).
fn state_of_range(j: &Value, selection: Value, dpi_threshold: f64,
                  page_offset: usize, page_limit: usize) -> Value {
    let all_warnings = qa_warnings(j, dpi_threshold);
    let warnings_total = all_warnings.len();
    let warnings: Vec<String> = all_warnings.into_iter().take(MAX_WARNINGS).collect();
    let pages_total = pages(j).len();
    let mut out = json!({
        "title": j.get("title").cloned().unwrap_or(json!("Untitled")),
        "selection": selection,
        "revision": revision_of(j),
        "pages": pages(j).iter().skip(page_offset).take(page_limit).map(|pg| {
            let canvas = &pg["document"]["canvas"];
            let mut page = json!({
                "id": s(pg, "agentId"), "name": s(pg, "name"),
                "canvas": format!("{}x{}mm", f(canvas, "widthMm"), f(canvas, "heightMm")),
                "frames": arr(&pg["document"], "frames").iter().map(|fr| {
                    let photo = if fr["image"].is_null() { None }
                        else { photo_by_internal(j, &s(&fr["image"], "photoId")) };
                    // Consistent shape: locked/pan/zoom/slack/why always
                    // present (false/null when unset or frame empty).
                    let mut base = json!({
                        "id": s(fr, "agentId"),
                        "at": [r3(f(fr, "x")), r3(f(fr, "y")), r3(f(fr, "w")), r3(f(fr, "h"))],
                        "photo": photo.map(|p| s(p, "agentId")),
                        "locked": b(fr, "locked"),
                        "pan": Value::Null, "zoom": Value::Null,
                        "slack": Value::Null, "why": Value::Null,
                    });
                    if let Some(photo) = photo {
                        let (px, py, zoom, sx, sy, _) = agent_crop(fr, canvas, photo);
                        base["pan"] = json!([px, py]);
                        base["zoom"] = json!(zoom);
                        base["slack"] = json!([sx, sy]);
                        if let Some(why) = fr["image"].get("smartReason") { base["why"] = why.clone(); }
                    }
                    base
                }).collect::<Vec<_>>(),
            });
            page["locked"] = json!(b(pg, "locked"));
            page["pageSetupOverride"] = pg.get("pageSetupOverride").cloned().unwrap_or(Value::Null);
            page
        }).collect::<Vec<_>>(),
        "pageSetup": j.get("pageSetup").cloned().unwrap_or(Value::Null),
        "photos": arr(j, "photoRefs").len(),
    });
    out["warnings"] = json!(warnings); // always present, possibly []
    out["pages_total"] = json!(pages_total);
    out["page_offset"] = json!(page_offset);
    out["page_limit"] = json!(page_limit);
    out["warnings_total"] = json!(warnings_total);
    out
}

// ---------- project file IO (atomic + snapshots) ----------
/// Stored app-data record wrapper ({id,title,createdAt,modifiedAt,state})
/// when the input file had that shape; writes must preserve it.
type StoredWrapper = Option<Value>;
fn normalize_project(raw: &Value) -> (Value, StoredWrapper) {
    if raw.get("pages").is_none() {
        if let Some(state) = raw.get("state") {
            if state.get("pages").is_some() {
                let mut j = json!({ "version": 1,
                    "title": raw.get("title").cloned().unwrap_or(json!("Untitled")),
                    "pages": state["pages"], "activePageId": state["activePageId"],
                    "pageSetup": state.get("pageSetup").cloned().unwrap_or(Value::Null),
                    "photoRefs": state.get("photos").cloned().unwrap_or(json!([])),
                    "sourceFolders": state.get("sourceFolders").cloned().unwrap_or(json!([])),
                    "agentIds": state.get("agentIds").cloned().unwrap_or(Value::Null) });
                if j["agentIds"].is_null() { j.as_object_mut().map(|o| o.remove("agentIds")); }
                return (j, Some(raw.clone()));
            }
        }
    }
    (raw.clone(), None)
}
fn iso_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Civil-from-days (Howard Hinnant's algorithm).
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe/1460 + doe/36524 - doe/146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365*yoe + yoe/4 - yoe/100);
    let mp = (5*doy + 2) / 153;
    let d = doy - (153*mp + 2)/5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", rem/3600, (rem%3600)/60, rem%60)
}
/// Serialize for write in the input's shape: stored records keep their
/// wrapper/id/createdAt (modifiedAt bumped, state rebuilt); flat
/// .folio.json stays flat with agent IDs stripped to the sidecar.
fn serialize_for_write(j: &Value, wrapper: &StoredWrapper) -> Value {
    match wrapper {
        None => strip_agent_ids(j),
        Some(raw) => {
            let flat = strip_agent_ids(j);
            let mut record = raw.clone();
            record["title"] = flat.get("title").cloned().unwrap_or(json!("Untitled"));
            record["modifiedAt"] = json!(iso_now());
            record["lastWriter"] = json!("agent");
            let mut state = raw.get("state").cloned().unwrap_or(json!({}));
            state["pages"] = flat["pages"].clone();
            state["pageSetup"] = flat.get("pageSetup").cloned().unwrap_or(Value::Null);
            state["activePageId"] = flat["activePageId"].clone();
            state["photos"] = flat.get("photoRefs").cloned().unwrap_or(json!([]));
            state["sourceFolders"] = flat.get("sourceFolders").cloned().unwrap_or(json!([]));
            if !j["agentIds"].is_null() { state["agentIds"] = j["agentIds"].clone(); }
            record["state"] = state;
            record
        }
    }
}
fn load_project(path: &str) -> Result<(Value, bool, StoredWrapper), String> {
    if path.is_empty() {
        return Err("missing project path (folio agent state <project.folio.json>, or run with the Folio app open)".into());
    }
    let text = std::fs::read_to_string(path)
        .map_err(|_| format!("project not found: {path} (check the path, or open it in Folio and retry without a path)"))?;
    let raw: Value = serde_json::from_str(&text)
        .map_err(|e| format!("project is not valid JSON: {path} ({e})"))?;
    let (mut j, wrapper) = normalize_project(&raw);
    if j.get("pages").is_none() && j.get("document").is_none() {
        return Err(format!("not a Folio project (no pages/document): {path}"));
    }
    load_sidecar(path, &mut j);
    let changed = ensure_ids(&mut j);
    Ok((j, changed, wrapper))
}
fn atomic_write_shape(path: &str, j: &Value, wrapper: &StoredWrapper) -> Result<(), String> {
    let dest = Path::new(path);
    let dir = dest.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let tmp = dir.join(format!(".{}.tmp-{}", dest.file_name().unwrap_or_default().to_string_lossy(), std::process::id()));
    {
        let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        file.write_all(serde_json::to_string_pretty(&serialize_for_write(j, wrapper)).unwrap().as_bytes()).map_err(|e| e.to_string())?;
        file.write_all(b"\n").map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
    if let Ok(d) = std::fs::File::open(&dir) { let _ = d.sync_all(); }
    Ok(())
}
fn snapshot_prefix(path: &str) -> String {
    let base = Path::new(path).file_name().unwrap_or_default().to_string_lossy().to_string();
    format!("{}.", base.trim_end_matches(".folio.json").trim_end_matches(".json"))
}
fn snapshot_dir(path: &str) -> PathBuf {
    Path::new(path).parent().map(|p| p.join(".folio-snapshots"))
        .unwrap_or_else(|| PathBuf::from(".folio-snapshots"))
}
fn write_snapshot(path: &str) -> Result<String, String> {
    let dir = snapshot_dir(path);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis()).unwrap_or(0);
    let dest = dir.join(format!("{}{stamp}-{}.json", snapshot_prefix(path), std::process::id()));
    std::fs::copy(path, &dest).map_err(|e| e.to_string())?;
    // Rolling: keep newest 20 for this project.
    let mut mine: Vec<PathBuf> = std::fs::read_dir(&dir).map(|rd| rd.flatten()
        .map(|e| e.path())
        .filter(|p| {
            let n = p.file_name().unwrap_or_default().to_string_lossy().to_string();
            n.starts_with(&snapshot_prefix(path)) && n.ends_with(".json") && !n.contains(".undone.")
        }).collect()).unwrap_or_default();
    mine.sort();
    for old in mine.iter().take(mine.len().saturating_sub(20)) { let _ = std::fs::remove_file(old); }
    Ok(dest.to_string_lossy().to_string())
}
fn sync_mirror(j: &mut Value) {
    let idx = resolve_page_idx(j, None).unwrap_or(0);
    if let Some(pg) = pages(j).get(idx) {
        j["activePageId"] = pg["id"].clone();
        j["document"] = pg["document"].clone();
    }
}

// ---------- photos / contact filters ----------
// No SQLite index exists in Folio: candidates come from project
// photoRefs or a native folder scan (EXIF date, XMP rating, dimensions).
fn orientation_of(w: f64, h: f64) -> &'static str {
    let ar = w / h.max(1.0);
    if ar > 1.08 { "landscape" } else if ar < 1.0 / 1.08 { "portrait" } else { "square" }
}
fn candidate_photos(dir: Option<&str>, project: Option<&Value>, recursive: bool) -> Result<(Vec<Value>, &'static str), String> {
    if dir.is_none() {
        let j = project.ok_or("missing folder or --project (folio agent photos <dir> [--project <file>] | folio agent photos --project <file>)")?;
        let list = arr(j, "photoRefs").iter().map(|p| json!({
            "id": s(p, "agentId"), "internalId": s(p, "id"), "file": s(p, "filename"),
            "path": s(p, "absolutePath"), "w": f(p, "width"), "h": f(p, "height"),
            "ar": r2(f(p, "width") / f(p, "height").max(1.0)),
            "date": s(p, "captureDate").chars().take(10).collect::<String>(),
            "captureDate": s(p, "captureDate"), "rating": f(p, "rating"),
            "orientation": orientation_of(f(p, "width"), f(p, "height")),
        })).collect();
        return Ok((list, "project"));
    }
    let dir = dir.unwrap();
    let scan = scan_folder_impl(dir, recursive, &fallback_cache_dir())
        .map_err(|e| format!("cannot scan {dir}: {e} (check the folder path)"))?;
    let by_path: HashMap<String, (String, String)> = project
        .map(|j| {
            arr(j, "photoRefs")
                .iter()
                .map(|p| (s(p, "absolutePath"), (s(p, "agentId"), s(p, "id"))))
                .collect()
        })
        .unwrap_or_default();
    let mut next = project.map(|j| j["agentIds"]["nextPhoto"].as_u64().unwrap_or(1)).unwrap_or(1);
    let mut list = Vec::new();
    for p in &scan.photos {
        let (id, internal) = match by_path.get(&p.absolute_path) {
            Some((aid, iid)) => (aid.clone(), iid.clone()),
            None => { let id = format!("p{next}"); next += 1; (id, String::new()) }
        };
        list.push(json!({
            "id": id, "internalId": internal, "file": p.filename, "path": p.absolute_path,
            "w": p.width, "h": p.height, "ar": r2(p.width as f64 / (p.height as f64).max(1.0)),
            "date": p.capture_date.chars().take(10).collect::<String>(),
            "captureDate": p.capture_date, "rating": p.rating,
            "orientation": orientation_of(p.width as f64, p.height as f64),
        }));
    }
    Ok((list, if project.is_some() { "project+session" } else { "session" }))
}
fn filter_photos(list: Vec<Value>, args: &Value, project: Option<&Value>, default_limit: usize)
    -> Result<(Vec<Value>, usize, usize, usize), String> {
    let mut used: Vec<String> = Vec::new();
    if let Some(j) = project {
        for pg in pages(j) {
            for fr in arr(&pg["document"], "frames") {
                if !fr["image"].is_null() { used.push(s(&fr["image"], "photoId")); }
            }
        }
    }
    let mut r: Vec<Value> = list.into_iter().map(|mut p| {
        let internal = s(&p, "internalId");
        p["used"] = json!(!internal.is_empty() && used.contains(&internal));
        p
    }).collect();
    let date_of = |p: &Value| s(p, "captureDate").chars().take(10).collect::<String>();
    if let Some(v) = args.get("date_from").and_then(|x| x.as_str()) {
        r.retain(|p| date_of(p).as_str() >= v);
    }
    if let Some(v) = args.get("date_to").and_then(|x| x.as_str()) {
        r.retain(|p| date_of(p).as_str() <= v);
    }
    if let Some(m) = args.get("month").and_then(|x| x.as_str()) {
        if m.len() == 7 { r.retain(|p| date_of(p).starts_with(m)); }
        else {
            let mm = format!("{:0>2}", m);
            r.retain(|p| date_of(p).get(5..7) == Some(mm.as_str()));
        }
    }
    if let Some(v) = args.get("min_rating").and_then(|x| x.as_f64()) {
        r.retain(|p| f(p, "rating") >= v);
    }
    if let Some(o) = args.get("orientation").and_then(|x| x.as_str()) {
        if !["landscape", "portrait", "square"].contains(&o) {
            return Err(format!("bad orientation {o} (landscape|portrait|square)"));
        }
        r.retain(|p| s(p, "orientation") == o);
    }
    if args.get("unused_only").and_then(|x| x.as_bool()).unwrap_or(false) {
        if project.is_none() {
            return Err("unused_only needs a project (pass --project <file> so usage is known)".into());
        }
        r.retain(|p| !b(p, "used"));
    }
    let total = r.len();
    let offset = args.get("offset").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
    let max_limit = if default_limit == 24 { MAX_CONTACT_LIMIT } else { MAX_PHOTOS_LIMIT };
    let limit = args.get("limit").and_then(|x| x.as_u64())
        .map(|v| (v as usize).clamp(1, max_limit)).unwrap_or(default_limit);
    let page: Vec<Value> = r.into_iter().skip(offset).take(limit).collect();
    let shown = page.len();
    Ok((page, total, offset, shown))
}
fn public_photo(p: &Value) -> Value {
    json!({ "id": s(p, "id"), "file": s(p, "file"), "w": f(p, "w"), "h": f(p, "h"),
        "ar": f(p, "ar"), "date": s(p, "date"), "rating": f(p, "rating"),
        "orientation": s(p, "orientation"), "used": b(p, "used") })
}

// ---------- rendering: native decode + GUI render plan ----------
// Headless/live look+export build the same RenderPlan the GUI export
// uses (geometry here, pixels in export::render_plan_buffer, decode via
// media::decode_to_srgb incl. HEIC + ICC), so parity with GUI export is
// exact for page renders. Labels use a tiny bitmap font (look/contact
// only; export has no text). The Node prototype renders via sharp and
// can differ in ICC/HEIC handling — prefer this binary for parity.
fn hex_rgba(hex: &str) -> [u8; 4] {
    let clean = hex.trim_start_matches('#');
    let parse = |a: usize, b: usize| u8::from_str_radix(clean.get(a..b).unwrap_or("ff"), 16).unwrap_or(255);
    if clean.len() == 3 {
        let d = |i: usize| { let c = clean.chars().nth(i).unwrap_or('f'); u8::from_str_radix(&format!("{c}{c}"), 16).unwrap_or(255) };
        [d(0), d(1), d(2), 255]
    } else { [parse(0, 2), parse(2, 4), parse(4, 6), 255] }
}
fn page_plan(j: &Value, pg: &Value, width_px: u32) -> RenderPlan {
    let canvas = &pg["document"]["canvas"];
    let height_px = ((width_px as f64) * f(canvas, "heightMm") / f(canvas, "widthMm").max(0.001)).round() as u32;
    let mut frames = arr(&pg["document"], "frames");
    frames.sort_by_key(|fr| f(fr, "zIndex") as i64);
    let mut plan_frames = Vec::new();
    for fr in &frames {
        if fr["image"].is_null() { continue; }
        let Some(photo) = photo_by_internal(j, &s(&fr["image"], "photoId")) else { continue };
        let path = s(photo, "absolutePath");
        if path.is_empty() || !Path::new(&path).exists() { continue; }
        let g = geometry(fr, canvas, photo, None);
        plan_frames.push(PlanFrame {
            source_path: path,
            left: (f(fr, "x") * width_px as f64).round() as i32,
            top: (f(fr, "y") * height_px as f64).round() as i32,
            width: ((f(fr, "w") * width_px as f64).round() as u32).max(1),
            height: ((f(fr, "h") * height_px as f64).round() as u32).max(1),
            scaled_width: ((g.display_w_mm / f(canvas, "widthMm") * width_px as f64).round() as u32).max(1),
            scaled_height: ((g.display_h_mm / f(canvas, "heightMm") * height_px as f64).round() as u32).max(1),
            angle_deg: f(&fr["image"], "rotation90") + f(&fr["image"], "fineRotationDeg"),
            pan_x: g.pan_x, pan_y: g.pan_y,
            corner_radius_px: f(fr, "cornerRadiusMm") / f(canvas, "widthMm") * width_px as f64,
            mirror: b(&fr["image"], "mirror"),
        });
    }
    RenderPlan { width_px, height_px,
        background: hex_rgba(&s(canvas, "backgroundColor")), frames: plan_frames }
}
// 5x7 bitmap font for labels (uppercase/digits/punct used in overlays).
fn glyph(c: char) -> [u8; 7] {
    match c {
        'A' => [0x0E,0x11,0x11,0x1F,0x11,0x11,0x11], 'B' => [0x1E,0x11,0x11,0x1E,0x11,0x11,0x1E],
        'C' => [0x0E,0x11,0x10,0x10,0x10,0x11,0x0E], 'D' => [0x1C,0x12,0x11,0x11,0x11,0x12,0x1C],
        'E' => [0x1F,0x10,0x10,0x1E,0x10,0x10,0x1F], 'F' => [0x1F,0x10,0x10,0x1E,0x10,0x10,0x10],
        'G' => [0x0E,0x11,0x10,0x17,0x11,0x11,0x0F], 'H' => [0x11,0x11,0x11,0x1F,0x11,0x11,0x11],
        'I' => [0x0E,0x04,0x04,0x04,0x04,0x04,0x0E], 'J' => [0x07,0x02,0x02,0x02,0x02,0x12,0x0C],
        'K' => [0x11,0x12,0x14,0x18,0x14,0x12,0x11], 'L' => [0x10,0x10,0x10,0x10,0x10,0x10,0x1F],
        'M' => [0x11,0x1B,0x15,0x15,0x11,0x11,0x11], 'N' => [0x11,0x19,0x15,0x13,0x11,0x11,0x11],
        'O' => [0x0E,0x11,0x11,0x11,0x11,0x11,0x0E], 'P' => [0x1E,0x11,0x11,0x1E,0x10,0x10,0x10],
        'Q' => [0x0E,0x11,0x11,0x11,0x15,0x12,0x0D], 'R' => [0x1E,0x11,0x11,0x1E,0x14,0x12,0x11],
        'S' => [0x0F,0x10,0x10,0x0E,0x01,0x01,0x1E], 'T' => [0x1F,0x04,0x04,0x04,0x04,0x04,0x04],
        'U' => [0x11,0x11,0x11,0x11,0x11,0x11,0x0E], 'V' => [0x11,0x11,0x11,0x11,0x11,0x0A,0x04],
        'W' => [0x11,0x11,0x11,0x15,0x15,0x1B,0x11], 'X' => [0x11,0x0A,0x04,0x04,0x04,0x0A,0x11],
        'Y' => [0x11,0x0A,0x04,0x04,0x04,0x04,0x04], 'Z' => [0x1F,0x01,0x02,0x04,0x08,0x10,0x1F],
        '0' => [0x0E,0x11,0x13,0x15,0x19,0x11,0x0E], '1' => [0x04,0x0C,0x04,0x04,0x04,0x04,0x0E],
        '2' => [0x0E,0x11,0x01,0x06,0x08,0x10,0x1F], '3' => [0x0E,0x11,0x01,0x06,0x01,0x11,0x0E],
        '4' => [0x02,0x06,0x0A,0x12,0x1F,0x02,0x02], '5' => [0x1F,0x10,0x1E,0x01,0x01,0x11,0x0E],
        '6' => [0x06,0x08,0x10,0x1E,0x11,0x11,0x0E], '7' => [0x1F,0x01,0x02,0x04,0x08,0x08,0x08],
        '8' => [0x0E,0x11,0x11,0x0E,0x11,0x11,0x0E], '9' => [0x0E,0x11,0x11,0x0F,0x01,0x02,0x0C],
        '-' => [0,0,0,0x1F,0,0,0], '.' => [0,0,0,0,0,0x0C,0x0C],
        '[' => [0x0E,0x08,0x08,0x08,0x08,0x08,0x0E], ']' => [0x0E,0x02,0x02,0x02,0x02,0x02,0x0E],
        ',' => [0,0,0,0,0x0C,0x04,0x08], '/' => [0x01,0x01,0x02,0x04,0x08,0x10,0x10],
        '+' => [0,0x04,0x04,0x1F,0x04,0x04,0], '*' => [0,0x15,0x0E,0x1F,0x0E,0x15,0],
        ':' => [0,0x0C,0x0C,0,0x0C,0x0C,0], '_' => [0,0,0,0,0,0,0x1F],
        _ => [0; 7],
    }
}
fn draw_label(img: &mut RgbaImage, x: i32, y: i32, text: &str, fg: [u8; 4]) {
    let scale = 2i32;
    let w = (text.chars().count() as i32) * 6 * scale + 8;
    let h = 7 * scale + 8;
    for yy in y..y + h {
        for xx in x..x + w {
            if xx >= 0 && yy >= 0 && (xx as u32) < img.width() && (yy as u32) < img.height() {
                let p = img.get_pixel_mut(xx as u32, yy as u32);
                for c in 0..3 { p.0[c] = (p.0[c] as u32 / 4) as u8; }
                p.0[3] = 255;
            }
        }
    }
    for (i, ch) in text.to_uppercase().chars().enumerate() {
        let g = glyph(ch);
        for (row, bits) in g.iter().enumerate() {
            for col in 0..5 {
                if bits & (0x10 >> col) != 0 {
                    for dy in 0..scale { for dx in 0..scale {
                        let xx = x + 4 + (i as i32) * 6 * scale + col * scale + dx;
                        let yy = y + 4 + (row as i32) * scale + dy;
                        if xx >= 0 && yy >= 0 && (xx as u32) < img.width() && (yy as u32) < img.height() {
                            img.put_pixel(xx as u32, yy as u32, Rgba(fg));
                        }
                    } }
                }
            }
        }
    }
}
fn draw_border(img: &mut RgbaImage, x: i32, y: i32, w: i32, h: i32, fg: [u8; 4]) {
    for t in 0..3 {
        for xx in x..x + w {
            for yy in [y + t, y + h - 1 - t] {
                if xx >= 0 && yy >= 0 && (xx as u32) < img.width() && (yy as u32) < img.height() {
                    img.put_pixel(xx as u32, yy as u32, Rgba(fg));
                }
            }
        }
        for yy in y..y + h {
            for xx in [x + t, x + w - 1 - t] {
                if xx >= 0 && yy >= 0 && (xx as u32) < img.width() && (yy as u32) < img.height() {
                    img.put_pixel(xx as u32, yy as u32, Rgba(fg));
                }
            }
        }
    }
}
fn save_jpeg(img: &RgbaImage, out: &str) -> Result<(), String> {
    if let Some(parent) = Path::new(out).parent() {
        if !parent.as_os_str().is_empty() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    }
    let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
    rgb.save(out).map_err(|e| e.to_string())
}
fn render_page(j: &Value, pg: &Value, out: &str, labels: bool, width: u32) -> Result<Value, String> {
    let width = checked_render_width(width, &pg["document"]["canvas"])?;
    let plan = page_plan(j, pg, width);
    let (w, h) = (plan.width_px, plan.height_px);
    let mut img = render_plan_buffer(&plan)?;
    if labels {
        for fr in arr(&pg["document"], "frames") {
            let fx = (f(&fr, "x") * w as f64).round() as i32;
            let fy = (f(&fr, "y") * h as f64).round() as i32;
            let fw = ((f(&fr, "w") * w as f64).round() as i32).max(1);
            let fh = ((f(&fr, "h") * h as f64).round() as i32).max(1);
            draw_border(&mut img, fx, fy, fw, fh, [255, 255, 0, 255]);
            let photo = if fr["image"].is_null() { None }
                else { photo_by_internal(j, &s(&fr["image"], "photoId")) };
            let text = format!("{} {}{}", s(&fr, "agentId"),
                photo.map(|p| s(p, "agentId")).unwrap_or_else(|| "empty".into()),
                if b(&fr, "locked") { " LOCK" } else { "" });
            draw_label(&mut img, fx, fy, &text, [255, 255, 0, 255]);
        }
    }
    save_jpeg(&img, out)?;
    Ok(json!({ "out": out, "w": w, "h": h, "page": s(pg, "agentId"),
        "est_image_tokens": (w as u64 * h as u64) / 750 }))
}
fn render_frame_context(j: &Value, pg: &Value, frame: &Value, out: &str) -> Result<Value, String> {
    if frame["image"].is_null() {
        return Err(format!("{}/{} is empty — place a photo first, then look --frame",
            s(pg, "agentId"), s(frame, "agentId")));
    }
    let photo = photo_by_internal(j, &s(&frame["image"], "photoId"))
        .ok_or_else(|| format!("{}/{}: photo not in project library", s(pg, "agentId"), s(frame, "agentId")))?;
    let path = s(photo, "absolutePath");
    if !Path::new(&path).exists() {
        return Err(format!("{}/{}: photo file missing ({})", s(pg, "agentId"), s(frame, "agentId"), s(photo, "filename")));
    }
    let canvas = &pg["document"]["canvas"];
    let g = geometry(frame, canvas, photo, None);
    let frame_aspect = g.fw_mm / g.fh_mm;
    let (mut fw, mut fh) = if frame_aspect >= 1.0 { (384.0, 384.0 / frame_aspect) }
        else { (384.0 * frame_aspect, 384.0) };
    let (dw, dh) = (fw * g.display_w_mm / g.fw_mm, fh * g.display_h_mm / g.fh_mm);
    let img_left = fw / 2.0 + g.pan_x * fw - dw / 2.0;
    let img_top = fh / 2.0 + g.pan_y * fh - dh / 2.0;
    let (min_x, min_y) = (img_left.min(0.0), img_top.min(0.0));
    let total_w = (img_left + dw).max(fw) - min_x;
    let total_h = (img_top + dh).max(fh) - min_y;
    let scale = (640.0 / total_w.max(total_h)).min(1.0);
    fw *= scale; fh *= scale;
    let (w, h) = (((total_w * scale).round() as u32).max(1), ((total_h * scale).round() as u32).max(1));
    let mut src = decode_to_srgb(Path::new(&path))?;
    if b(&frame["image"], "mirror") { src = image::imageops::flip_horizontal(&src); }
    // rotation90 honoured; fine rotation is approximated away in this
    // context view (page look/export render it exactly via RenderPlan).
    match f(&frame["image"], "rotation90") as i64 {
        90 => src = image::imageops::rotate90(&src),
        180 => src = image::imageops::rotate180(&src),
        270 => src = image::imageops::rotate270(&src),
        _ => {}
    }
    let scaled = image::imageops::resize(&src,
        ((dw * scale).round() as u32).max(1), ((dh * scale).round() as u32).max(1),
        image::imageops::FilterType::Lanczos3);
    let mut canvas_img = RgbaImage::from_pixel(w, h, Rgba([17, 17, 17, 255]));
    // Dimmed overflow at ~30% brightness, then bright frame region.
    let (ox, oy) = (((img_left - min_x) * scale).round() as i32, ((img_top - min_y) * scale).round() as i32);
    for yy in 0..scaled.height() as i32 {
        for xx in 0..scaled.width() as i32 {
            let (cx, cy) = (ox + xx, oy + yy);
            if cx >= 0 && cy >= 0 && (cx as u32) < w && (cy as u32) < h {
                let p = scaled.get_pixel(xx as u32, yy as u32).0;
                canvas_img.put_pixel(cx as u32, cy as u32,
                    Rgba([(p[0] as f32 * 0.3) as u8, (p[1] as f32 * 0.3) as u8, (p[2] as f32 * 0.3) as u8, 255]));
            }
        }
    }
    let (fx, fy) = (((-min_x) * scale).round() as i32, ((-min_y) * scale).round() as i32);
    for yy in 0..fh.round() as i32 {
        for xx in 0..fw.round() as i32 {
            let (sx, sy) = (fx + xx - ox, fy + yy - oy);
            if sx >= 0 && sy >= 0 && (sx as u32) < scaled.width() && (sy as u32) < scaled.height()
                && fx + xx >= 0 && fy + yy >= 0 && ((fx + xx) as u32) < w && ((fy + yy) as u32) < h {
                canvas_img.put_pixel((fx + xx) as u32, (fy + yy) as u32,
                    *scaled.get_pixel(sx as u32, sy as u32));
            }
        }
    }
    draw_border(&mut canvas_img, fx, fy, fw.round() as i32, fh.round() as i32, [255, 255, 0, 255]);
    let (px, py, zoom, sx, sy, _) = agent_crop(frame, canvas, photo);
    draw_label(&mut canvas_img, 0, 0,
        &format!("{} {} pan [{px},{py}] zoom {zoom}{}", s(frame, "agentId"), s(photo, "agentId"),
            if b(frame, "locked") { " LOCK" } else { "" }), [255, 255, 0, 255]);
    save_jpeg(&canvas_img, out)?;
    Ok(json!({ "out": out, "w": w, "h": h, "page": s(pg, "agentId"), "frame": s(frame, "agentId"),
        "pan": [px, py], "zoom": zoom, "slack": [sx, sy],
        "est_image_tokens": (w as u64 * h as u64) / 750 }))
}
fn contact_sheet(photos: &[Value], out: &str) -> Result<Value, String> {
    if photos.len() > MAX_CONTACT_LIMIT {
        return Err(invalid(format!(
            "contact sheet limited to {MAX_CONTACT_LIMIT} photos (got {}); paginate with offset", photos.len())));
    }
    if photos.is_empty() {
        return Err("no photos match the filters (widen date/rating/orientation or check unused_only)".into());
    }
    let cols = photos.len().min(4) as u32;
    let cell = 1024 / cols;
    let label_h = 28u32;
    let rows = (photos.len() as u32).div_ceil(cols);
    let (w, h) = (cols * cell, rows * (cell + label_h));
    let mut img = RgbaImage::from_pixel(w, h, Rgba([34, 34, 34, 255]));
    for (i, p) in photos.iter().enumerate() {
        let x = (i as u32 % cols) * cell;
        let y = (i as u32 / cols) * (cell + label_h);
        match decode_to_srgb(Path::new(&s(p, "path"))) {
            Ok(src) => {
                let (sw, sh) = src.dimensions();
                let side = sw.min(sh);
                let cropped = image::imageops::crop_imm(&src, (sw - side) / 2, (sh - side) / 2, side, side).to_image();
                let thumb = image::imageops::resize(&cropped, cell, cell, image::imageops::FilterType::Lanczos3);
                image::imageops::overlay(&mut img, &thumb, x as i64, y as i64);
            }
            Err(_) => {
                draw_label(&mut img, x as i32, (y + cell / 2) as i32, "no preview", [200, 200, 200, 255]);
            }
        }
        let stars = "*".repeat(f(p, "rating") as usize);
        draw_label(&mut img, x as i32, (y + cell) as i32,
            &format!("{} {} {} {}", s(p, "id"), stars, s(p, "date"),
                s(p, "file").chars().take(16).collect::<String>()), [255, 255, 255, 255]);
    }
    save_jpeg(&img, out)?;
    Ok(json!({ "out": out, "w": w, "h": h, "photos": photos.len(),
        "ids": photos.iter().map(|p| s(p, "id")).collect::<Vec<_>>(),
        "est_image_tokens": (w as u64 * h as u64) / 750 }))
}

// ---------- edit ops (all-or-nothing: validate/apply on a clone) ----------
fn smart_place(pg: &Value, frame: &Value, photo: &mut Value) -> (f64, f64, f64, String, Option<String>) {
    // Synchronous native pipeline: cached detections or index worker,
    // then the exact solver — all inside the edit transaction, so undo
    // never races async indexing.
    let result = (|| -> Result<(f64, f64, f64, String), String> {
        let det = if !photo["smartDetections"].is_null() {
            photo["smartDetections"].clone()
        } else {
            let refs = vec![crate::smart::PhotoRef {
                id: s(photo, "id"), path: s(photo, "absolutePath"),
                hash: { let h = s(photo, "hash"); if h.is_empty() { s(photo, "id") } else { h } },
            }];
            let resp = crate::smart::index_photos(refs, &fallback_cache_dir().to_string_lossy());
            let entry = resp.results.get(&s(photo, "id"))
                .ok_or("smart index unavailable")?.clone();
            let value = serde_json::to_value(&entry).map_err(|e| e.to_string())?;
            photo["smartDetections"] = value.clone();
            value
        };
        let faces: Vec<crate::smart::FaceDto> = serde_json::from_value(det["faces"].clone()).unwrap_or_default();
        let objects: Vec<crate::smart::ObjectDto> = serde_json::from_value(det["objects"].clone()).unwrap_or_default();
        let canvas = &pg["document"]["canvas"];
        let frame_aspect = (f(frame, "w") * f(canvas, "widthMm"))
            / (f(frame, "h") * f(canvas, "heightMm")).max(0.001);
        let photo_aspect = f(photo, "width") / f(photo, "height").max(1.0);
        let solved = crate::smart::smart_solve(faces, objects, (frame_aspect / photo_aspect) as f32, None);
        let win = solved.window;
        let cover_w = if photo_aspect > frame_aspect { frame_aspect / photo_aspect } else { 1.0 };
        Ok((r3((0.5 - (win.x + win.w / 2.0) as f64) / win.w as f64),
            r3((0.5 - (win.y + win.h / 2.0) as f64) / win.h as f64),
            r3(clamp((cover_w / win.w as f64).max(1.0), 1.0, 8.0)), solved.reason))
    })();
    match result {
        Ok((x, y, z, why)) => (x, y, z, why, None),
        Err(e) => (0.0, 0.0, 1.0, "FallbackCentre".into(), Some(e.chars().take(120).collect())),
    }
}
const GRID_TEMPLATES: &[(&str, usize, usize)] = &[
    ("single-full", 1, 1), ("duo-horizontal", 2, 1), ("duo-vertical", 1, 2),
    ("triptych", 3, 1), ("grid-2x2", 2, 2), ("grid-3x2", 3, 2),
    ("grid-3x3", 3, 3), ("land-grid-8", 4, 2), ("grid-4x4", 4, 4), ("grid-5x4", 5, 4),
];
const ALL_TEMPLATES: &[(&str, usize)] = &[
    ("single-full",1),("duo-horizontal",2),("duo-vertical",2),("hero-side-duo",3),
    ("hero-top-duo",3),("triptych",3),("grid-2x2",4),("feature-strip-3",4),
    ("feature-side-3",4),("editorial-5",5),("asymmetric-5",5),("grid-3x2",6),
    ("center-hero-6",6),("overlap-stack",4),("gallery-8",8),("grid-3x3",9),
    ("duo-uneven",2),("triple-stack",3),("film-strip-4",4),("hero-corner-5",5),
    ("center-column-5",5),("wide-narrow-6",6),("offset-columns-6",6),("masonry-7",7),
    ("gallery-frame-7",7),("editorial-7",7),("calendar-month-8",8),("calendar-12",12),
    ("phone-trio-3",3),("phone-hero-4",4),("phone-mix-4",4),("phone-mix-6",6),
    ("trim-mix-6",6),("phone-mix-8",8),("land-trio-3",3),("land-mix-5",5),
    ("land-mix-6",6),("land-hero-6",6),("land-phone-7",7),("land-grid-8",8),
    ("story-twin-peaks-7",7),("story-bookends-7",7),("story-three-chapters-9",9),
    ("story-staircase-9",9),("story-center-stage-8",8),("story-mosaic-month-9",9),
    ("story-film-stills-10",10),("story-quartet-trail-9",9),("story-panorama-rail-7",7),
    ("phone169-heroes-8",8),("phone169-portrait-anchor-6",6),
    ("phone169-sliver-trail-8",8),("phone169-quartet-7",7),
    ("phone169-trail-columns-10",10),("phone169-square-pad-7",7),
    ("phone169-grid-8",8),("phone169-banner-trail-7",7),
    ("packed-chapters-13",13),("packed-right-anchor-14",14),("packed-center-film-15",15),
    ("packed-hero-column-15",15),("packed-mosaic-16",16),("packed-trail-columns-16",16),
    ("grid-4x4",16),("grid-5x4",20),
];
// 16:9 story pack, weights identical to shared/templates.ts makeRows/
// makeColumns specs: each group is [weight, inner weights...]; `true` =
// rows of columns, `false` = columns of rows.
const STORY_TEMPLATES: &[(&str, bool, &[&[f64]])] = &[
    ("story-twin-peaks-7", true, &[&[1.35, 1.25, 1.0], &[0.85, 0.62, 1.0, 0.62, 1.0, 0.62]]),
    ("story-bookends-7", false, &[&[0.95, 1.0], &[1.55, 1.0, 1.0], &[0.8, 1.0, 1.0, 1.0, 1.0]]),
    ("story-three-chapters-9", true, &[&[1.25, 1.2, 0.85, 1.05], &[0.95, 0.6, 1.0, 0.6, 1.0, 0.6, 1.0]]),
    ("story-staircase-9", false, &[&[1.45, 1.5, 0.9], &[1.1, 0.9, 1.5], &[0.8, 1.0, 1.0, 1.0], &[0.62, 1.0, 1.0]]),
    ("story-center-stage-8", true, &[&[1.55, 0.75, 1.9, 0.75], &[0.75, 0.65, 1.0, 0.65, 1.0, 0.65]]),
    ("story-mosaic-month-9", false, &[&[1.4, 1.4, 1.0], &[0.85, 1.0, 1.0, 1.0], &[1.15, 1.0, 1.4], &[0.85, 1.0, 1.0]]),
    ("story-film-stills-10", true, &[&[1.15, 1.4, 1.1, 0.7], &[0.85, 0.65, 1.0, 0.65, 1.0, 0.65, 1.0, 0.65]]),
    ("story-quartet-trail-9", true, &[&[1.3, 1.15, 0.85, 1.15, 0.85], &[0.8, 0.62, 1.0, 0.62, 1.0, 0.62]]),
    ("story-panorama-rail-7", false, &[&[2.0, 1.0, 1.0], &[0.8, 1.0, 1.0, 1.0], &[0.65, 1.0, 1.0]]),
];
// 16:9 phone-ratio pack, weights identical to shared/templates.ts
// (mirrored/flipped variants included): each group is
// [weight, inner weights...]; true = rows of columns, false = columns.
const PHONE169_TEMPLATES: &[(&str, bool, &[&[f64]])] = &[
    ("phone169-heroes-8", true, &[&[1.63, 1.04, 1.0, 1.78], &[1.0, 0.69, 1.0, 1.78, 1.0, 1.78]]),
    ("phone169-portrait-anchor-6", false, &[&[1.0, 1.4, 1.0, 1.0], &[1.85, 1.0, 1.0], &[2.08, 1.0]]),
    ("phone169-sliver-trail-8", true, &[&[1.0, 2.5, 1.41, 2.5, 1.0], &[1.22, 1.88, 3.34, 1.88, 1.0]]),
    ("phone169-quartet-7", true, &[&[1.0, 1.17, 1.0, 1.78, 1.0], &[1.08, 1.78, 1.0, 1.78]]),
    ("phone169-trail-columns-10", false, &[&[1.85, 1.0, 1.0], &[0.93, 1.0, 1.0, 1.0, 1.0], &[1.04, 1.0, 1.0], &[1.12, 1.0, 1.0]]),
    ("phone169-square-pad-7", true, &[&[1.0, 1.0, 1.78, 1.0, 1.78], &[1.38, 1.33, 1.78, 1.0]]),
    ("phone169-grid-8", false, &[&[1.04, 1.0, 1.0], &[1.85, 1.0, 1.0], &[1.04, 1.0, 1.0], &[1.0, 1.0, 1.0]]),
    ("phone169-banner-trail-7", true, &[&[1.63, 1.78, 1.0, 1.04], &[1.0, 2.38, 1.78, 1.0, 1.09]]),
];
// Packed 13-16 pack, weights identical to shared/templates.ts makeRows/
// makeColumns specs: each group is [weight, inner weights...]; `true` =
// rows of columns, `false` = columns of rows.
const PACKED_TEMPLATES: &[(&str, bool, &[&[f64]])] = &[
    ("packed-chapters-13", true, &[&[1.4, 0.7, 1.0, 2.1, 0.7], &[1.0, 1.0, 1.0, 1.0, 1.0, 1.0], &[0.95, 0.7, 1.7, 1.0, 0.7]]),
    ("packed-right-anchor-14", false, &[&[0.6, 1.0, 1.0], &[1.0, 1.0, 1.0, 1.0, 1.0], &[0.6, 1.0, 1.0], &[1.7, 1.7, 1.0, 1.0], &[0.85, 1.0, 1.0, 1.0]]),
    ("packed-center-film-15", true, &[&[0.9, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0], &[1.35, 0.65, 1.0, 2.2, 0.65], &[0.9, 1.0, 1.0, 1.0, 1.0, 1.0]]),
    ("packed-hero-column-15", false, &[&[0.55, 1.0, 1.0], &[0.9, 1.0, 1.0, 1.0, 1.0, 1.0], &[1.55, 1.35, 1.0], &[0.55, 1.0, 1.0], &[0.9, 1.0, 1.0, 1.0, 1.0]]),
    ("packed-mosaic-16", true, &[&[1.25, 0.65, 2.1, 1.0, 0.65], &[0.9, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0], &[1.0, 1.7, 1.0, 0.65, 1.0, 0.65, 1.0]]),
    ("packed-trail-columns-16", false, &[&[1.0, 1.0, 1.0, 1.0, 1.0], &[0.6, 1.0, 1.0], &[0.75, 1.0, 1.0, 1.0, 1.0, 1.0], &[1.4, 1.5, 1.0, 1.0], &[0.6, 1.0, 1.0]]),
];
fn phone169_slots(template: &str, canvas: &Value) -> Option<Vec<(f64, f64, f64, f64)>> {
    let (_, rows, spec) = PHONE169_TEMPLATES.iter().find(|(id, _, _)| *id == template)?;
    // Tuned for landscape; portrait page transposes like the live GUI.
    let ratio = f(canvas, "widthMm") / f(canvas, "heightMm").max(1.0);
    if ratio < 1.0 / 1.15 {
        let mut swapped = canvas.clone();
        swapped["widthMm"] = canvas["heightMm"].clone();
        swapped["heightMm"] = canvas["widthMm"].clone();
        return Some(weighted_slots(*rows, spec, &swapped).into_iter()
            .map(|(x, y, w, h)| (y, x, h, w)).collect());
    }
    Some(weighted_slots(*rows, spec, canvas))
}
fn weighted_slots(rows: bool, spec: &[&[f64]], canvas: &Value) -> Vec<(f64, f64, f64, f64)> {
    let mx = f(canvas, "outerMarginMm") / f(canvas, "widthMm").max(0.001);
    let my = f(canvas, "outerMarginMm") / f(canvas, "heightMm").max(0.001);
    let gx = f(canvas, "gutterMm") / f(canvas, "widthMm").max(0.001);
    let gy = f(canvas, "gutterMm") / f(canvas, "heightMm").max(0.001);
    let (bw, bh) = ((1.0 - 2.0 * mx).max(0.05), (1.0 - 2.0 * my).max(0.05));
    let sum_outer: f64 = spec.iter().map(|g| g[0]).sum();
    let mut slots = Vec::new();
    if rows {
        let avail_h = (bh - gy * (spec.len() - 1) as f64).max(0.05);
        let mut y = my;
        for group in spec {
            let h = avail_h * group[0] / sum_outer;
            let inner = &group[1..];
            let sum_inner: f64 = inner.iter().sum();
            let avail_w = (bw - gx * (inner.len() - 1) as f64).max(0.05);
            let mut x = mx;
            for cw in inner {
                let w = avail_w * cw / sum_inner;
                slots.push((x, y, w, h));
                x += w + gx;
            }
            y += h + gy;
        }
    } else {
        let avail_w = (bw - gx * (spec.len() - 1) as f64).max(0.05);
        let mut x = mx;
        for group in spec {
            let w = avail_w * group[0] / sum_outer;
            let inner = &group[1..];
            let sum_inner: f64 = inner.iter().sum();
            let avail_h = (bh - gy * (inner.len() - 1) as f64).max(0.05);
            let mut y = my;
            for rw in inner {
                let h = avail_h * rw / sum_inner;
                slots.push((x, y, w, h));
                y += h + gy;
            }
            x += w + gx;
        }
    }
    slots
}
fn story_slots(template: &str, canvas: &Value) -> Option<Vec<(f64, f64, f64, f64)>> {
    let (_, rows, spec) = STORY_TEMPLATES.iter().find(|(id, _, _)| *id == template)?;
    // Story templates are tuned for landscape; on a portrait page the live
    // GUI transposes the arrangement (buildTemplateSlots), so match it.
    let ratio = f(canvas, "widthMm") / f(canvas, "heightMm").max(1.0);
    if ratio < 1.0 / 1.15 {
        let mut swapped = canvas.clone();
        swapped["widthMm"] = canvas["heightMm"].clone();
        swapped["heightMm"] = canvas["widthMm"].clone();
        return Some(weighted_slots(*rows, spec, &swapped).into_iter()
            .map(|(x, y, w, h)| (y, x, h, w)).collect());
    }
    Some(weighted_slots(*rows, spec, canvas))
}
fn packed_slots(template: &str, canvas: &Value) -> Option<Vec<(f64, f64, f64, f64)>> {
    let (_, rows, spec) = PACKED_TEMPLATES.iter().find(|(id, _, _)| *id == template)?;
    // Packed templates are tuned for landscape; on a portrait page the live
    // GUI transposes the arrangement (buildTemplateSlots), so match it.
    let ratio = f(canvas, "widthMm") / f(canvas, "heightMm").max(1.0);
    if ratio < 1.0 / 1.15 {
        let mut swapped = canvas.clone();
        swapped["widthMm"] = canvas["heightMm"].clone();
        swapped["heightMm"] = canvas["widthMm"].clone();
        return Some(weighted_slots(*rows, spec, &swapped).into_iter()
            .map(|(x, y, w, h)| (y, x, h, w)).collect());
    }
    Some(weighted_slots(*rows, spec, canvas))
}
fn grid_slots(cols: usize, rows: usize, canvas: &Value) -> Vec<(f64, f64, f64, f64)> {
    let mx = f(canvas, "outerMarginMm") / f(canvas, "widthMm").max(0.001);
    let my = f(canvas, "outerMarginMm") / f(canvas, "heightMm").max(0.001);
    let gx = f(canvas, "gutterMm") / f(canvas, "widthMm").max(0.001);
    let gy = f(canvas, "gutterMm") / f(canvas, "heightMm").max(0.001);
    let avail_w = (1.0 - 2.0 * mx - gx * (cols - 1) as f64).max(0.05);
    let avail_h = (1.0 - 2.0 * my - gy * (rows - 1) as f64).max(0.05);
    let (w, h) = (avail_w / cols as f64, avail_h / rows as f64);
    let mut slots = Vec::new();
    for r in 0..rows {
        for c in 0..cols {
            slots.push((mx + c as f64 * (w + gx), my + r as f64 * (h + gy), w, h));
        }
    }
    slots
}
fn apply_slots(j: &mut Value, pg_idx: usize, slots: Vec<(f64, f64, f64, f64)>, assign: Option<Vec<String>>) {
    let old_frames = arr(&j["pages"][pg_idx]["document"], "frames");
    let placed: Vec<Value> = old_frames.iter()
        .filter(|fr| !fr["image"].is_null()).map(|fr| fr["image"].clone()).collect();
    let mut frames = Vec::new();
    for (i, (x, y, w, h)) in slots.iter().enumerate() {
        let old = old_frames.get(i);
        let mut frame = json!({
            "id": old.map(|o| s(o, "id")).filter(|id| !id.is_empty())
                .unwrap_or_else(|| format!("frame-agent-{}-{}", std::process::id(), i)),
            "x": r3(*x), "y": r3(*y), "w": r3(*w), "h": r3(*h), "zIndex": i + 1,
            "cornerRadiusMm": old.map(|o| f(o, "cornerRadiusMm")).unwrap_or(0.0),
            "aspectLock": "free", "image": Value::Null,
        });
        if let Some(old) = old {
            if let Some(aid) = old.get("agentId") { frame["agentId"] = aid.clone(); }
        }
        if let Some(image) = placed.get(i) {
            frame["image"] = image.clone();
        } else if let Some(ids) = &assign {
            if let Some(pid) = ids.get(i) {
                if !pid.is_empty() {
                    frame["image"] = json!({ "photoId": pid, "panX": 0, "panY": 0, "zoom": 1,
                        "rotation90": 0, "fineRotationDeg": 0, "coverLock": true });
                }
            }
        }
        frames.push(frame);
    }
    j["pages"][pg_idx]["document"]["frames"] = json!(frames);
}
fn apply_layout(j: &mut Value, pg_idx: usize, op: &Value) -> Result<(), String> {
    let pg = j["pages"][pg_idx].clone();
    guard_unlocked(&pg, None)?;
    let locked: Vec<String> = arr(&pg["document"], "frames").iter()
        .filter(|fr| b(fr, "locked")).map(|fr| s(fr, "agentId")).collect();
    if !locked.is_empty() {
        return Err(format!("cannot re-layout {}: frame(s) {} locked (unlock in Folio or edit unlocked frames individually)",
            s(&pg, "agentId"), locked.join(", ")));
    }
    let canvas = pg["document"]["canvas"].clone();
    if s(op, "op") == "layout" {
        let template = s(op, "template");
        if let Some((_, cols, rows)) = GRID_TEMPLATES.iter().find(|(id, _, _)| *id == template) {
            let (cols, rows) = if template == "grid-5x4" && f(&canvas, "widthMm") < f(&canvas, "heightMm") {
                (*rows, *cols)
            } else { (*cols, *rows) };
            let slots = grid_slots(cols, rows, &canvas);
            apply_slots(j, pg_idx, slots, None);
            j["pages"][pg_idx]["document"]["activeTemplateId"] = json!(template);
            return Ok(());
        }
        if let Some(slots) = story_slots(&template, &canvas).or_else(|| phone169_slots(&template, &canvas)).or_else(|| packed_slots(&template, &canvas)) {
            apply_slots(j, pg_idx, slots, None);
            j["pages"][pg_idx]["document"]["activeTemplateId"] = json!(template);
            return Ok(());
        }
        if ALL_TEMPLATES.iter().any(|(id, _)| *id == template) {
            return Err(format!("template {template} is not in the Rust binary yet (grid templates: {}; \
                run this edit with the Folio app open — live layout uses the exact GUI templates — or via the Node prototype)",
                GRID_TEMPLATES.iter().map(|t| t.0).collect::<Vec<_>>().join(", ")));
        }
        return Err(format!("bad template {template} (folio agent layouts)"));
    }
    let mode = s(op, "mode");
    let count = op.get("count").and_then(|v| v.as_f64())
        .map(|v| v as usize).unwrap_or_else(|| arr(&pg["document"], "frames").len()).clamp(1, 20);
    match mode.as_str() {
        "bsp" | "harmonious" | "smart" | "" => {
            // Aspect-aware grid: exact shared-layout algorithms run in the
            // live frontend / Node prototype; headless Rust uses a
            // margin/gutter-exact grid sized to the canvas + photo mix.
            let canvas_aspect = f(&canvas, "widthMm") / f(&canvas, "heightMm").max(0.001);
            let cols = ((count as f64 * canvas_aspect).sqrt().ceil() as usize).clamp(1, count);
            let rows = count.div_ceil(cols);
            let slots = grid_slots(cols, rows, &canvas);
            let assign = if mode == "smart" || mode.is_empty() {
                let placed: Vec<String> = arr(&pg["document"], "frames").iter()
                    .filter(|fr| !fr["image"].is_null()).map(|fr| s(&fr["image"], "photoId")).collect();
                if placed.is_empty() {
                    Some(arr(j, "photoRefs").iter().take(count).map(|p| s(p, "id")).collect())
                } else { None }
            } else { None };
            apply_slots(j, pg_idx, slots, assign);
            Ok(())
        }
        other => Err(format!("bad auto mode {other} (smart|bsp|harmonious)")),
    }
}
pub fn edit_project(j: &mut Value, ops: &[Value]) -> Result<usize, String> {
    if ops.is_empty() || ops.len() > MAX_OPS {
        return Err(invalid(format!(
            "edit needs 1..={MAX_OPS} ops (got {}); split larger batches", ops.len())));
    }
    ensure_ids(j);
    let mut applied = 0;
    for (op_index, op) in ops.iter().enumerate() {
        let result = (|| -> Result<(), String> {
        let kind = s(op, "op");
        if kind == "page_add" {
            let src_idx = resolve_page_idx(j, op.get("page").and_then(|v| v.as_str()))?;
            let src = j["pages"][src_idx].clone();
            let canvas = j["pageSetup"].clone();
            let frames: Vec<Value> = if let Some(template) = op.get("template").and_then(|v| v.as_str()) {
                let (_, cols, rows) = GRID_TEMPLATES.iter().find(|(id, _, _)| *id == template)
                    .ok_or_else(|| format!("bad template {template} for page_add in Rust binary (grid templates only; live/Node for the rest)"))?;
                grid_slots(*cols, *rows, &canvas).iter().enumerate().map(|(i, (x, y, w, h))| json!({
                    "id": format!("frame-agent-{}-{}-{}", std::process::id(), applied, i),
                    "x": r3(*x), "y": r3(*y), "w": r3(*w), "h": r3(*h), "zIndex": i + 1,
                    "cornerRadiusMm": 0, "aspectLock": "free", "image": Value::Null })).collect()
            } else {
                arr(&src["document"], "frames").iter().enumerate().map(|(i, fr)| {
                    let mut nf = fr.clone();
                    nf["id"] = json!(format!("frame-agent-{}-{}-{}", std::process::id(), applied, i));
                    nf.as_object_mut().map(|o| { o.remove("agentId"); o.remove("locked"); });
                    nf["image"] = Value::Null;
                    nf
                }).collect()
            };
            let name = op.get("name").and_then(|v| v.as_str())
                .map(|n| n.to_string()).unwrap_or_else(|| format!("Page {}", pages(j).len() + 1));
            let new_page = json!({
                "id": format!("page-agent-{}-{}", std::process::id(), applied),
                "name": name,
                "document": { "version": 1, "title": src["document"]["title"], "canvas": canvas,
                    "frames": frames, "layoutSeed": src["document"].get("layoutSeed").cloned().unwrap_or(json!(1)) },
                "pageSetupOverride": Value::Null,
            });
            j["pages"].as_array_mut().unwrap().push(new_page);
            ensure_ids(j);
            return Ok(());
        }
        if kind == "page_setup" {
            let scope = s(op, "scope");
            if scope == "project" || scope == "apply_all" {
                let next_setup = if scope == "project" {
                    apply_setup_patch(&j["pageSetup"].clone(), &validate_setup_patch(op.get("set"))?)
                } else { j["pageSetup"].clone() };
                if let Some(pages) = j["pages"].as_array_mut() {
                    for pg in pages.iter_mut() {
                        if b(pg, "locked") {
                            let ov = diff_setup(&next_setup, &pg["document"]["canvas"].clone());
                            pg["pageSetupOverride"] = ov;
                            continue;
                        }
                        if scope == "apply_all" { pg["pageSetupOverride"] = Value::Null; }
                        let ov = pg["pageSetupOverride"].clone();
                        let canvas = resolve_setup(&next_setup, &ov);
                        let prev_canvas = pg["document"]["canvas"].clone();
                        reflow_spacing(pg, &prev_canvas, &canvas);
                        pg["document"]["canvas"] = canvas;
                    }
                }
                j["pageSetup"] = next_setup;
                return Ok(());
            }
            if scope != "page" && scope != "reset" {
                return Err(invalid("page_setup scope must be project|page|apply_all|reset"));
            }
            let pg_idx = resolve_page_idx(j, op.get("page").and_then(|v| v.as_str()))?;
            let pg = j["pages"][pg_idx].clone();
            guard_unlocked(&pg, None)?;
            if scope == "reset" {
                j["pages"][pg_idx]["pageSetupOverride"] = Value::Null;
                let canvas = j["pageSetup"].clone();
                let prev_canvas = pg["document"]["canvas"].clone();
                reflow_spacing(&mut j["pages"][pg_idx], &prev_canvas, &canvas);
                j["pages"][pg_idx]["document"]["canvas"] = canvas;
            } else {
                let canvas = apply_setup_patch(&pg["document"]["canvas"], &validate_setup_patch(op.get("set"))?);
                let ov = diff_setup(&j["pageSetup"].clone(), &canvas);
                let prev_canvas = pg["document"]["canvas"].clone();
                reflow_spacing(&mut j["pages"][pg_idx], &prev_canvas, &canvas);
                j["pages"][pg_idx]["document"]["canvas"] = canvas;
                j["pages"][pg_idx]["pageSetupOverride"] = ov;
            }
            return Ok(());
        }
        let pg_idx = resolve_page_idx(j, op.get("page").and_then(|v| v.as_str()))?;
        match kind.as_str() {
            "place" => {
                let pg = j["pages"][pg_idx].clone();
                let fr_idx = resolve_frame_idx(&pg, &s(op, "frame"))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][fr_idx]))?;
                let photo_idx = arr(j, "photoRefs").iter().position(|p| s(p, "agentId") == s(op, "photo"))
                    .ok_or_else(|| format!("unknown photo {} (run photos or contact to list candidates)", s(op, "photo")))?;
                let explicit = op.get("pan_x").is_some() || op.get("pan_y").is_some() || op.get("zoom").is_some();
                let frame = pg["document"]["frames"][fr_idx].clone();
                let mut photo = j["photoRefs"][photo_idx].clone();
                let (pan_x, pan_y, zoom, why, note) = if explicit || op.get("smart").and_then(|v| v.as_bool()) == Some(false) {
                    (0.0, 0.0, 1.0, if explicit { "Manual".into() } else { "FallbackCentre".into() }, None)
                } else {
                    smart_place(&pg, &frame, &mut photo)
                };
                j["photoRefs"][photo_idx] = photo.clone();
                let mut image = json!({ "photoId": s(&photo, "id"), "panX": pan_x, "panY": pan_y,
                    "zoom": zoom, "rotation90": 0, "fineRotationDeg": 0, "coverLock": true,
                    "smartReason": why });
                if let Some(note) = note { image["smartNote"] = json!(note); }
                j["pages"][pg_idx]["document"]["frames"][fr_idx]["image"] = image;
                if explicit {
                    let canvas = j["pages"][pg_idx]["document"]["canvas"].clone();
                    let mut fr = j["pages"][pg_idx]["document"]["frames"][fr_idx].clone();
                    set_agent_crop(&mut fr, &canvas, &photo,
                        op.get("pan_x").and_then(|v| v.as_f64()),
                        op.get("pan_y").and_then(|v| v.as_f64()),
                        op.get("zoom").and_then(|v| v.as_f64()));
                    fr["image"]["manualOverride"] = json!(true);
                    j["pages"][pg_idx]["document"]["frames"][fr_idx] = fr;
                }
            }
            "swap" => {
                let pg = j["pages"][pg_idx].clone();
                let a = resolve_frame_idx(&pg, &s(op, "a"))?;
                let bidx = resolve_frame_idx(&pg, &s(op, "b"))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][a]))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][bidx]))?;
                let frames = j["pages"][pg_idx]["document"]["frames"].as_array_mut().unwrap();
                let (ia, ib) = (frames[a]["image"].clone(), frames[bidx]["image"].clone());
                frames[a]["image"] = ib;
                frames[bidx]["image"] = ia;
            }
            "crop" => {
                let pg = j["pages"][pg_idx].clone();
                let fr_idx = resolve_frame_idx(&pg, &s(op, "frame"))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][fr_idx]))?;
                let frame = pg["document"]["frames"][fr_idx].clone();
                if frame["image"].is_null() {
                    return Err(format!("{}/{} is empty (place a photo first)", s(&pg, "agentId"), s(op, "frame")));
                }
                let photo = photo_by_internal(j, &s(&frame["image"], "photoId")).cloned()
                    .ok_or_else(|| format!("{}/{}: photo not in project library", s(&pg, "agentId"), s(op, "frame")))?;
                let canvas = pg["document"]["canvas"].clone();
                let (cur_x, cur_y, _, _, _, _) = agent_crop(&frame, &canvas, &photo);
                let pan_arr = op.get("set").and_then(|v| v.get("pan")).or_else(|| op.get("pan"))
                    .and_then(|v| v.as_array()).cloned();
                let mut pan_x = op.get("pan_x").and_then(|v| v.as_f64())
                    .or_else(|| pan_arr.as_ref().and_then(|a| a.first()).and_then(|v| v.as_f64()));
                let mut pan_y = op.get("pan_y").and_then(|v| v.as_f64())
                    .or_else(|| pan_arr.as_ref().and_then(|a| a.get(1)).and_then(|v| v.as_f64()));
                if let Some(d) = op.get("pan_delta").and_then(|v| v.as_array()) {
                    pan_x = Some(cur_x + d.first().and_then(|v| v.as_f64()).unwrap_or(0.0));
                    pan_y = Some(cur_y + d.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0));
                }
                let mut zoom = op.get("zoom").and_then(|v| v.as_f64())
                    .or_else(|| op.get("set").and_then(|v| v.get("zoom")).and_then(|v| v.as_f64()));
                if let Some(m) = op.get("zoom_mult").and_then(|v| v.as_f64()) {
                    zoom = Some(f(&frame["image"], "zoom").max(0.2) * m);
                }
                if pan_x.is_none() && pan_y.is_none() && zoom.is_none() {
                    return Err("crop needs pan_x/pan_y/zoom (absolute, pan in [-1,1], zoom >=1) or pan_delta/zoom_mult".into());
                }
                let mut fr = frame;
                set_agent_crop(&mut fr, &canvas, &photo, pan_x, pan_y, zoom);
                fr["image"]["manualOverride"] = json!(true);
                fr["image"]["smartReason"] = json!("Manual");
                j["pages"][pg_idx]["document"]["frames"][fr_idx] = fr;
            }
            "clear" => {
                let pg = j["pages"][pg_idx].clone();
                let fr_idx = resolve_frame_idx(&pg, &s(op, "frame"))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][fr_idx]))?;
                j["pages"][pg_idx]["document"]["frames"][fr_idx]["image"] = Value::Null;
            }
            "layout" | "auto" => apply_layout(j, pg_idx, op)?,
            "split" => {
                let pg = j["pages"][pg_idx].clone();
                let fr_idx = resolve_frame_idx(&pg, &s(op, "frame"))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][fr_idx]))?;
                let canvas = pg["document"]["canvas"].clone();
                let mut frame = pg["document"]["frames"][fr_idx].clone();
                let mut new_frame = frame.clone();
                new_frame["id"] = json!(format!("frame-agent-{}-split-{}", std::process::id(), applied));
                new_frame.as_object_mut().map(|o| o.remove("agentId"));
                new_frame["image"] = Value::Null;
                let gap = 0.008;
                let horiz = match op.get("dir").and_then(|v| v.as_str()) {
                    Some("h") => true, Some(_) => false,
                    None => f(&frame, "w") * f(&canvas, "widthMm") > f(&frame, "h") * f(&canvas, "heightMm"),
                };
                if horiz {
                    let w = (f(&frame, "w") - gap) / 2.0;
                    new_frame["x"] = json!(f(&frame, "x") + w + gap);
                    new_frame["w"] = json!(w);
                    frame["w"] = json!(w);
                } else {
                    let h = (f(&frame, "h") - gap) / 2.0;
                    new_frame["y"] = json!(f(&frame, "y") + h + gap);
                    new_frame["h"] = json!(h);
                    frame["h"] = json!(h);
                }
                let frames = j["pages"][pg_idx]["document"]["frames"].as_array_mut().unwrap();
                frames[fr_idx] = frame;
                frames.insert(fr_idx + 1, new_frame);
                ensure_ids(j);
            }
            "merge" => {
                let pg = j["pages"][pg_idx].clone();
                let a = resolve_frame_idx(&pg, &s(op, "a"))?;
                let bidx = resolve_frame_idx(&pg, &s(op, "b"))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][a]))?;
                guard_unlocked(&pg, Some(&pg["document"]["frames"][bidx]))?;
                if a == bidx { return Err("merge needs two different frames".into()); }
                let (fa, fb) = (pg["document"]["frames"][a].clone(), pg["document"]["frames"][bidx].clone());
                let x = f(&fa, "x").min(f(&fb, "x"));
                let y = f(&fa, "y").min(f(&fb, "y"));
                let frames = j["pages"][pg_idx]["document"]["frames"].as_array_mut().unwrap();
                frames[a]["w"] = json!((f(&fa, "x") + f(&fa, "w")).max(f(&fb, "x") + f(&fb, "w")) - x);
                frames[a]["h"] = json!((f(&fa, "y") + f(&fa, "h")).max(f(&fb, "y") + f(&fb, "h")) - y);
                frames[a]["x"] = json!(x);
                frames[a]["y"] = json!(y);
                frames.remove(bidx);
            }
            other => return Err(format!("unknown op {other} (place|swap|crop|clear|layout|auto|split|merge|page_add|page_setup)")),
        }
        Ok(())
        })();
        result.map_err(|e| format!("op {op_index} ({}): {e}", s(op, "op")))?;
        applied += 1;
    }
    ensure_ids(j);
    Ok(applied)
}

// ---------- strict argument validation ----------
// One validator for CLI + MCP + live IPC: unknown keys, wrong types,
// out-of-range numbers and missing required fields are rejected with
// invalid_argument before any work (or allocation) happens. The MCP
// inputSchemas mirror this table; keep the two in sync.
fn is_int_in(v: &Value, lo: i64, hi: i64) -> bool {
    v.as_i64().map(|n| n >= lo && n <= hi).unwrap_or(false)
}
/// Calendar check for YYYY-MM-DD filters (byte-oriented so non-ASCII input
/// cannot panic or mis-index).
fn valid_ymd(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' { return false; }
    if !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return false;
    }
    let num = |range: std::ops::Range<usize>| -> u32 {
        b[range].iter().fold(0u32, |n, c| n * 10 + (*c - b'0') as u32)
    };
    let (y, m, d) = (num(0..4), num(5..7), num(8..10));
    if !(1..=12).contains(&m) || d == 0 { return false; }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let max_day = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if leap { 29 } else { 28 },
        _ => return false,
    };
    d <= max_day
}

/// YYYY-MM or MM with a real month (01-12).
fn valid_month(v: &str) -> bool {
    let b = v.as_bytes();
    match b.len() {
        7 => {
            if b[4] != b'-'
                || !b.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit()) {
                return false;
            }
            let m = (b[5] - b'0') as u32 * 10 + (b[6] - b'0') as u32;
            (1..=12).contains(&m)
        }
        2 => {
            if !b.iter().all(|c| c.is_ascii_digit()) { return false; }
            let m = (b[0] - b'0') as u32 * 10 + (b[1] - b'0') as u32;
            (1..=12).contains(&m)
        }
        _ => false,
    }
}

fn validate_op(op: &Value, idx: usize) -> Result<(), String> {
    let bad = |m: String| invalid(format!("ops[{idx}]: {m}"));
    let obj = op.as_object().ok_or_else(|| bad("op must be an object".into()))?;
    let kind = obj.get("op").and_then(|v| v.as_str())
        .ok_or_else(|| bad("missing string field \"op\"".into()))?;
    // (allowed keys, required keys) per op kind.
    let (allowed, required): (&[&str], &[&str]) = match kind {
        "place" => (&["op","page","frame","photo","smart","pan_x","pan_y","zoom"], &["frame","photo"]),
        "swap" | "merge" => (&["op","page","a","b"], &["a","b"]),
        "crop" => (&["op","page","frame","pan_x","pan_y","zoom","pan","pan_delta","zoom_mult","set"], &["frame"]),
        "clear" => (&["op","page","frame"], &["frame"]),
        "layout" => (&["op","page","template"], &["template"]),
        "auto" => (&["op","page","mode","count","seed"], &[]),
        "split" => (&["op","page","frame","dir"], &["frame"]),
        "page_add" => (&["op","page","template","name"], &[]),
        "page_setup" => (&["op","page","scope","set"], &["scope"]),
        other => return Err(bad(format!(
            "unknown op {other} (place|swap|crop|clear|layout|auto|split|merge|page_add|page_setup)"))),
    };
    for k in obj.keys() {
        if !allowed.contains(&k.as_str()) {
            return Err(bad(format!("unknown field \"{k}\" for op {kind} (allowed: {})", allowed.join(", "))));
        }
    }
    for k in required {
        match obj.get(*k) {
            Some(Value::String(v)) if !v.is_empty() => {}
            _ => return Err(bad(format!("op {kind} requires non-empty string \"{k}\""))),
        }
    }
    for k in ["page", "template", "name"] {
        if let Some(v) = obj.get(k) {
            if !v.is_string() { return Err(bad(format!("\"{k}\" must be a string"))); }
        }
    }
    if kind == "page_setup" {
        let scope = obj.get("scope").and_then(|v| v.as_str()).unwrap_or("");
        if !["project","page","apply_all","reset"].contains(&scope) {
            return Err(bad("page_setup scope must be project|page|apply_all|reset".into()));
        }
        if scope == "project" || scope == "page" {
            validate_setup_patch(obj.get("set")).map_err(|e| bad(error_payload(&e)["error"].as_str().unwrap_or("bad set").to_string()))?;
        } else if obj.get("set").is_some() {
            return Err(bad(format!("page_setup scope {scope} takes no set")));
        }
    }
    for k in ["pan_x", "pan_y"] {
        if let Some(v) = obj.get(k) {
            if !v.as_f64().map(|n| (-1.0..=1.0).contains(&n)).unwrap_or(false) {
                return Err(bad(format!("\"{k}\" must be a number in [-1, 1]")));
            }
        }
    }
    if let Some(v) = obj.get("zoom") {
        if !v.as_f64().map(|n| (1.0..=8.0).contains(&n)).unwrap_or(false) {
            return Err(bad("\"zoom\" must be a number in [1, 8]".into()));
        }
    }
    if let Some(v) = obj.get("zoom_mult") {
        if !v.as_f64().map(|n| n > 0.0 && n <= 8.0).unwrap_or(false) {
            return Err(bad("\"zoom_mult\" must be a number in (0, 8]".into()));
        }
    }
    for k in ["pan", "pan_delta"] {
        if let Some(v) = obj.get(k) {
            let ok = v.as_array().map(|a| a.len() == 2
                && a.iter().all(|n| n.as_f64().map(|x| (-2.0..=2.0).contains(&x)).unwrap_or(false)))
                .unwrap_or(false);
            if !ok { return Err(bad(format!("\"{k}\" must be [dx, dy] numbers in [-2, 2]"))); }
        }
    }
    if let Some(v) = obj.get("set") {
        let set = v.as_object().ok_or_else(|| bad("\"set\" must be an object {pan?, zoom?}".into()))?;
        for k in set.keys() {
            if !["pan", "zoom"].contains(&k.as_str()) {
                return Err(bad(format!("unknown field \"set.{k}\" (allowed: pan, zoom)")));
            }
        }
        if let Some(pan) = set.get("pan") {
            let ok = pan.as_array().map(|a| a.len() == 2
                && a.iter().all(|n| n.as_f64().map(|x| (-2.0..=2.0).contains(&x)).unwrap_or(false)))
                .unwrap_or(false);
            if !ok { return Err(bad("\"set.pan\" must be [dx, dy] numbers in [-2, 2]".into())); }
        }
        if let Some(zoom) = set.get("zoom") {
            if !zoom.as_f64().map(|n| (1.0..=8.0).contains(&n)).unwrap_or(false) {
                return Err(bad("\"set.zoom\" must be a number in [1, 8]".into()));
            }
        }
    }
    if let Some(v) = obj.get("smart") {
        if !v.is_boolean() { return Err(bad("\"smart\" must be a boolean".into())); }
    }
    if kind == "split" {
        if let Some(v) = obj.get("dir") {
            if !matches!(v.as_str(), Some("h") | Some("v")) {
                return Err(bad("\"dir\" must be \"h\" or \"v\"".into()));
            }
        }
    }
    if kind == "auto" {
        if let Some(v) = obj.get("mode") {
            if !matches!(v.as_str(), Some("smart") | Some("bsp") | Some("harmonious")) {
                return Err(bad("\"mode\" must be smart|bsp|harmonious".into()));
            }
        }
        if let Some(v) = obj.get("count") {
            if !is_int_in(v, 1, 20) { return Err(bad("\"count\" must be an integer in [1, 20]".into())); }
        }
        if let Some(v) = obj.get("seed") {
            if v.as_i64().is_none() { return Err(bad("\"seed\" must be an integer".into())); }
        }
    }
    Ok(())
}
fn validate_args(verb: &str, args: &Value) -> Result<(), String> {
    let obj = args.as_object()
        .ok_or_else(|| invalid("arguments must be a JSON object"))?;
    let filters: &[&str] = &["date_from","date_to","month","min_rating","orientation",
        "unused_only","limit","offset"];
    let (allowed, required): (Vec<&str>, &[&str]) = match verb {
        "state" => (vec!["project","page_offset","page_limit","headless","live"], &[]),
        "photos" => ([&["dir","project","recursive","headless","live"][..], filters].concat(), &[]),
        "contact" => ([&["dir","project","recursive","out","inline","headless","live"][..], filters].concat(), &["out"]),
        "look" => (vec!["project","page","frame","out","inline","width","headless","live"], &["out"]),
        "edit" => (vec!["project","ops","look","page","out","base_rev","expect_revision",
            "inline","headless","live"], &["ops"]),
        "export" => (vec!["project","page","out","width","headless","live"], &["out"]),
        "undo" => (vec!["project","headless","live"], &[]),
        "layouts" | "guide" => (vec![], &[]),
        other => return Err(invalid(format!(
            "unknown verb {other} (state|photos|contact|look|edit|export|undo|layouts|guide)"))),
    };
    for k in obj.keys() {
        if !allowed.contains(&k.as_str()) {
            let hint = if k == "inline" && verb == "export" {
                " (export is path-only: full-resolution renders are never inlined as base64)"
            } else { "" };
            return Err(invalid(format!(
                "unknown argument \"{k}\" for {verb}{hint} (allowed: {})",
                if allowed.is_empty() { "none".into() } else { allowed.join(", ") })));
        }
    }
    for k in required {
        match obj.get(*k) {
            Some(Value::String(v)) if !v.is_empty() => {}
            Some(_) if *k == "ops" => {}
            _ => return Err(invalid(format!("{verb} requires \"{k}\""))),
        }
    }
    for k in ["project","dir","page","frame","out","base_rev","expect_revision",
              "date_from","date_to","month"] {
        if let Some(v) = obj.get(k) {
            if !v.as_str().map(|s| !s.is_empty()).unwrap_or(false) {
                return Err(invalid(format!("\"{k}\" must be a non-empty string")));
            }
        }
    }
    for k in ["headless","live","inline","look","unused_only","recursive"] {
        if let Some(v) = obj.get(k) {
            if !v.is_boolean() { return Err(invalid(format!("\"{k}\" must be a boolean"))); }
        }
    }
    if obj.get("headless").and_then(|v| v.as_bool()) == Some(true)
        && obj.get("live").and_then(|v| v.as_bool()) == Some(true) {
        return Err(invalid("headless and live are mutually exclusive"));
    }
    if let Some(v) = obj.get("width") {
        if !is_int_in(v, 16, MAX_RENDER_WIDTH as i64) {
            return Err(invalid(format!(
                "\"width\" must be an integer in [16, {MAX_RENDER_WIDTH}] (bounded before allocation)")));
        }
    }
    if let Some(v) = obj.get("limit") {
        let max = if verb == "contact" { MAX_CONTACT_LIMIT } else { MAX_PHOTOS_LIMIT } as i64;
        if !is_int_in(v, 1, max) {
            return Err(invalid(format!("\"limit\" must be an integer in [1, {max}] for {verb}; paginate with offset")));
        }
    }
    if let Some(v) = obj.get("offset") {
        if !is_int_in(v, 0, 1_000_000) {
            return Err(invalid("\"offset\" must be an integer >= 0"));
        }
    }
    if let Some(v) = obj.get("min_rating") {
        if !is_int_in(v, 0, 5) {
            return Err(invalid("\"min_rating\" must be an integer in [0, 5]"));
        }
    }
    if let Some(v) = obj.get("page_offset") {
        if !is_int_in(v, 0, 1_000_000) {
            return Err(invalid("\"page_offset\" must be an integer >= 0"));
        }
    }
    if let Some(v) = obj.get("page_limit") {
        if !is_int_in(v, 1, MAX_STATE_PAGES as i64) {
            return Err(invalid(format!("\"page_limit\" must be an integer in [1, {MAX_STATE_PAGES}]")));
        }
    }
    for k in ["date_from", "date_to"] {
        if let Some(v) = obj.get(k).and_then(|x| x.as_str()) {
            if !valid_ymd(v) { return Err(invalid(format!("\"{k}\" must be a valid YYYY-MM-DD"))); }
        }
    }
    if let Some(v) = obj.get("month").and_then(|x| x.as_str()) {
        if !valid_month(v) {
            return Err(invalid("\"month\" must be YYYY-MM or MM (01-12)"));
        }
    }
    if let Some(v) = obj.get("orientation") {
        if !matches!(v.as_str(), Some("landscape") | Some("portrait") | Some("square")) {
            return Err(invalid("\"orientation\" must be landscape|portrait|square"));
        }
    }
    if verb == "edit" {
        let ops = obj.get("ops").and_then(|v| v.as_array())
            .ok_or_else(|| invalid("\"ops\" must be an array of op objects"))?;
        if ops.is_empty() || ops.len() > MAX_OPS {
            return Err(invalid(format!(
                "\"ops\" must contain 1..={MAX_OPS} ops (got {}); split larger batches", ops.len())));
        }
        for (i, op) in ops.iter().enumerate() { validate_op(op, i)?; }
    }
    Ok(())
}

// ---------- verb dispatch ----------
fn arg_str(args: &Value, k: &str) -> Option<String> {
    args.get(k).and_then(|v| v.as_str()).filter(|v| !v.is_empty()).map(|v| v.to_string())
}
fn format_page_export_path(out: &str, page_id: &str, multi: bool) -> String {
    if !multi { return out.to_string(); }
    let p = Path::new(out);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("export");
    let ext = p.extension().and_then(|e| e.to_str()).filter(|e| !e.is_empty()).unwrap_or("jpg");
    let filename = format!("{stem}-{page_id}.{ext}");
    match p.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(filename).to_string_lossy().to_string(),
        _ => filename,
    }
}
fn export_pages(j: &Value, args: &Value) -> Result<Value, String> {
    let out = arg_str(args, "out").ok_or_else(|| invalid("export requires \"out\""))?;
    let page_ids: Vec<usize> = match arg_str(args, "page") {
        Some(p) => vec![resolve_page_idx(j, Some(&p))?],
        None => (0..pages(j).len()).collect(),
    };
    let mut exports = Vec::new();
    for idx in &page_ids {
        let pg = &j["pages"][*idx];
        let canvas = &pg["document"]["canvas"];
        let dpi = canvas.get("dpi").and_then(|v| v.as_f64()).unwrap_or(300.0);
        // Agent export width is bounded like look (<=4096px); GUI
        // export remains the full-resolution print path.
        let width = match args.get("width").and_then(|v| v.as_u64()) {
            Some(v) => checked_render_width(v as u32, canvas)?,
            None => checked_render_width(
                ((f(canvas, "widthMm") / 25.4 * dpi).round() as u32).clamp(16, MAX_RENDER_WIDTH),
                canvas)?,
        };
        let out_path = format_page_export_path(&out, &s(pg, "agentId"), page_ids.len() > 1);
        let ext = Path::new(&out_path).extension().and_then(|e| e.to_str()).unwrap_or("jpg").to_lowercase();
        let format = match ext.as_str() { "jpg" => "jpeg", other => other };
        let plan = page_plan(j, pg, width);
        let (w, h) = (plan.width_px, plan.height_px);
        export_plan_sync(plan, out_path.clone(), format.to_string(), 92, dpi,
            f(canvas, "widthMm"), f(canvas, "heightMm"), None)?;
        exports.push(json!({ "out": out_path, "w": w, "h": h, "page": s(pg, "agentId"),
            "est_image_tokens": (w as u64 * h as u64) / 750 }));
    }
    if exports.len() == 1 {
        let mut single = exports[0].clone();
        single["exports"] = json!(exports);
        Ok(single)
    } else {
        Ok(json!({ "exports": exports }))
    }
}
/// Read/render verbs against an in-memory project (live snapshot or
/// headless-loaded). Mutating headless edit/undo handled by caller.
fn verb_on_project(verb: &str, j: &Value, args: &Value, selection: Value, dpi_threshold: f64)
    -> Result<Value, String> {
    match verb {
        "state" => Ok(state_of_range(j, selection, dpi_threshold,
            args.get("page_offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
            args.get("page_limit").and_then(|v| v.as_u64())
                .map(|v| (v as usize).clamp(1, MAX_STATE_PAGES)).unwrap_or(MAX_STATE_PAGES))),
        "photos" | "contact" => {
            let dir = arg_str(args, "dir");
            let recursive = args.get("recursive").and_then(|v| v.as_bool()).unwrap_or(true);
            let (list, scope) = candidate_photos(dir.as_deref(), Some(j), recursive)?;
            let default_limit = if verb == "contact" { 24 } else { 100 };
            let (page, total, offset, shown) = filter_photos(list, args, Some(j), default_limit)?;
            if verb == "photos" {
                Ok(json!({ "photos": page.iter().map(public_photo).collect::<Vec<_>>(),
                    "total": total, "offset": offset, "limit": shown, "id_scope": scope }))
            } else {
                let out = arg_str(args, "out").ok_or_else(|| invalid("contact requires \"out\""))?;
                let mut sheet = contact_sheet(&page, &out)?;
                sheet["total"] = json!(total);
                sheet["offset"] = json!(offset);
                sheet["id_scope"] = json!(scope);
                Ok(sheet)
            }
        }
        "look" => {
            let pg_idx = resolve_page_idx(j, arg_str(args, "page").as_deref())?;
            let pg = &j["pages"][pg_idx];
            let out = arg_str(args, "out").ok_or_else(|| invalid("look requires \"out\""))?;
            match arg_str(args, "frame") {
                Some(frame_id) => {
                    let fr_idx = resolve_frame_idx(pg, &frame_id)?;
                    render_frame_context(j, pg, &pg["document"]["frames"][fr_idx], &out)
                }
                None => render_page(j, pg, &out, true,
                    args.get("width").and_then(|v| v.as_u64()).map(|v| v as u32).unwrap_or(1200)),
            }
        }
        "export" => export_pages(j, args),
        _ => Err(format!("unknown verb {verb} (state|photos|contact|look|edit|export|undo|layouts|guide)")),
    }
}
fn layouts_value() -> Value {
    json!({
        "templates": ALL_TEMPLATES.iter().map(|(id, frames)| json!({
            "id": id, "frames": frames,
            "rust_headless": GRID_TEMPLATES.iter().any(|(g, _, _)| g == id) || STORY_TEMPLATES.iter().any(|(g, _, _)| g == id) || PHONE169_TEMPLATES.iter().any(|(g, _, _)| g == id) || PACKED_TEMPLATES.iter().any(|(g, _, _)| g == id),
        })).collect::<Vec<_>>(),
        "auto": ["smart (photo-aspect aware)", "bsp (seeded random)", "harmonious (ratio tiling)"],
        "note": "Other templates + exact auto algorithms run in live Folio (GUI templates) or the Node prototype; Rust headless covers grid + 16:9 story + 16:9 phone-ratio + packed 13-16 templates + aspect grid auto.",
    })
}
fn headless_verb(verb: &str, args: &Value) -> Result<Value, String> {
    match verb {
        "guide" => Ok(json!({ "guide": GUIDE_FULL })),
        "layouts" => Ok(layouts_value()),
        "photos" | "contact" if arg_str(args, "project").is_none() && arg_str(args, "dir").is_some() => {
            let dir = arg_str(args, "dir").unwrap();
            let recursive = args.get("recursive").and_then(|v| v.as_bool()).unwrap_or(true);
            let (list, scope) = candidate_photos(Some(&dir), None, recursive)?;
            let default_limit = if verb == "contact" { 24 } else { 100 };
            let (page, total, offset, shown) = filter_photos(list, args, None, default_limit)?;
            if verb == "photos" {
                Ok(json!({ "photos": page.iter().map(public_photo).collect::<Vec<_>>(),
                    "total": total, "offset": offset, "limit": shown, "id_scope": scope }))
            } else {
                let out = arg_str(args, "out").ok_or_else(|| invalid("contact requires \"out\""))?;
                let mut sheet = contact_sheet(&page, &out)?;
                sheet["total"] = json!(total);
                sheet["offset"] = json!(offset);
                sheet["id_scope"] = json!(scope);
                Ok(sheet)
            }
        }
        "edit" => {
            let project = arg_str(args, "project")
                .ok_or("edit needs a project path (or the Folio app open with Allow Agent Edits)")?;
            let (j, _, wrapper) = load_project(&project)?;
            if let Some(expected) = arg_str(args, "base_rev").or_else(|| arg_str(args, "expect_revision")) {
                if expected != revision_of(&j) {
                    return Err(conflict_error(&j, &expected, Value::Null, 150.0));
                }
            }
            let ops = args.get("ops").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut work = j.clone();
            let applied = edit_project(&mut work, &ops)?; // clone: all-or-nothing
            sync_mirror(&mut work);
            let snapshot = write_snapshot(&project)?;
            atomic_write_shape(&project, &work, &wrapper)?;
            save_sidecar(&project, &work);
            ping_live_project_changed(&project, &wrapper);
            let mut result = state_of(&work, Value::Null, 150.0);
            result["applied"] = json!(applied);
            result["snapshot"] = json!(snapshot);
            if args.get("look").and_then(|v| v.as_bool()).unwrap_or(false) || arg_str(args, "out").is_some() {
                let pg_idx = resolve_page_idx(&work, arg_str(args, "page").as_deref()
                    .or_else(|| ops.iter().find_map(|o| o.get("page").and_then(|v| v.as_str()))))?;
                let out = arg_str(args, "out").unwrap_or_else(|| "look.jpg".into());
                result["render"] = render_page(&work, &work["pages"][pg_idx].clone(), &out, true, 1200)?;
            }
            Ok(result)
        }
        "undo" => {
            let project = arg_str(args, "project")
                .ok_or("undo needs a project path (or the Folio app open)")?;
            let dir = snapshot_dir(&project);
            let mut snaps: Vec<PathBuf> = std::fs::read_dir(&dir).map(|rd| rd.flatten()
                .map(|e| e.path())
                .filter(|p| {
                    let n = p.file_name().unwrap_or_default().to_string_lossy().to_string();
                    n.starts_with(&snapshot_prefix(&project)) && n.ends_with(".json") && !n.contains(".undone.")
                }).collect()).unwrap_or_default();
            snaps.sort();
            let latest = snaps.last().ok_or_else(|| format!(
                "no snapshots for {project} in {} (nothing to undo)", dir.display()))?.clone();
            let text = std::fs::read_to_string(&latest).map_err(|e| e.to_string())?;
            let raw_restored: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            let (mut restored, wrapper) = normalize_project(&raw_restored);
            load_sidecar(&project, &mut restored);
            ensure_ids(&mut restored);
            let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis()).unwrap_or(0);
            let _ = std::fs::copy(&project, dir.join(format!("{}{stamp}.undone.json", snapshot_prefix(&project))));
            atomic_write_shape(&project, &restored, &wrapper)?;
            save_sidecar(&project, &restored);
            ping_live_project_changed(&project, &wrapper);
            let _ = std::fs::remove_file(&latest);
            let mut result = state_of(&restored, Value::Null, 150.0);
            result["undone"] = json!(true);
            result["restored_from"] = json!(latest.to_string_lossy());
            Ok(result)
        }
        _ => {
            let project = arg_str(args, "project");
            let (j, ids_changed, _wrapper) = load_project(project.as_deref().unwrap_or(""))?;
            if ids_changed {
                if let Some(p) = &project { save_sidecar(p, &j); }
            }
            verb_on_project(verb, &j, args, Value::Null, 150.0)
        }
    }
}

// ---------- live IPC: per-instance socket + discovery + token ----------
// Security model, honestly: socket + discovery files are 0600 in a 0700
// runtime dir, and each instance requires a random token from its
// discovery file. That stops other users and accidental cross-talk; a
// same-user process can read the token, so the real consent boundary
// for mutations is Settings > Allow Agent Edits (default off).
pub struct AgentLive {
    snapshot: Option<Value>,
    selection: Value,
    allow_edits: bool,
    dpi_threshold: f64,
    project_path: Option<String>,
    revision: Option<String>,
    title: String,
    pending: HashMap<String, mpsc::Sender<Value>>,
}
pub struct AgentState(pub Mutex<AgentLive>);
impl AgentState {
    pub fn new() -> Self {
        AgentState(Mutex::new(AgentLive { snapshot: None, selection: Value::Null,
            allow_edits: false, dpi_threshold: 150.0, project_path: None, revision: None,
            title: String::new(), pending: HashMap::new() }))
    }
}
fn lock_live(state: &AgentState) -> std::sync::MutexGuard<'_, AgentLive> {
    state.0.lock().unwrap_or_else(|e| e.into_inner())
}
fn runtime_dir() -> Option<PathBuf> {
    std::env::var("XDG_RUNTIME_DIR").ok().filter(|v| !v.is_empty())
        .map(|v| PathBuf::from(v).join("folio"))
}
fn random_token() -> String {
    let mut buf = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") { let _ = f.read_exact(&mut buf); }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}
#[derive(Clone)]
struct Discovery { socket: PathBuf, token: String, pid: u32, project_path: Option<String>, title: String }
fn read_discoveries() -> Vec<Discovery> {
    if let Ok(sock) = std::env::var("FOLIO_IPC_SOCKET") {
        if !sock.is_empty() {
            return vec![Discovery { socket: PathBuf::from(sock),
                token: std::env::var("FOLIO_IPC_TOKEN").unwrap_or_default(),
                pid: 0, project_path: None, title: String::new() }];
        }
    }
    let Some(dir) = runtime_dir() else { return Vec::new() };
    let inst = dir.join("instances");
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&inst) {
        for entry in rd.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") { continue; }
            if let Ok(text) = std::fs::read_to_string(&path) {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    let socket = PathBuf::from(s(&v, "socket"));
                    let pid = v.get("pid").and_then(|x| x.as_u64()).unwrap_or(0);
                    let alive = pid > 0 && Path::new(&format!("/proc/{pid}")).exists();
                    if !alive || !socket.exists() {
                        let _ = std::fs::remove_file(&path);
                        let _ = std::fs::remove_file(&socket);
                    } else if socket.exists() {
                        out.push(Discovery { socket, token: s(&v, "token"),
                            pid: v.get("pid").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
                            project_path: arg_str(&v, "projectPath"), title: s(&v, "title") });
                    }
                }
            }
        }
    }
    // Legacy/first-instance well-known socket.
    if out.is_empty() {
        let sock = dir.join("ipc.sock");
        if sock.exists() {
            out.push(Discovery { socket: sock, token: String::new(), pid: 0,
                project_path: None, title: String::new() });
        }
    }
    out
}
fn live_request(verb: &str, args: &Value) -> Option<Result<Value, (String, String)>> {
    let discoveries = read_discoveries();
    if discoveries.is_empty() { return None; }
    let want_project = arg_str(args, "project")
        .map(|p| std::fs::canonicalize(&p).map(|c| c.to_string_lossy().to_string()).unwrap_or(p));
    let chosen = if let Some(want) = &want_project {
        match discoveries.iter().find(|d| d.project_path.as_deref() == Some(want.as_str())) {
            Some(d) => d.clone(),
            None => {
                return Some(Err(("project_mismatch".into(),
                    "live Folio serves a different project".into())));
            }
        }
    } else if discoveries.len() == 1 {
        discoveries[0].clone()
    } else {
        let list = discoveries.iter()
            .map(|d| format!("pid {} {:?}", d.pid, d.title)).collect::<Vec<_>>().join(", ");
        return Some(Err(("ambiguous_instance".into(), format!(
            "multiple Folio instances open ({list}); pass a project path or set FOLIO_IPC_SOCKET"))));
    };
    let stream = UnixStream::connect(&chosen.socket).ok()?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(180)));
    let mut writer = stream.try_clone().ok()?;
    let req = json!({ "verb": verb, "args": args, "token": chosen.token });
    writeln!(writer, "{req}").ok()?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 { return None; }
    let resp: Value = serde_json::from_str(line.trim()).ok()?;
    if let Some(err) = resp.get("error").and_then(|v| v.as_str()) {
        let code = resp.get("code").and_then(|v| v.as_str()).unwrap_or("live_error").to_string();
        return Some(Err((code, err.to_string())));
    }
    Some(Ok(resp.get("result").cloned().unwrap_or(Value::Null)))
}
fn dispatch(verb: &str, args: &Value) -> Result<Value, String> {
    validate_args(verb, args)?;
    if verb == "guide" || verb == "layouts" { return headless_verb(verb, args); }
    let headless = args.get("headless").and_then(|v| v.as_bool()).unwrap_or(false);
    let live_forced = args.get("live").and_then(|v| v.as_bool()).unwrap_or(false);
    if !headless {
        match live_request(verb, args) {
            Some(Ok(result)) => return Ok(result),
            Some(Err((code, msg))) => {
                if code == "project_mismatch" && arg_str(args, "project").is_some() && !live_forced {
                    // fall through to headless on the named file
                } else {
                    return Err(if msg.starts_with("CONFLICT_JSON:") { msg }
                        else { agent_error(&code, msg) });
                }
            }
            None => {
                if live_forced {
                    return Err(agent_error("not_found", "no live Folio socket found (open the Folio app, or drop --live for headless)"));
                }
            }
        }
    }
    headless_verb(verb, args)
}
/// Frontend sync: snapshot + selection + permission gate.
#[tauri::command]
pub fn agent_sync(state: tauri::State<'_, AgentState>, snapshot: Value, selection: Value,
                  allow_edits: bool, dpi_threshold: f64, project_path: Option<String>,
                  revision: Option<String>) {
    let mut live = lock_live(&state);
    live.title = s(&snapshot, "title");
    live.snapshot = Some(snapshot);
    // Frontend revision is authoritative for live optimistic concurrency.
    live.revision = revision.filter(|r| !r.is_empty());
    live.selection = selection;
    live.allow_edits = allow_edits;
    if dpi_threshold > 0.0 { live.dpi_threshold = dpi_threshold; }
    live.project_path = project_path
        .map(|p| std::fs::canonicalize(&p).map(|c| c.to_string_lossy().to_string()).unwrap_or(p));
}
#[tauri::command]
pub fn agent_ack(state: tauri::State<'_, AgentState>, id: String, result: Value) {
    let sender = { lock_live(&state).pending.remove(&id) };
    if let Some(tx) = sender { let _ = tx.send(result); }
}
fn wait_ack(app: &tauri::AppHandle, state: &AgentState, event: &str, payload: Value)
    -> Result<Value, String> {
    let id = format!("{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos()).unwrap_or(0));
    let (tx, rx) = mpsc::channel();
    { lock_live(state).pending.insert(id.clone(), tx); }
    let mut payload = payload;
    payload["id"] = json!(id);
    if app.emit(event, payload).is_err() {
        lock_live(state).pending.remove(&id);
        return Err("Folio window did not accept the agent request".into());
    }
    match rx.recv_timeout(std::time::Duration::from_secs(120)) {
        Ok(v) => Ok(v),
        Err(_) => {
            lock_live(state).pending.remove(&id);
            Err("live Folio did not answer in 120s (is a modal open?)".into())
        }
    }
}
fn handle_live(app: &tauri::AppHandle, state: &AgentState, verb: &str, args: &Value)
    -> Result<Value, (String, String)> {
    let err = |code: &str, msg: String| Err((code.to_string(), msg));
    if let Err(e) = validate_args(verb, args) {
        return Err((error_payload(&e)["code"].as_str().unwrap_or("invalid_argument").to_string(), e));
    }
    let (snapshot, selection, allow_edits, dpi_threshold, project_path, live_revision) = {
        let live = lock_live(state);
        (live.snapshot.clone(), live.selection.clone(), live.allow_edits,
         live.dpi_threshold, live.project_path.clone(), live.revision.clone())
    };
    let Some(mut snapshot) = snapshot else {
        return err("not_ready", "Folio window is still loading (retry in a moment)".into());
    };
    if let Some(want) = arg_str(args, "project") {
        let want_canon = std::fs::canonicalize(&want)
            .map(|c| c.to_string_lossy().to_string()).unwrap_or(want);
        if project_path.as_deref() != Some(want_canon.as_str()) {
            return err("project_mismatch",
                "live Folio serves a different project (omit the path for live, or --headless for the file)".into());
        }
    }
    let snapshot_revision = revision_of(&snapshot);
    ensure_ids(&mut snapshot);
    // Live revision: frontend-authoritative when synced; snapshot hash
    // only as fallback for older frontends. ensure_ids above mutates
    // the snapshot, so revision_of(&snapshot) can never match the
    // frontend's agentRevision() — that was the always-CONFLICT bug.
    let current_revision = live_revision.clone().unwrap_or_else(|| snapshot_revision.clone());
    let mutating = matches!(verb, "edit" | "export" | "undo");
    if mutating && !allow_edits {
        return err("permission_denied",
            "agent edits are off in live Folio (enable Settings > Allow Agent Edits, or use --headless on the project file)".into());
    }
    match verb {
        "state" | "photos" | "contact" | "look" | "export" => {
            let mut result = verb_on_project(verb, &snapshot, args, selection, dpi_threshold)
                .map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
            if verb == "state" { result["revision"] = json!(current_revision); }
            Ok(result)
        }
        "edit" => {
            if let Some(expected) = arg_str(args, "base_rev").or_else(|| arg_str(args, "expect_revision")) {
                if expected != current_revision {
                    return Err(("conflict".into(), conflict_error_current(
                        &snapshot, &expected, &current_revision, selection.clone(), dpi_threshold, false)));
                }
            }
            let ops = args.get("ops").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let base_revision = current_revision.clone();
            // Layout/auto run in the frontend (exact shared TS templates);
            // everything else runs here and is applied as one transaction.
            let needs_frontend = ops.iter().any(|o| matches!(s(o, "op").as_str(), "layout" | "auto"));
            let new_project = if needs_frontend {
                let ack = wait_ack(app, state, "agent-edit-request",
                    json!({ "ops": ops, "baseRevision": base_revision }))
                    .map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
                if let Some((_, frontend_current)) = ack_revision_mismatch(&ack) {
                    let current = if frontend_current.is_empty() { current_revision.clone() } else { frontend_current };
                    // base matched the synced snapshot revision, so a
                    // frontend mismatch here is a sync bug, not staleness.
                    let sync_bug = base_revision == snapshot_revision && live_revision.is_none()
                        || current != current_revision && base_revision == current_revision
                           && snapshot_revision != current_revision && live_revision.is_none();
                    return Err(("conflict".into(), conflict_error_current(
                        &snapshot, &base_revision, &current, selection.clone(), dpi_threshold, sync_bug)));
                }
                if let Some(e) = ack.get("error").and_then(|v| v.as_str()) {
                    return err(error_payload(e)["code"].as_str().unwrap_or("error"), e.to_string());
                }
                ack.get("project").cloned().ok_or(("error".into(), "frontend returned no project".into()))?
            } else {
                let mut work = snapshot.clone();
                edit_project(&mut work, &ops).map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
                let ack = wait_ack(app, state, "agent-apply",
                    json!({ "project": work, "baseRevision": base_revision }))
                    .map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
                if let Some((_, frontend_current)) = ack_revision_mismatch(&ack) {
                    let current = if frontend_current.is_empty() { current_revision.clone() } else { frontend_current };
                    let sync_bug = live_revision.is_none() && base_revision == snapshot_revision;
                    return Err(("conflict".into(), conflict_error_current(
                        &snapshot, &base_revision, &current, selection.clone(), dpi_threshold, sync_bug)));
                }
                if let Some(e) = ack.get("error").and_then(|v| v.as_str()) {
                    return err(error_payload(e)["code"].as_str().unwrap_or("error"), e.to_string());
                }
                ack.get("project").cloned().unwrap_or(work)
            };
            let mut updated = new_project;
            ensure_ids(&mut updated);
            {
                let mut live = lock_live(state);
                live.snapshot = Some(updated.clone()); live.revision = None;
            }
            let mut result = state_of(&updated, selection, dpi_threshold);
            result["applied"] = json!(ops.len());
            result["live"] = json!(true);
            if args.get("look").and_then(|v| v.as_bool()).unwrap_or(false) || arg_str(args, "out").is_some() {
                let pg_idx = resolve_page_idx(&updated, arg_str(args, "page").as_deref()
                    .or_else(|| ops.iter().find_map(|o| o.get("page").and_then(|v| v.as_str()))))
                    .map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
                let out = arg_str(args, "out").unwrap_or_else(|| "look.jpg".into());
                result["render"] = render_page(&updated, &updated["pages"][pg_idx].clone(), &out, true, 1200)
                    .map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
            }
            Ok(result)
        }
        "undo" => {
            let ack = wait_ack(app, state, "agent-undo-request", json!({}))
                .map_err(|e| (error_payload(&e)["code"].as_str().unwrap_or("error").to_string(), e))?;
            if let Some(e) = ack.get("error").and_then(|v| v.as_str()) {
                return err(error_payload(e)["code"].as_str().unwrap_or("error"), e.to_string());
            }
            let mut updated = ack.get("project").cloned().unwrap_or(snapshot);
            ensure_ids(&mut updated);
            { let mut live = lock_live(state); live.snapshot = Some(updated.clone()); live.revision = None; }
            let mut result = state_of(&updated, selection, dpi_threshold);
            result["undone"] = json!(true);
            result["live"] = json!(true);
            Ok(result)
        }
        "guide" => Ok(json!({ "guide": GUIDE_FULL })),
        "layouts" => Ok(layouts_value()),
        other => err("error", format!("unknown verb {other} (state|photos|contact|look|edit|export|undo|layouts|guide)")),
    }
}
/// Start the IPC server thread(s). Per-instance socket
/// `$XDG_RUNTIME_DIR/folio/ipc-<pid>.sock` (0600) + discovery file;
/// the first instance also binds the well-known `ipc.sock`.
pub fn start_ipc_server(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let Some(dir) = runtime_dir() else { return };
        let inst_dir = dir.join("instances");
        if std::fs::create_dir_all(&inst_dir).is_err() { return; }
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::set_permissions(&inst_dir, std::fs::Permissions::from_mode(0o700));
        let pid = std::process::id();
        let token = random_token();
        let socket = dir.join(format!("ipc-{pid}.sock"));
        let _ = std::fs::remove_file(&socket);
        let Ok(listener) = UnixListener::bind(&socket) else { return };
        let _ = std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600));
        // Well-known socket for the first instance (spec path). Prune stale socket if no live listener.
        let well_known = dir.join("ipc.sock");
        if well_known.exists() && UnixStream::connect(&well_known).is_err() {
            let _ = std::fs::remove_file(&well_known);
        }
        let extra_listener = if !well_known.exists() {
            UnixListener::bind(&well_known).ok().map(|l| {
                let _ = std::fs::set_permissions(&well_known, std::fs::Permissions::from_mode(0o600));
                l
            })
        } else { None };
        let discovery_path = inst_dir.join(format!("{pid}.json"));
        let write_discovery = {
            let socket = socket.clone();
            let token = token.clone();
            let discovery_path = discovery_path.clone();
            move |app: &tauri::AppHandle| {
            let state = app.state::<AgentState>();
            let (title, project_path) = {
                let live = lock_live(&state);
                (live.title.clone(), live.project_path.clone())
            };
            let value = json!({ "pid": pid, "socket": socket.to_string_lossy(),
                "token": token, "title": title, "projectPath": project_path });
            if std::fs::write(&discovery_path, value.to_string()).is_ok() {
                let _ = std::fs::set_permissions(&discovery_path, std::fs::Permissions::from_mode(0o600));
            }
            }
        };
        write_discovery(&app);
        // Keep discovery title/project fresh as the user switches projects.
        {
            let app2 = app.clone();
            let write2 = write_discovery.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(2));
                write2(&app2);
            });
        }
        const MAX_IPC_CONNS: usize = 16;
        const MAX_IPC_LINE_BYTES: u64 = 4 * 1024 * 1024;
        let active_conns = Arc::new(AtomicUsize::new(0));
        let serve = |listener: UnixListener, app: tauri::AppHandle, token: String, active_conns: Arc<AtomicUsize>| {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let timeout = Some(std::time::Duration::from_secs(10));
                let _ = stream.set_read_timeout(timeout);
                let _ = stream.set_write_timeout(timeout);
                if active_conns.fetch_add(1, Ordering::AcqRel) >= MAX_IPC_CONNS {
                    active_conns.fetch_sub(1, Ordering::AcqRel);
                    let _ = writeln!(stream, "{}", json!({ "error": "server busy", "code": "busy" }));
                    continue;
                }
                let conns_guard = active_conns.clone();
                let app = app.clone();
                let token = token.clone();
                std::thread::spawn(move || {
                    struct ConnGuard(Arc<AtomicUsize>);
                    impl Drop for ConnGuard {
                        fn drop(&mut self) { self.0.fetch_sub(1, Ordering::AcqRel); }
                    }
                    let _guard = ConnGuard(conns_guard);
                    let mut reader = BufReader::new(match stream.try_clone() {
                        Ok(s) => s.take(MAX_IPC_LINE_BYTES), Err(_) => return,
                    });
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 { return; }
                    let req: Value = serde_json::from_str(line.trim()).unwrap_or(json!({}));
                    let mut writer = stream;
                    let given = req.get("token").and_then(|v| v.as_str()).unwrap_or("");
                    // Require the discovery token on both per-instance and legacy ipc.sock sockets.
                    let bad_token = !token.is_empty() && given != token;
                    if bad_token {
                        let _ = writeln!(writer, "{}", json!({
                            "error": "bad agent token (rediscover via $XDG_RUNTIME_DIR/folio/instances)",
                            "code": "permission_denied" }));
                        return;
                    }
                    let verb = s(&req, "verb");
                    if verb == "project-changed" {
                        // Headless CLI/MCP wrote the project file while
                        // this GUI is open: notify the frontend, which
                        // reloads if clean / warns if dirty. Replaces
                        // the old 2.5s disk-watcher poll.
                        let args = req.get("args").cloned().unwrap_or(json!({}));
                        let _ = app.emit("project-changed-on-disk", args);
                        let _ = writeln!(writer, "{}", json!({ "result": { "notified": true } }));
                        return;
                    }
                    if verb == "focus" {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                        let _ = writeln!(writer, "{}", json!({ "result": { "focused": true } }));
                        return;
                    }
                    let args = req.get("args").cloned().unwrap_or(json!({}));
                    let state = app.state::<AgentState>();
                    let resp = match handle_live(&app, &state, &verb, &args) {
                        Ok(result) => json!({ "result": result }),
                        Err((code, msg)) => {
                            let mut payload = error_payload(&msg);
                            if payload.get("code").and_then(|v| v.as_str()) == Some("error") {
                                payload["code"] = json!(code);
                            }
                            payload
                        }
                    };
                    let _ = writeln!(writer, "{resp}");
                });
            }
        };
        if let Some(extra) = extra_listener {
            let app2 = app.clone();
            let token2 = token.clone();
            let conns2 = active_conns.clone();
            std::thread::spawn(move || serve(extra, app2, token2, conns2));
        }
        serve(listener, app, token, active_conns);
    });
}

/// After a headless write, ping any running GUI over live IPC so it
/// can reload/notify immediately instead of polling the disk.
fn ping_live_project_changed(path: &str, wrapper: &StoredWrapper) {
    let project_id = wrapper.as_ref()
        .and_then(|w| w.get("id")).and_then(|v| v.as_str()).map(|v| v.to_string());
    let canon = std::fs::canonicalize(path)
        .map(|c| c.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.to_string());
    for d in read_discoveries() {
        if d.token.is_empty() { continue; }
        let Ok(stream) = UnixStream::connect(&d.socket) else { continue };
        let timeout = Some(std::time::Duration::from_secs(2));
        let _ = stream.set_read_timeout(timeout);
        let _ = stream.set_write_timeout(timeout);
        let Ok(mut writer) = stream.try_clone() else { continue };
        let req = json!({ "verb": "project-changed", "token": d.token,
            "args": { "projectPath": canon, "projectId": project_id } });
        if writeln!(writer, "{req}").is_err() { continue; }
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        let _ = reader.read_line(&mut line);
    }
}

/// Ask an already-running Folio GUI instance (matching `pid`, or the first
/// live instance if `None`) to bring its main window to the foreground.
pub fn focus_running_instance(pid: Option<u32>) -> bool {
    let discoveries = read_discoveries();
    let chosen = pid
        .and_then(|want| discoveries.iter().find(|d| d.pid == want))
        .or_else(|| discoveries.iter().find(|d| !d.token.is_empty()));
    let Some(d) = chosen else { return false };
    let Ok(stream) = UnixStream::connect(&d.socket) else { return false };
    let timeout = Some(std::time::Duration::from_secs(2));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let Ok(mut writer) = stream.try_clone() else { return false };
    let req = json!({ "verb": "focus", "args": {}, "token": d.token });
    if writeln!(writer, "{req}").is_err() {
        return false;
    }
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).map(|n| n > 0).unwrap_or(false)
}
use tauri::Manager as _;

// ---------- CLI ----------
fn parse_cli(argv: &[String]) -> (String, Value) {
    let verb = argv.first().cloned().unwrap_or_else(|| "guide".into());
    let mut args = json!({});
    let mut pos: Vec<String> = Vec::new();
    let mut i = 1;
    while i < argv.len() {
        let a = &argv[i];
        if let Some(flag) = a.strip_prefix("--") {
            let (key, inline) = match flag.split_once('=') {
                Some((k, v)) => (k.to_string(), Some(v.to_string())),
                None => (flag.to_string(), None),
            };
            let norm = key.replace('-', "_");
            if norm == "no_recursive" {
                args["recursive"] = json!(false);
            } else if matches!(norm.as_str(), "headless" | "live" | "look" | "unused_only" | "recursive" | "inline") {
                args[norm] = match inline.as_deref() {
                    None | Some("true") | Some("1") => json!(true),
                    Some("false") | Some("0") => json!(false),
                    Some(other) => json!(other),
                };
            } else {
                let value = inline.or_else(|| { i += 1; argv.get(i).cloned() }).unwrap_or_default();
                if matches!(norm.as_str(),
                    "limit" | "offset" | "min_rating" | "width" | "page_offset" | "page_limit")
                {
                    if let Ok(n) = value.parse::<i64>() {
                        args[norm] = json!(n);
                        i += 1;
                        continue;
                    }
                }
                args[norm] = json!(value);
            }
        } else {
            pos.push(a.clone());
        }
        i += 1;
    }
    // Positional conventions mirror the Node CLI.
    match verb.as_str() {
        "photos" | "contact" => {
            if let Some(p) = pos.first() {
                if p.ends_with(".json") { args["project"] = json!(p); }
                else { args["dir"] = json!(p); }
            }
        }
        "edit" => {
            let (project, ops_text) = if pos.first().map(|p| p.ends_with(".json")).unwrap_or(false) {
                (pos.first().cloned(), pos.get(1).cloned())
            } else { (None, pos.first().cloned()) };
            if let Some(p) = project { args["project"] = json!(p); }
            if let Some(text) = ops_text {
                match serde_json::from_str::<Value>(&text) {
                    Ok(Value::Array(ops)) => args["ops"] = json!(ops),
                    Ok(obj) => {
                        if let Some(ops) = obj.get("ops") { args["ops"] = ops.clone(); }
                        if obj.get("look").and_then(|v| v.as_bool()).unwrap_or(false) { args["look"] = json!(true); }
                        if let Some(p) = obj.get("page") { args["page"] = p.clone(); }
                        if let Some(r) = obj.get("base_rev") { args["base_rev"] = r.clone(); }
                        if let Some(r) = obj.get("expect_revision") { args["expect_revision"] = r.clone(); }
                    }
                    Err(e) => args["ops_error"] = json!(format!("ops is not valid JSON ({e})")),
                }
            }
        }
        _ => {
            if let Some(p) = pos.first() { args["project"] = json!(p); }
        }
    }
    (verb, args)
}
pub fn run_agent_cli(argv: &[String]) -> i32 {
    let (verb, args) = parse_cli(argv);
    if let Some(e) = args.get("ops_error").and_then(|v| v.as_str()) {
        println!("{}", json!({ "error": e, "hint": "folio agent guide" }));
        return 1;
    }
    if verb == "guide" && !args.get("json").and_then(|v| v.as_bool()).unwrap_or(false) {
        println!("{GUIDE_FULL}");
        return 0;
    }
    let mut args = args;
    if let Some(obj) = args.as_object_mut() { obj.remove("json"); }
    match dispatch(&verb, &args) {
        Ok(result) => { println!("{result}"); 0 }
        Err(e) => {
            let mut payload = error_payload(&e);
            payload["hint"] = json!("folio agent guide");
            println!("{payload}");
            1
        }
    }
}

// ---------- MCP stdio ----------
// Transport rules: stdout carries JSON-RPC only (logs go to stderr),
// EOF on stdin exits promptly, one process per connection, no session
// state — every call carries project/dir explicitly (omitting project
// targets the live window when one is open).
const MCP_SUPPORTED_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_MCP_LINE_BYTES: u64 = 4 * 1024 * 1024;

fn prop_string(desc: &str) -> Value { json!({ "type": "string", "minLength": 1, "description": desc }) }
fn prop_bool(desc: &str) -> Value { json!({ "type": "boolean", "description": desc }) }
fn prop_int(desc: &str, lo: i64, hi: i64) -> Value {
    json!({ "type": "integer", "minimum": lo, "maximum": hi, "description": desc })
}
fn tool_schema(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties,
        "required": required, "additionalProperties": false })
}
fn annotations(read_only: bool, destructive: bool, idempotent: bool) -> Value {
    json!({ "readOnlyHint": read_only, "destructiveHint": destructive,
        "idempotentHint": idempotent, "openWorldHint": false })
}
fn op_schemas() -> Value {
    let page = prop_string("Page id pgN (default: active page)");
    let frame = prop_string("Frame id fN (page-scoped)");
    let pan = |d: &str| json!({ "type": "number", "minimum": -1, "maximum": 1, "description": d });
    let zoom = json!({ "type": "number", "minimum": 1, "maximum": 8,
        "description": "Cover-fit zoom >= 1" });
    let pair = json!({ "type": "array", "items": { "type": "number", "minimum": -2, "maximum": 2 },
        "minItems": 2, "maxItems": 2 });
    let one = |kind: &str, mut props: Value, required: &[&str]| {
        props["op"] = json!({ "type": "string", "const": kind });
        tool_schema(props, required)
    };
    json!({ "type": "array", "minItems": 1, "maxItems": MAX_OPS,
        "description": "Atomic op batch (all-or-nothing, max 100 ops)",
        "items": { "anyOf": [
            one("place", json!({ "page": page, "frame": frame,
                "photo": prop_string("Photo id pN"),
                "smart": prop_bool("Smart-crop on place (default true unless pan/zoom given)"),
                "pan_x": pan("Pan x in [-1,1]"), "pan_y": pan("Pan y in [-1,1]"),
                "zoom": zoom }), &["op", "frame", "photo"]),
            one("swap", json!({ "page": page, "a": frame, "b": frame }), &["op", "a", "b"]),
            one("crop", json!({ "page": page, "frame": frame,
                "pan_x": pan("Absolute pan x in [-1,1]"), "pan_y": pan("Absolute pan y in [-1,1]"),
                "zoom": zoom, "pan": pair, "pan_delta": pair,
                "zoom_mult": { "type": "number", "exclusiveMinimum": 0, "maximum": 8 },
                "set": tool_schema(json!({ "pan": pair, "zoom": zoom }), &[]) }),
                &["op", "frame"]),
            one("clear", json!({ "page": page, "frame": frame }), &["op", "frame"]),
            one("layout", json!({ "page": page,
                "template": prop_string("Template id from folio_layouts") }), &["op", "template"]),
            one("auto", json!({ "page": page,
                "mode": { "type": "string", "enum": ["smart", "bsp", "harmonious"] },
                "count": prop_int("Frame count", 1, 20),
                "seed": { "type": "integer", "description": "Layout seed" } }), &["op"]),
            one("split", json!({ "page": page, "frame": frame,
                "dir": { "type": "string", "enum": ["h", "v"] } }), &["op", "frame"]),
            one("merge", json!({ "page": page, "a": frame, "b": frame }), &["op", "a", "b"]),
            one("page_add", json!({ "page": page,
                "template": prop_string("Template id from folio_layouts"),
                "name": prop_string("New page name") }), &["op"]),
            one("page_setup", json!({ "page": page,
                "scope": { "type": "string", "enum": ["project","page","apply_all","reset"],
                    "description": "project=default for inheriting pages; page=override; apply_all=clear overrides (locked keep); reset=page inherits" },
                "set": tool_schema(json!({
                    "id": prop_string("Format id"), "name": prop_string("Format name"),
                    "widthMm": { "type": "number", "minimum": 10, "maximum": 2000 },
                    "heightMm": { "type": "number", "minimum": 10, "maximum": 2000 },
                    "dpi": { "type": "number", "minimum": 50, "maximum": 1200 },
                    "backgroundColor": { "type": "string", "pattern": "^#[0-9a-fA-F]{6}$" },
                    "gutterMm": { "type": "number", "minimum": 0, "maximum": 100 },
                    "outerMarginMm": { "type": "number", "minimum": 0, "maximum": 100 },
                    "linkMargins": prop_bool("Link gutter and outer margin"),
                }), &[]) }), &["op", "scope"]),
        ] } })
}
fn mcp_tools() -> Value {
    let project = prop_string("Project .folio.json path; omit when Folio is open live");
    let headless = prop_bool("Force headless file mode (file access is the permission boundary)");
    let live = prop_bool("Force the live Folio window (mutating verbs need Allow Agent Edits)");
    let out = prop_string("Output image path (required; never defaults into cwd)");
    let inline = prop_bool("Return image inline as base64 (capped at 8 MiB) instead of only a path");
    let width = prop_int("Render width px (bounded before allocation)", 16, MAX_RENDER_WIDTH as i64);
    let filter_props = |max_limit: i64| json!({
        "date_from": { "type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}$", "description": "Capture date >= YYYY-MM-DD" },
        "date_to": { "type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}$", "description": "Capture date <= YYYY-MM-DD" },
        "month": { "type": "string", "pattern": "^(\\d{4}-\\d{2}|\\d{2})$", "description": "YYYY-MM or MM" },
        "min_rating": prop_int("Minimum star rating", 0, 5),
        "orientation": { "type": "string", "enum": ["landscape", "portrait", "square"] },
        "unused_only": prop_bool("Only photos not placed anywhere (needs project)"),
        "limit": prop_int("Page size; paginate with offset", 1, max_limit),
        "offset": prop_int("Pagination offset", 0, 1_000_000),
    });
    let merge = |mut base: Value, extra: Value| {
        for (k, v) in extra.as_object().unwrap() { base[k] = v.clone(); }
        base
    };
    let output = json!({ "type": "object", "additionalProperties": true,
        "description": "Structured result; also returned as JSON text content. Errors carry {code, error}." });
    let tool = |name: &str, desc: &str, schema: Value, ann: Value| json!({
        "name": name, "description": desc, "inputSchema": schema,
        "outputSchema": output, "annotations": ann });
    json!([
        tool("folio_state",
            "Compact project state: pages pgN, frames fN (page-scoped), photos pN, locks, live selection, normalized pan [-1,1]/zoom>=1, slack, smart reason, QA warnings, revision. Pages paginated (max 100/response, pages_total given). Omit project when Folio is open live.",
            tool_schema(json!({ "project": project, "headless": headless, "live": live,
                "page_offset": prop_int("First page index", 0, 1_000_000),
                "page_limit": prop_int("Pages per response", 1, MAX_STATE_PAGES as i64) }), &[]),
            annotations(true, false, true)),
        tool("folio_photos",
            "Filtered candidate photos (server-side filters). Pass dir and/or project; project-only lists the library with stable pN ids. Fields map to project PhotoItem as file=filename, date=captureDate (YYYY-MM-DD), ar=aspectRatio, w/h=width/height. Paginate with limit (default 100, max 500) + offset; response carries total.",
            tool_schema(merge(filter_props(MAX_PHOTOS_LIMIT as i64), json!({
                "dir": prop_string("Folder to scan for candidates"),
                "recursive": prop_bool("Scan folder recursively (default true)"),
                "project": project,
                "headless": headless, "live": live })), &[]),
            annotations(true, false, true)),
        tool("folio_contact",
            "Labelled contact sheet image (<=1024px wide, max 48 photos) of filtered candidates — view it to choose photos. Returns a file path (inline:true for capped base64 image content).",
            tool_schema(merge(filter_props(MAX_CONTACT_LIMIT as i64), json!({
                "dir": prop_string("Folder to scan for candidates"),
                "recursive": prop_bool("Scan folder recursively (default true)"),
                "project": project,
                "out": out, "inline": inline, "headless": headless, "live": live })), &["out"]),
            annotations(false, false, true)),
        tool("folio_look",
            "Render a page with fN/pN/lock overlay, or one frame (frame:\"f3\") with dimmed uncropped overflow. View it to judge positioning/crops. Returns a file path (inline:true for capped base64). Width bounded to 4096px.",
            tool_schema(json!({ "project": project, "headless": headless, "live": live,
                "page": prop_string("Page id pgN"), "frame": prop_string("Frame id fN for overflow view"),
                "out": out, "inline": inline, "width": width }), &["out"]),
            annotations(false, false, true)),
        tool("folio_edit",
            "Atomic batch of ops (max 100): place, swap, crop, clear, layout, auto, split, merge, page_add, page_setup. Optional page per op. base_rev from state is optional but strongly recommended (CONFLICT + fresh state on mismatch; omitting it edits unconditionally). Locked frames/pages refuse. look:true renders after (out defaults to look.jpg only in that case). Live edits need Allow Agent Edits; headless file access is the permission boundary.",
            tool_schema(json!({ "project": project, "headless": headless, "live": live,
                "ops": op_schemas(),
                "look": prop_bool("Render the page after editing"),
                "page": prop_string("Page id pgN to render"),
                "out": prop_string("Render output path when look is true"),
                "base_rev": prop_string("Optimistic concurrency revision from state"),
                "expect_revision": prop_string("Alias for base_rev"),
                "inline": inline }), &["ops"]),
            annotations(false, true, false)),
        tool("folio_export",
            "Clean render (all pages unless page given), path-only — never inlined. Width bounded to 4096px; GUI export is the full-resolution print path.",
            tool_schema(json!({ "project": project, "headless": headless, "live": live,
                "page": prop_string("Page id pgN"), "out": out, "width": width }), &["out"]),
            annotations(false, false, true)),
        tool("folio_undo",
            "Undo the last headless edit batch (snapshot restore) or live agent batch.",
            tool_schema(json!({ "project": project, "headless": headless, "live": live }), &[]),
            annotations(false, true, false)),
        tool("folio_layouts",
            "Layout template ids + frame counts and auto modes, for layout{template} / page_add{template} ops.",
            tool_schema(json!({}), &[]),
            annotations(true, false, true)),
        tool("folio_guide",
            "The condensed agent manual (~120 words).",
            tool_schema(json!({}), &[]),
            annotations(true, false, true)),
    ])
}
fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(TABLE[(b[0] >> 2) as usize] as char);
        out.push(TABLE[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}
pub fn run_mcp_with(inline_default: bool) -> i32 {
    let stdin = std::io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let mut stdout = std::io::stdout();
    let reply = |stdout: &mut std::io::Stdout, value: Value| {
        let _ = writeln!(stdout, "{value}");
        let _ = stdout.flush();
    };
    loop {
        // Bounded byte read: one message can never exhaust memory, and
        // invalid UTF-8 / a split multibyte sequence is reported as a
        // JSON-RPC parse error instead of killing the transport loop.
        let mut raw: Vec<u8> = Vec::new();
        let n = match reader.by_ref().take(MAX_MCP_LINE_BYTES + 1).read_until(b'\n', &mut raw) {
            Ok(0) => break, // EOF: exit promptly, per stdio transport rules
            Ok(n) => n,
            Err(_) => break,
        };
        if n as u64 > MAX_MCP_LINE_BYTES && !raw.ends_with(b"\n") {
            // Drain the rest of the oversized line without buffering it.
            loop {
                let (newline, len) = match reader.fill_buf() {
                    Ok(bytes) if bytes.is_empty() => break,
                    Ok(bytes) => (bytes.iter().position(|&b| b == b'\n'), bytes.len()),
                    Err(_) => break,
                };
                if let Some(pos) = newline {
                    reader.consume(pos + 1);
                    break;
                }
                reader.consume(len);
            }
            reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": Value::Null,
                "error": { "code": -32600,
                    "message": format!("message exceeds {MAX_MCP_LINE_BYTES} bytes") } }));
            continue;
        }
        if raw.iter().all(|b| b.is_ascii_whitespace()) { continue; }
        let line = match std::str::from_utf8(&raw) {
            Ok(s) => s.trim(),
            Err(e) => {
                reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": Value::Null,
                    "error": { "code": -32700,
                        "message": format!("parse error: invalid UTF-8 ({e})") } }));
                continue;
            }
        };
        if line.is_empty() { continue; }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": Value::Null,
                    "error": { "code": -32700, "message": format!("parse error: {e}") } }));
                continue;
            }
        };
        if msg.is_array() {
            // JSON-RPC batching was removed from MCP (2025-06-18).
            reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": Value::Null,
                "error": { "code": -32600,
                    "message": "batch requests are not supported; send one message per line" } }));
            continue;
        }
        let id = msg.get("id").cloned();
        let is_notification = id.is_none();
        let method = s(&msg, "method");
        if method.is_empty() || msg.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0") {
            reply(&mut stdout, json!({ "jsonrpc": "2.0",
                "id": id.unwrap_or(Value::Null),
                "error": { "code": -32600, "message": "invalid request: expected JSON-RPC 2.0 with a method" } }));
            continue;
        }
        // JSON-RPC notifications never receive a response (and a
        // notification-shaped tools/call must not execute side effects).
        if is_notification { continue; }
        match method.as_str() {
            "initialize" => {
                // Negotiate: echo the client's version only if supported,
                // otherwise answer with our latest supported version.
                let requested = msg["params"].get("protocolVersion")
                    .and_then(|v| v.as_str()).unwrap_or("");
                let version = if MCP_SUPPORTED_VERSIONS.contains(&requested) {
                    requested
                } else { MCP_SUPPORTED_VERSIONS[0] };
                reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id, "result": {
                    "protocolVersion": version, "capabilities": { "tools": {} },
                    "serverInfo": { "name": "folio", "version": "0.2" },
                    "instructions": INSTRUCTIONS } }));
            }
            "ping" => reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
            "tools/list" => reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id,
                "result": { "tools": mcp_tools() } })),
            "tools/call" => {
                let name = s(&msg["params"], "name");
                let verb = name.strip_prefix("folio_").unwrap_or("").to_string();
                if !matches!(verb.as_str(),
                    "state"|"photos"|"contact"|"look"|"edit"|"export"|"undo"|"layouts"|"guide") {
                    reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id,
                        "error": { "code": -32602, "message": format!("unknown tool {name}") } }));
                    continue;
                }
                let mut args = match msg["params"].get("arguments") {
                    None => json!({}),
                    Some(v) if v.is_object() => v.clone(),
                    Some(_) => {
                        reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id,
                            "error": { "code": -32602,
                                "message": "tools/call arguments must be an object" } }));
                        continue;
                    }
                };
                let inline = args.get("inline").and_then(|v| v.as_bool()).unwrap_or(inline_default);
                if verb == "edit" && args.get("look").and_then(|v| v.as_bool()).unwrap_or(false)
                    && arg_str(&args, "out").is_none() {
                    args["out"] = json!("look.jpg");
                }
                let result = if verb == "guide" {
                    validate_args("guide", &args).map(|_| json!({ "guide": INSTRUCTIONS }))
                } else {
                    dispatch(&verb, &args)
                };
                match result {
                    Ok(mut value) => {
                        let mut content = vec![json!({ "type": "text", "text": value.to_string() })];
                        if inline && verb != "export" {
                            let path = value.get("out").and_then(|v| v.as_str())
                                .or_else(|| value["render"].get("out").and_then(|v| v.as_str()))
                                .map(|p| p.to_string());
                            if let Some(path) = path {
                                match std::fs::metadata(&path) {
                                    Ok(md) if md.len() <= MAX_INLINE_BYTES => {
                                        if let Ok(bytes) = std::fs::read(&path) {
                                            let mime = if path.to_lowercase().ends_with(".png") {
                                                "image/png" } else { "image/jpeg" };
                                            content.push(json!({ "type": "image",
                                                "data": base64_encode(&bytes), "mimeType": mime }));
                                        }
                                    }
                                    Ok(md) => {
                                        value["inline_skipped"] = json!(format!(
                                            "image is {} bytes, over the {MAX_INLINE_BYTES}-byte inline cap; read the file at out instead", md.len()));
                                        content[0]["text"] = json!(value.to_string());
                                    }
                                    Err(_) => {}
                                }
                            }
                        } else if inline && verb == "export" {
                            value["inline_skipped"] = json!(
                                "export is path-only; read the file at out instead");
                            content[0]["text"] = json!(value.to_string());
                        }
                        reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id,
                            "result": { "content": content, "structuredContent": value } }));
                    }
                    Err(e) => {
                        let payload = error_payload(&e);
                        reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id,
                            "result": { "content": [{ "type": "text", "text": payload.to_string() }],
                                "structuredContent": payload, "isError": true } }));
                    }
                }
            }
            _ => {
                reply(&mut stdout, json!({ "jsonrpc": "2.0", "id": id,
                    "error": { "code": -32601, "message": format!("unknown method {method}") } }));
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    fn demo_project() -> Value {
        json!({ "version": 1, "title": "T",
            "pages": [{ "id": "pg-a", "name": "Page 1", "document": {
                "version": 1, "title": "T",
                "canvas": { "id": "c", "name": "A4L", "widthMm": 297, "heightMm": 210, "dpi": 300,
                    "backgroundColor": "#ffffff", "gutterMm": 4, "outerMarginMm": 10, "linkMargins": true },
                "frames": [
                    { "id": "fr1", "x": 0.04, "y": 0.05, "w": 0.28, "h": 0.42, "zIndex": 1,
                        "cornerRadiusMm": 0, "aspectLock": "free",
                        "image": { "photoId": "photo-1", "panX": 0, "panY": 0, "zoom": 1,
                            "rotation90": 0, "fineRotationDeg": 0, "coverLock": true } },
                    { "id": "fr2", "x": 0.36, "y": 0.05, "w": 0.28, "h": 0.42, "zIndex": 2,
                        "cornerRadiusMm": 0, "aspectLock": "free", "locked": true,
                        "image": { "photoId": "photo-2", "panX": 0, "panY": 0, "zoom": 1,
                            "rotation90": 0, "fineRotationDeg": 0, "coverLock": true } },
                ], "layoutSeed": 1 } }],
            "activePageId": "pg-a",
            "photoRefs": [
                { "id": "photo-1", "filename": "a.jpg", "absolutePath": "/nonexistent/a.jpg",
                    "width": 1600, "height": 1000, "captureDate": "2026-08-01", "rating": 5 },
                { "id": "photo-2", "filename": "b.jpg", "absolutePath": "/nonexistent/b.jpg",
                    "width": 900, "height": 1400, "captureDate": "2026-08-02", "rating": 3 },
            ] })
    }
    #[test]
    fn ids_stable_and_locks_enforced() {
        let mut j = demo_project();
        ensure_ids(&mut j);
        assert_eq!(j["pages"][0]["agentId"], "pg1");
        assert_eq!(j["pages"][0]["document"]["frames"][1]["agentId"], "f2");
        assert_eq!(j["photoRefs"][0]["agentId"], "p1");
        let err = edit_project(&mut j.clone(), &[json!({ "op": "crop", "frame": "f2", "pan_x": 0 })])
            .unwrap_err();
        assert!(err.contains("cannot edit pg1/f2: frame is locked"), "{err}");
        let err = edit_project(&mut j.clone(), &[json!({ "op": "layout", "template": "grid-2x2" })])
            .unwrap_err();
        assert!(err.contains("locked"), "{err}");
    }
    #[test]
    fn normalized_crop_and_revision() {
        let mut j = demo_project();
        ensure_ids(&mut j);
        let rev1 = revision_of(&j);
        edit_project(&mut j, &[json!({ "op": "crop", "frame": "f1", "pan_x": 1, "zoom": 0.5 })]).unwrap();
        let state = state_of(&j, Value::Null, 150.0);
        assert_eq!(state["pages"][0]["frames"][0]["pan"], json!([1.0, 0.0]));
        assert_eq!(state["pages"][0]["frames"][0]["zoom"], json!(1.0));
        assert!(state["pages"][0]["frames"][0]["slack"][0].as_f64().unwrap() > 0.0);
        assert_ne!(rev1, revision_of(&j));
        assert!(j["pages"][0]["document"]["frames"][0]["image"]["panX"].as_f64().unwrap() < 0.0);
    }
    #[test]
    fn filters_and_atomic_batch() {
        let mut j = demo_project();
        ensure_ids(&mut j);
        let (list, _) = candidate_photos(None, Some(&j), true).unwrap();
        let (page, total, _, _) = filter_photos(list,
            &json!({ "month": "2026-08", "min_rating": 4 }), Some(&j), 100).unwrap();
        assert_eq!(total, 1);
        assert_eq!(page[0]["id"], "p1");
        // Batch with a failing second op leaves the clone's caller copy
        // untouched when applied via headless_verb's clone discipline.
        let before = j.clone();
        let mut work = j.clone();
        assert!(edit_project(&mut work, &[
            json!({ "op": "clear", "frame": "f1" }),
            json!({ "op": "place", "frame": "f1", "photo": "p99" }),
        ]).is_err());
        assert_eq!(j, before);
    }
    #[test]
    fn live_revision_mismatch_class_regression() {
        // Regression: ensure_ids mutates the snapshot (agentIds/agentId),
        // so revision_of(snapshot) != frontend agentRevision(). Live
        // edits must use the frontend revision, and the conflict error
        // must show the frontend's actual current, never the same rev
        // on both sides.
        let mut snapshot = demo_project();
        let frontend_rev = revision_of(&snapshot);
        ensure_ids(&mut snapshot);
        assert_ne!(frontend_rev, revision_of(&snapshot),
            "ensure_ids mutation is the mismatch class");
        let err = conflict_error_current(&snapshot, &frontend_rev, "rfrontendcurrent",
            Value::Null, 150.0, true);
        assert!(err.contains("rfrontendcurrent"), "{err}");
        assert!(err.contains("internal live-sync mismatch"), "{err}");
        assert!(!err.contains("re-run state and retry"), "{err}");
        let ack = json!({ "error": "revision mismatch", "code": "revision_mismatch",
            "expected": frontend_rev, "current": "rfrontendcurrent" });
        assert_eq!(ack_revision_mismatch(&ack),
            Some((frontend_rev.clone(), "rfrontendcurrent".to_string())));
    }
    #[test]
    fn headless_edit_preserves_stored_record_shape() {
        let dir = std::env::temp_dir().join(format!("folio-stored-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project-abc.json");
        let mut j = demo_project(); ensure_ids(&mut j);
        let record = json!({ "id": "project-abc", "title": "Cal",
            "createdAt": "2026-01-01T00:00:00.000Z", "modifiedAt": "2026-01-01T00:00:00.000Z",
            "state": { "pages": j["pages"], "activePageId": j["activePageId"],
                "photos": j["photoRefs"], "sourceFolders": [], "agentIds": j["agentIds"] } });
        std::fs::write(&path, record.to_string()).unwrap();
        let result = headless_verb("edit", &json!({ "project": path.to_string_lossy(),
            "ops": [{ "op": "page_add", "name": "Extra" }] })).unwrap();
        assert_eq!(result["pages"].as_array().unwrap().len(),
            record["state"]["pages"].as_array().unwrap().len() + 1);
        let written: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["id"], "project-abc");
        assert_eq!(written["createdAt"], "2026-01-01T00:00:00.000Z");
        assert_ne!(written["modifiedAt"], "2026-01-01T00:00:00.000Z");
        assert_eq!(written["lastWriter"], "agent");
        assert!(written.get("pages").is_none(), "must not flatten: {written}");
        assert_eq!(written["state"]["pages"].as_array().unwrap().len(),
            record["state"]["pages"].as_array().unwrap().len() + 1);
        assert!(written["state"]["photos"].is_array());
        // Undo restores the stored shape too.
        headless_verb("undo", &json!({ "project": path.to_string_lossy() })).unwrap();
        let restored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(restored["id"], "project-abc");
        assert_eq!(restored["state"]["pages"].as_array().unwrap().len(),
            record["state"]["pages"].as_array().unwrap().len());
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn mcp_layouts_tool_and_state_shape() {
        let tools = mcp_tools();
        assert!(tools.as_array().unwrap().iter().any(|t| t["name"] == "folio_layouts"));
        assert!(INSTRUCTIONS.contains("Allow Agent Edits"));
        let mut j = demo_project(); ensure_ids(&mut j);
        let state = state_of(&j, Value::Null, 150.0);
        assert!(state["warnings"].is_array());
        let frame = &state["pages"][0]["frames"][0];
        for key in ["locked", "pan", "zoom", "slack", "why"] {
            assert!(frame.get(key).is_some(), "missing {key}");
        }
    }
    #[test]
    fn story_templates_headless_counts_and_bounds() {
        let canvas = json!({ "widthMm": 320.0, "heightMm": 180.0,
            "outerMarginMm": 2.5, "gutterMm": 2.5 });
        let layouts = layouts_value();
        for (id, frames) in ALL_TEMPLATES.iter().filter(|(id, _)| id.starts_with("story-")) {
            let entry = layouts["templates"].as_array().unwrap().iter()
                .find(|t| t["id"] == *id).expect(id);
            assert_eq!(entry["frames"], *frames, "{id}");
            assert_eq!(entry["rust_headless"], true, "{id}");
            let slots = story_slots(id, &canvas).expect(id);
            assert_eq!(slots.len(), *frames, "{id}");
            for (x, y, w, h) in &slots {
                assert!(*x >= 0.0 && *y >= 0.0 && x + w <= 1.001 && y + h <= 1.001, "{id}");
                assert!(*w > 0.02 && *h > 0.02, "{id}");
            }
        }
        assert_eq!(ALL_TEMPLATES.len(), 65);
    }
    #[test]
    fn packed_templates_headless_counts_and_bounds() {
        let canvas = json!({ "widthMm": 320.0, "heightMm": 180.0,
            "outerMarginMm": 2.5, "gutterMm": 2.5 });
        let layouts = layouts_value();
        for (id, frames) in ALL_TEMPLATES.iter().filter(|(id, _)| id.starts_with("packed-")) {
            let entry = layouts["templates"].as_array().unwrap().iter()
                .find(|t| t["id"] == *id).expect(id);
            assert_eq!(entry["frames"], *frames, "{id}");
            assert_eq!(entry["rust_headless"], true, "{id}");
            let slots = packed_slots(id, &canvas).expect(id);
            assert_eq!(slots.len(), *frames, "{id}");
            for (x, y, w, h) in &slots {
                assert!(*x >= 0.0 && *y >= 0.0 && x + w <= 1.001 && y + h <= 1.001, "{id}");
                assert!(*w > 0.02 && *h > 0.02, "{id}");
            }
        }
        assert_eq!(ALL_TEMPLATES.len(), 65);
        assert_eq!(ALL_TEMPLATES.iter().map(|(_, n)| *n).max(), Some(20));
    }
    #[test]
    #[test]
    fn phone169_templates_headless_counts_bounds_ratios() {
        let canvas = json!({ "widthMm": 320.0, "heightMm": 180.0,
            "outerMarginMm": 2.5, "gutterMm": 2.5 });
        let layouts = layouts_value();
        for (id, frames) in ALL_TEMPLATES.iter().filter(|(id, _)| id.starts_with("phone169-")) {
            let entry = layouts["templates"].as_array().unwrap().iter()
                .find(|t| t["id"] == *id).expect(id);
            assert_eq!(entry["frames"], *frames, "{id}");
            assert_eq!(entry["rust_headless"], true, "{id}");
            let slots = phone169_slots(id, &canvas).expect(id);
            assert_eq!(slots.len(), *frames, "{id}");
            let mut phone = 0;
            for (x, y, w, h) in &slots {
                assert!(*x >= 0.0 && *y >= 0.0 && x + w <= 1.001 && y + h <= 1.001, "{id}");
                let ratio = (w * 320.0) / (h * 180.0);
                if (ratio - 4.0/3.0).abs() / (4.0/3.0) <= 0.10
                    || (ratio - 0.75).abs() / 0.75 <= 0.10 { phone += 1; }
            }
            assert!(phone >= frames - 2, "{id}: only {phone}/{frames} phone-ratio");
        }
        assert_eq!(ALL_TEMPLATES.len(), 65);
    }
    #[test]
    fn instructions_about_120_words() {
        let words = INSTRUCTIONS.split_whitespace().count();
        assert!((90..=150).contains(&words), "{words} words");
    }
    #[test]
    fn parse_cli_preserves_base_rev_in_json_object() {
        let argv = vec![
            "edit".to_string(),
            "proj.folio.json".to_string(),
            r#"{"ops":[{"op":"clear","frame":"f1"}],"base_rev":"r123","expect_revision":"r456"}"#.to_string(),
        ];
        let (verb, args) = parse_cli(&argv);
        assert_eq!(verb, "edit");
        assert_eq!(args["base_rev"], "r123");
        assert_eq!(args["expect_revision"], "r456");
        assert_eq!(args["ops"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn parse_cli_integer_flags_pass_strict_validation() {
        let photos: Vec<String> = ["photos", "dir", "--limit", "50", "--offset", "10",
            "--min-rating", "3", "--recursive"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&photos);
        assert_eq!(args["limit"], json!(50));
        assert_eq!(args["offset"], json!(10));
        assert_eq!(args["min_rating"], json!(3));
        assert_eq!(args["recursive"], json!(true));
        assert!(validate_args(&verb, &args).is_ok(), "{args}");

        let state: Vec<String> = ["state", "proj.json", "--page-offset", "2",
            "--page-limit", "5"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&state);
        assert_eq!(args["page_offset"], json!(2));
        assert_eq!(args["page_limit"], json!(5));
        assert!(validate_args(&verb, &args).is_ok(), "{args}");

        let look: Vec<String> = ["look", "proj.json", "--out", "x.jpg", "--width", "800"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&look);
        assert_eq!(args["width"], json!(800));
        assert!(validate_args(&verb, &args).is_ok(), "{args}");

        let bad: Vec<String> = ["photos", "dir", "--limit", "2.5"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&bad);
        assert!(validate_args(&verb, &args).is_err());
    }
    #[test]
    fn mcp_tools_exposes_base_rev_on_edit() {
        let tools = mcp_tools();
        let edit = tools.as_array().unwrap().iter().find(|t| t["name"] == "folio_edit").unwrap();
        assert!(edit["inputSchema"]["properties"].get("base_rev").is_some());
    }
    #[test]
    fn candidate_photos_matches_project_paths_without_leak() {
        let sample_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../sample-photos");
        let scan = scan_folder_impl(sample_dir.to_str().unwrap(), true, &fallback_cache_dir()).unwrap();
        assert!(!scan.photos.is_empty());
        let first = &scan.photos[0];
        let mut j = json!({
            "version": 1, "title": "T", "pages": [], "activePageId": "",
            "photoRefs": [{
                "id": "existing-1", "filename": first.filename, "absolutePath": first.absolute_path,
                "width": first.width, "height": first.height, "captureDate": first.capture_date, "rating": 5
            }]
        });
        ensure_ids(&mut j);
        let (list, scope) = candidate_photos(Some(sample_dir.to_str().unwrap()), Some(&j), true).unwrap();
        assert_eq!(scope, "project+session");
        let matched = list.iter().find(|p| s(p, "path") == first.absolute_path).unwrap();
        assert_eq!(s(matched, "id"), "p1");
        assert_eq!(s(matched, "internalId"), "existing-1");
    }
    #[test]
    fn ensure_ids_repairs_malformed_remembered_photo_ids() {
        let mut j = json!({
            "version": 1, "title": "T", "pages": [], "activePageId": "",
            "agentIds": { "nextPhoto": 1, "byInternalId": { "photos": { "a": "é", "b": "" } } },
            "photoRefs": [
                { "id": "a", "filename": "a.jpg" },
                { "id": "b", "filename": "b.jpg" }
            ]
        });
        ensure_ids(&mut j);
        assert_eq!(s(&j["photoRefs"][0], "agentId"), "p1");
        assert_eq!(s(&j["photoRefs"][1], "agentId"), "p2");
    }
    #[test]
    fn format_page_export_path_handles_dotted_directories() {
        assert_eq!(
            format_page_export_path("/tmp/my.dir/export", "pg1", true),
            "/tmp/my.dir/export-pg1.jpg"
        );
        assert_eq!(
            format_page_export_path("/tmp/my.dir/export.png", "pg2", true),
            "/tmp/my.dir/export-pg2.png"
        );
        assert_eq!(
            format_page_export_path("/tmp/my.dir/export", "pg1", false),
            "/tmp/my.dir/export"
        );
    }
    #[test]
    fn visible_window_accounts_for_rotation() {
        let canvas = json!({ "widthMm": 200.0, "heightMm": 100.0 });
        let frame = json!({ "w": 0.5, "h": 1.0, "image": { "zoom": 1.0, "panX": 0.0, "panY": 0.0, "rotation90": 90.0, "fineRotationDeg": 0.0 } });
        let photo = json!({ "width": 2000.0, "height": 1000.0 });
        let (_, _, ww, wh) = visible_window(&frame, &canvas, &photo);
        // Rotated 90 deg inside a square frame: width axis spans 1000px vs 2000px photo width -> ww=0.5, wh=1.0
        assert!((ww - 0.5).abs() < 0.02, "ww={ww}");
        assert!((wh - 1.0).abs() < 0.02, "wh={wh}");
    }

    #[test]
    fn validation_rejects_bogus_and_unbounded_args() {
        // Unknown keys, wrong types, missing required, unbounded sizes.
        for (verb, args) in [
            ("state", json!({ "bogus": 1 })),
            ("look", json!({ "out": "x.jpg", "width": 100000 })),
            ("look", json!({ "width": 800 })),
            ("export", json!({ "out": "x.jpg", "inline": true })),
            ("export", json!({ "out": "x.jpg", "width": 4097 })),
            ("photos", json!({ "limit": 100000 })),
            ("photos", json!({ "limit": -5 })),
            ("photos", json!({ "limit": 2.5 })),
            ("photos", json!({ "limit": "2" })),
            ("contact", json!({ "out": "x.jpg", "limit": 49 })),
            ("photos", json!({ "min_rating": 6 })),
            ("photos", json!({ "orientation": "diagonal" })),
            ("state", json!({ "page_limit": 101 })),
            ("edit", json!({ "ops": [] })),
            ("edit", json!({ "ops": [{ "op": "explode" }] })),
            ("edit", json!({ "ops": [{ "op": "place", "frame": "f1" }] })),
            ("edit", json!({ "ops": [{ "op": "crop", "frame": "f1", "pan_x": 2 }] })),
            ("edit", json!({ "ops": [{ "op": "crop", "frame": "f1", "set": { "pan": [3, 0] } }] })),
            ("edit", json!({ "ops": [{ "op": "crop", "frame": "f1", "set": { "zoom": 0.5 } }] })),
            ("edit", json!({ "ops": [{ "op": "crop", "frame": "f1", "set": { "pan": "x" } }] })),
            ("edit", json!({ "ops": [{ "op": "clear", "frame": "f1", "bogus": 1 }] })),
            ("photos", json!({ "month": "2026-13" })),
            ("photos", json!({ "month": "2026-00" })),
            ("photos", json!({ "month": "13" })),
            ("photos", json!({ "date_from": "2026-02-30" })),
            ("photos", json!({ "date_to": "2026-13-01" })),
            ("guide", json!({ "project": "x" })),
            ("state", json!({ "headless": true, "live": true })),
        ] {
            let e = validate_args(verb, &args).unwrap_err();
            assert_eq!(error_payload(&e)["code"], "invalid_argument", "{verb} {args}");
        }
        let many: Vec<Value> = (0..101).map(|_| json!({ "op": "page_add" })).collect();
        assert!(validate_args("edit", &json!({ "ops": many })).is_err());
        // Valid calls pass, incl. documented headless/live/width.
        for (verb, args) in [
            ("state", json!({ "project": "p.json", "page_offset": 100, "page_limit": 50 })),
            ("look", json!({ "out": "x.jpg", "width": 4096, "headless": true })),
            ("export", json!({ "out": "x.jpg", "width": 4096 })),
            ("photos", json!({ "limit": 10, "month": "02", "recursive": false })),
            ("contact", json!({ "out": "x.jpg", "limit": 48 })),
            ("edit", json!({ "ops": [{ "op": "place", "frame": "f1", "photo": "p1" }] })),
            ("edit", json!({ "ops": [{ "op": "crop", "frame": "f1",
                "set": { "pan": [0, 0], "zoom": 2 } }] })),
            ("guide", json!({})),
        ] {
            assert!(validate_args(verb, &args).is_ok(), "{verb} {args}");
        }
    }
    #[test]
    fn render_width_bounded_before_allocation() {
        let canvas = json!({ "widthMm": 297, "heightMm": 210 });
        assert!(checked_render_width(4096, &canvas).is_ok());
        assert!(checked_render_width(100000, &canvas).is_err());
        assert!(checked_render_width(0, &canvas).is_err());
        // Extreme aspect: height/pixel bound catches it too.
        let tall = json!({ "widthMm": 10, "heightMm": 1000 });
        assert!(checked_render_width(4096, &tall).is_err());
        let mut j = demo_project(); ensure_ids(&mut j);
        let pg = j["pages"][0].clone();
        assert!(render_page(&j, &pg, "/tmp/never.jpg", true, 100000).is_err());
    }
    #[test]
    fn mcp_schemas_strict_with_annotations() {
        let tools = mcp_tools();
        for tool in tools.as_array().unwrap() {
            let schema = &tool["inputSchema"];
            assert_eq!(schema["additionalProperties"], false, "{}", tool["name"]);
            assert!(tool["annotations"]["readOnlyHint"].is_boolean(), "{}", tool["name"]);
            assert!(tool["outputSchema"].is_object(), "{}", tool["name"]);
        }
        let edit = tools.as_array().unwrap().iter()
            .find(|t| t["name"] == "folio_edit").unwrap();
        assert_eq!(edit["annotations"]["destructiveHint"], true);
        assert_eq!(edit["inputSchema"]["properties"]["ops"]["maxItems"], MAX_OPS);
        assert!(edit["inputSchema"]["properties"]["ops"]["items"]["anyOf"].is_array());
        let look = tools.as_array().unwrap().iter()
            .find(|t| t["name"] == "folio_look").unwrap();
        assert_eq!(look["inputSchema"]["properties"]["width"]["maximum"], MAX_RENDER_WIDTH);
        assert_eq!(look["inputSchema"]["properties"]["width"]["type"], "integer");
        let export = tools.as_array().unwrap().iter()
            .find(|t| t["name"] == "folio_export").unwrap();
        assert!(export["inputSchema"]["properties"].get("inline").is_none());
    }
    #[test]
    fn state_pagination_bounds_many_pages() {
        let mut j = demo_project();
        let page = j["pages"][0].clone();
        j["pages"] = json!((0..501).map(|_| page.clone()).collect::<Vec<_>>());
        ensure_ids(&mut j);
        let state = state_of(&j, Value::Null, 150.0);
        assert_eq!(state["pages"].as_array().unwrap().len(), MAX_STATE_PAGES);
        assert_eq!(state["pages_total"], 501);
        let tail = state_of_range(&j, Value::Null, 150.0, 500, 100);
        assert_eq!(tail["pages"].as_array().unwrap().len(), 1);
        assert_eq!(tail["page_offset"], 500);
    }
    #[test]
    fn error_payload_always_has_code() {
        assert_eq!(error_payload(&invalid("nope"))["code"], "invalid_argument");
        assert_eq!(error_payload("unknown photo p99")["code"], "not_found");
        assert_eq!(error_payload("frame f1 is locked")["code"], "locked");
        assert_eq!(error_payload(&agent_error("permission_denied", "off"))["code"],
            "permission_denied");
    }
    #[test]
    fn parse_cli_boolean_flags() {
        let off_eq: Vec<String> = ["photos", "dir", "--recursive=false"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&off_eq);
        assert_eq!(args["recursive"], json!(false));
        assert!(validate_args(&verb, &args).is_ok(), "{args}");

        let off_no: Vec<String> = ["photos", "dir", "--no-recursive"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&off_no);
        assert_eq!(args["recursive"], json!(false));
        assert!(validate_args(&verb, &args).is_ok(), "{args}");

        let on_eq: Vec<String> = ["photos", "dir", "--recursive=1"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&on_eq);
        assert_eq!(args["recursive"], json!(true));
        assert!(validate_args(&verb, &args).is_ok(), "{args}");

        let bad: Vec<String> = ["photos", "dir", "--recursive=maybe"]
            .iter().map(|s| s.to_string()).collect();
        let (verb, args) = parse_cli(&bad);
        assert!(validate_args(&verb, &args).is_err(), "{args}");
    }
    #[test]
    fn page_setup_inheritance_and_locked() {
        let mut j = demo_project();
        let mut cover = j["pages"][0].clone();
        cover["id"] = json!("page-cover");
        cover["document"]["canvas"]["outerMarginMm"] = json!(0);
        cover["document"]["canvas"]["gutterMm"] = json!(0);
        let mut locked = j["pages"][0].clone();
        locked["id"] = json!("page-locked");
        locked["locked"] = json!(true);
        j["pages"].as_array_mut().unwrap().push(cover);
        j["pages"].as_array_mut().unwrap().push(locked);
        edit_project(&mut j, &[json!({"op":"page_setup","scope":"project","set":{"dpi":600,"gutterMm":5}})]).unwrap();
        assert_eq!(j["pageSetup"]["dpi"], 600);
        assert_eq!(j["pages"][0]["document"]["canvas"]["gutterMm"], 5);
        assert_eq!(j["pages"][1]["document"]["canvas"]["outerMarginMm"], 0);
        assert_eq!(j["pages"][1]["document"]["canvas"]["dpi"], 600);
        assert_eq!(j["pages"][2]["document"]["canvas"]["dpi"], 300);
        edit_project(&mut j, &[json!({"op":"page_setup","scope":"apply_all"})]).unwrap();
        assert!(j["pages"][1]["pageSetupOverride"].is_null());
        assert_eq!(j["pages"][1]["document"]["canvas"]["outerMarginMm"], 5);
        // custom change on top after apply_all works; locked unchanged
        edit_project(&mut j, &[json!({"op":"page_setup","scope":"page","page":"pg2","set":{"gutterMm":0}})]).unwrap();
        assert_eq!(j["pages"][1]["document"]["canvas"]["gutterMm"], 0);
        assert_eq!(j["pages"][2]["document"]["canvas"]["dpi"], 300);
        assert!(validate_op(&json!({"op":"page_setup","scope":"project","set":{"widthMm":1}}), 0).is_err());
    }
    #[test]
    fn page_setup_gutter_reflows_placed_frames_locked_unchanged() {
        // Two placed frames, no template (smart-compose shape), 320x180,
        // margin 8, gutter 4. Gutter -> 16 must move/shrink frames.
        let mut j = demo_project();
        let canvas = json!({"id":"c","name":"x","widthMm":320,"heightMm":180,"dpi":300,
            "backgroundColor":"#222","gutterMm":4,"outerMarginMm":8,"linkMargins":true});
        let mx = 8.0/320.0; let gx = 4.0/320.0; let w = (1.0-2.0*mx-gx)/2.0;
        let frames = json!([
            {"id":"f1","x":mx,"y":8.0/180.0,"w":w,"h":1.0-16.0/180.0,"zIndex":1,
             "image":{"photoId":"ph1","panX":0.1,"panY":0,"zoom":1.4}},
            {"id":"f2","x":mx+w+gx,"y":8.0/180.0,"w":w,"h":1.0-16.0/180.0,"zIndex":2,
             "image":{"photoId":"ph2","panX":0,"panY":0,"zoom":1}}]);
        j["pages"][0]["document"]["canvas"] = canvas.clone();
        j["pages"][0]["document"]["frames"] = frames.clone();
        j["pages"][0]["document"]["activeTemplateId"] = Value::Null;
        let mut locked = j["pages"][0].clone();
        locked["id"] = json!("page-locked"); locked["locked"] = json!(true);
        j["pages"].as_array_mut().unwrap().push(locked);
        j["pageSetup"] = canvas;
        edit_project(&mut j, &[json!({"op":"page_setup","scope":"project","set":{"gutterMm":16}})]).unwrap();
        let fr = &j["pages"][0]["document"]["frames"];
        let gap = f(&fr[1],"x") - (f(&fr[0],"x") + f(&fr[0],"w"));
        assert!((gap - 16.0/320.0).abs() < 0.002, "gap {gap}");
        assert!(f(&fr[0],"w") < w, "frame absorbs wider gutter");
        assert_eq!(fr[0]["image"]["photoId"], "ph1");
        assert_eq!(fr[0]["image"]["panX"], 0.1);
        let lf = &j["pages"][1]["document"]["frames"];
        assert_eq!(f(&lf[0],"w"), f(&frames[0],"w"));
        assert_eq!(j["pages"][1]["document"]["canvas"]["gutterMm"], 4);
    }
}
