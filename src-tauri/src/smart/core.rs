//! Folio smart-crop core (locked spec 2026-12-25), ported from the
//! Phase 0 prototype (~/workspace/tools/folio-smart-prototype).
//! Pure, deterministic, no ML dependencies. Faces (YuNet 640 BGR @0.65)
//! -> one fallback (D-FINE Nano COCO boxes) -> centre crop.
//! Never invented pixels: window always clamped inside the photo.

use serde::{Deserialize, Serialize};

// ---------- types (normalized coords 0..1, x/y top-left) ----------

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct NormalizedBox { pub x: f32, pub y: f32, pub w: f32, pub h: f32 }
impl NormalizedBox {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self { Self { x, y, w, h } }
    pub fn right(&self) -> f32 { self.x + self.w }
    pub fn bottom(&self) -> f32 { self.y + self.h }
    pub fn cx(&self) -> f32 { self.x + self.w / 2.0 }
    pub fn cy(&self) -> f32 { self.y + self.h / 2.0 }
    pub fn area(&self) -> f32 { self.w * self.h }
    pub fn union(&self, o: &Self) -> Self {
        let x = self.x.min(o.x); let y = self.y.min(o.y);
        Self::new(x, y, self.right().max(o.right()) - x, self.bottom().max(o.bottom()) - y)
    }
    pub fn iou(&self, o: &Self) -> f32 {
        let ix = (self.right().min(o.right()) - self.x.max(o.x)).max(0.0);
        let iy = (self.bottom().min(o.bottom()) - self.y.max(o.y)).max(0.0);
        let inter = ix * iy;
        inter / (self.area() + o.area() - inter).max(1e-9)
    }
    fn clamped(&self) -> Self {
        let x = self.x.clamp(0.0, 1.0); let y = self.y.clamp(0.0, 1.0);
        Self::new(x, y, (self.right().clamp(0.0, 1.0) - x).max(0.0),
                  (self.bottom().clamp(0.0, 1.0) - y).max(0.0))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SubjectClass { Subject, Maybe, Background }

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Face {
    pub bbox: NormalizedBox,
    pub eyes: [(f32, f32); 2],
    pub conf: f32,
    /// Some(true)=pinned subject, Some(false)=unpinned, None=algorithm.
    /// Solve-time only; never part of the indexed/cache JSON.
    #[serde(default, skip_serializing)]
    pub pin: Option<bool>,
}
impl Face {
    pub fn new(bbox: NormalizedBox, eyes: [(f32, f32); 2], conf: f32) -> Self {
        Self { bbox, eyes, conf, pin: None }
    }
    /// Head box: YuNet box is chin-to-forehead, excludes hair.
    /// +45% top, +15% bottom, +18% sides (spec §4.5), clamped to photo.
    pub fn head_box(&self) -> NormalizedBox {
        let b = &self.bbox;
        NormalizedBox::new(b.x - 0.18 * b.w, b.y - 0.45 * b.h,
                           b.w * 1.36, b.h * 1.60).clamped()
    }
    pub fn eye_line_y(&self) -> f32 { (self.eyes[0].1 + self.eyes[1].1) / 2.0 }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ObjectBox { pub class: String, pub conf: f32, pub bbox: NormalizedBox }

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub enum ZoomPolicy { FixedOne, Auto { max: f32 } } // Auto: explicit only, <=1.15

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct CropRequest {
    pub image_w: u32, pub image_h: u32,
    pub aspect: f32,          // frame w/h
    pub margin: f32,          // fraction of head height, default 0.10
    pub zoom: ZoomPolicy,
    pub current: Option<NormalizedBox>, // minimal-move stability
}
impl CropRequest {
    pub fn new(image_w: u32, image_h: u32, aspect: f32) -> Self {
        Self { image_w, image_h, aspect, margin: 0.10,
               zoom: ZoomPolicy::FixedOne, current: None }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CropReason { FaceFramed, FaceBestEffort, SubjectBoxFramed, FallbackCentre, Manual }

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CropResult {
    pub window: NormalizedBox,
    pub reason: CropReason,
    pub heads_kept: usize, pub heads_total: usize,
    /// Min margin around subject heads, fraction of head height (None: no faces).
    pub margin_achieved: Option<f32>,
    pub zoom: f32,
}

// ---------- classifier (spec §4.2) ----------

pub const FACE_CONF: f32 = 0.65;
/// Cache floor (round 2): index stores detections below operating
/// thresholds so conf/whitelist/classifier tuning never re-indexes.
/// Operating thresholds apply at solve time (classify/select_fallback).
pub const CACHE_FACE_CONF: f32 = 0.50;
pub const CACHE_OBJECT_CONF: f32 = 0.40;
pub const SIZE_FLOOR: f32 = 0.02; // <2% image height = background, FIRST

pub fn classify(faces: &[Face]) -> Vec<SubjectClass> {
    use SubjectClass::*;
    let mut out = vec![Background; faces.len()];
    // Floor before count shortcut: lone tiny detection never subject.
    let usable: Vec<usize> = (0..faces.len())
        .filter(|&i| faces[i].bbox.h >= SIZE_FLOOR && faces[i].pin != Some(false)
            && (faces[i].conf >= FACE_CONF || faces[i].pin == Some(true)))
        .collect();
    for (i, f) in faces.iter().enumerate() {
        if f.pin == Some(true) { out[i] = Subject; }
    }
    let auto: Vec<usize> = usable.into_iter().filter(|&i| faces[i].pin.is_none()).collect();
    match auto.len() {
        0 => {}
        1 => out[auto[0]] = Subject,
        2 => {
            let (a, b) = (auto[0], auto[1]);
            let (big, small) = if faces[a].bbox.h >= faces[b].bbox.h { (a, b) } else { (b, a) };
            out[big] = Subject;
            // Photobomber guard.
            out[small] = if faces[small].bbox.h / faces[big].bbox.h >= 0.35 { Subject } else { Maybe };
        }
        _ => {
            let largest = auto.iter().map(|&i| faces[i].bbox.h).fold(0.0f32, f32::max);
            for &i in &auto {
                let f = &faces[i];
                let rel = f.bbox.h / largest;
                let dist = ((f.bbox.cx() - 0.5).powi(2) + (f.bbox.cy() - 0.5).powi(2)).sqrt();
                let centrality = 1.0 - dist / std::f32::consts::FRAC_1_SQRT_2;
                let score = 0.60 * rel + 0.25 * centrality + 0.15 * f.conf;
                out[i] = if score >= 0.70 { Subject } else if score >= 0.55 { Maybe } else { Background };
            }
        }
    }
    out
}

// ---------- D-FINE fallback selection (spec §4.3) ----------

pub fn whitelisted(class: &str) -> bool {
    matches!(class,
        "person" | "dog" | "cat" | "bird" | "horse" | "sheep" | "cow"
        | "elephant" | "bear" | "zebra" | "giraffe" | "bicycle"
        | "motorcycle" | "boat" | "cake" | "pizza" | "sandwich"
        | "apple" | "orange" | "banana" | "broccoli" | "carrot"
        | "hot dog" | "donut")
}
fn is_person_or_animal(class: &str) -> bool {
    matches!(class, "person" | "dog" | "cat" | "bird" | "horse" | "sheep"
        | "cow" | "elephant" | "bear" | "zebra" | "giraffe")
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FallbackSubject {
    pub bbox: NormalizedBox,
    pub label: String,
    pub conf: f32,
    /// Turned-person anchor y (full box kept; anchor top+0.20h if h/w>1.2).
    pub anchor_y: Option<f32>,
}

/// Whitelist + conf>=0.5 (boat>=0.6) + IoU dedupe; rel>=0.5 union
/// for person/animals so a second dog/hiker is not bisected.
pub fn select_fallback(objects: &[ObjectBox]) -> Option<FallbackSubject> {
    let mut cands: Vec<&ObjectBox> = objects.iter()
        .filter(|o| whitelisted(&o.class)
            && o.conf >= if o.class == "boat" { 0.6 } else { 0.5 })
        .collect();
    cands.sort_by(|a, b| b.conf.total_cmp(&a.conf));
    let mut kept: Vec<&ObjectBox> = Vec::new();
    for c in cands {
        if kept.iter().all(|k| k.bbox.iou(&c.bbox) < 0.5) { kept.push(c); }
    }
    let top = *kept.first()?;
    let group: Vec<&&ObjectBox> = kept.iter()
        .filter(|o| is_person_or_animal(&o.class)
            && o.bbox.h >= 0.5 * top.bbox.h
            && is_person_or_animal(&top.class))
        .collect();
    let use_boxes: Vec<&&ObjectBox> = if group.len() > 1 { group } else { vec![&top] };
    let mut bbox = use_boxes[0].bbox;
    for o in &use_boxes[1..] { bbox = bbox.union(&o.bbox); }
    let anchor_y = if top.class == "person" && top.bbox.h / top.bbox.w.max(1e-6) > 1.2 {
        Some(bbox.y + 0.20 * bbox.h)
    } else { None };
    Some(FallbackSubject {
        bbox, conf: top.conf, anchor_y,
        label: use_boxes.iter().map(|o| o.class.as_str()).collect::<Vec<_>>().join("+"),
    })
}

// ---------- crop solver (spec §4.5) ----------

struct Target {
    bbox: NormalizedBox,      // head box or subject box
    anchor_y: f32,            // eye line / turned-person anchor / centre
    eyes: Option<[(f32, f32); 2]>,
}

/// z=1 cover window size in pixels for frame aspect.
fn cover_window_px(req: &CropRequest, zoom: f32) -> (f32, f32) {
    let (w, h) = (req.image_w as f32, req.image_h as f32);
    let ww = w.min(h * req.aspect) / zoom;
    (ww, ww / req.aspect)
}

pub fn centre_crop(req: &CropRequest) -> CropResult {
    let (ww, wh) = cover_window_px(req, 1.0);
    let (w, h) = (req.image_w as f32, req.image_h as f32);
    CropResult {
        window: NormalizedBox::new((w - ww) / 2.0 / w, (h - wh) / 2.0 / h, ww / w, wh / h),
        reason: CropReason::FallbackCentre,
        heads_kept: 0, heads_total: 0, margin_achieved: None, zoom: 1.0,
    }
}

/// Lexicographic score: (intact targets, eyes inside, soft score).
/// Intact count dominates absolutely — N clipped faces can never
/// outscore one more intact face, whatever the soft terms do
/// (generalizes the round-1 intact-bonus fix; reviewer catch).
/// Soft: partial-face penalty (15-85% visible or eye cut is worse
/// than cleanly out) > margin > eye-line/centre > maybe > minimal move.
type Score = (i32, i32, f32);
#[allow(clippy::too_many_arguments)]
fn score_at(t: f32, free: (f32, f32), win: (f32, f32), targets: &[Target],
            maybes: &[NormalizedBox], margin: f32, img: (f32, f32),
            current_t: Option<f32>) -> Score {
    let (x, y) = (free.0 * t, free.1 * t);
    let (ww, wh) = win;
    let (mut intact, mut eyes_in, mut s) = (0i32, 0i32, 0.0f32);
    for tg in targets {
        let (bx, by) = (tg.bbox.x * img.0, tg.bbox.y * img.1);
        let (bw, bh) = (tg.bbox.w * img.0, tg.bbox.h * img.1);
        let ix = ((bx + bw).min(x + ww) - bx.max(x)).max(0.0);
        let iy = ((by + bh).min(y + wh) - by.max(y)).max(0.0);
        let frac = (ix * iy) / (bw * bh).max(1e-9);
        if frac >= 0.999999 {
            intact += 1;
        } else if frac > 0.15 {
            // Partially visible (bisected): negative, worst near half.
            // Cleanly out (<=15%) scores ~0, so solver prefers excluding
            // a face entirely over slicing through it.
            let u = (frac - 0.15) / 0.85;
            s -= 2.0 * (std::f32::consts::PI * u.min(1.0)).sin();
        } else {
            s += 0.5 * frac;
        }
        if let Some(eyes) = tg.eyes {
            let inside = eyes.iter()
                .filter(|e| e.0 * img.0 >= x && e.0 * img.0 <= x + ww
                         && e.1 * img.1 >= y && e.1 * img.1 <= y + wh)
                .count();
            eyes_in += inside as i32;
            if inside < 2 && frac > 0.15 { s -= 0.75; } // eye cut
        }
        let m = (bx - x).min(x + ww - bx - bw).min(by - y).min(y + wh - by - bh) / bh.max(1e-9);
        if margin > 0.0 { s += 1.2 * m.min(margin) / margin; }
        if m < 0.0 { s += 2.0 * m; }
        let ax = (bx + bw / 2.0 - x) / ww;
        let ay = (tg.anchor_y * img.1 - y) / wh;
        s -= 0.35 * (ax - 0.5).abs() + 0.25 * (ay - 1.0 / 3.0).abs();
    }
    for mb in maybes {
        let (bx, by) = (mb.x * img.0, mb.y * img.1);
        let (bw, bh) = (mb.w * img.0, mb.h * img.1);
        let ix = ((bx + bw).min(x + ww) - bx.max(x)).max(0.0);
        let iy = ((by + bh).min(y + wh) - by.max(y)).max(0.0);
        s += 0.25 * (ix * iy) / (bw * bh).max(1e-9);
    }
    if let Some(ct) = current_t { s -= 0.05 * (t - ct).abs(); } // minimal move, weakest
    (intact, eyes_in, s)
}

/// Candidate pan positions: every t where score kinks (window edge
/// aligns target edge / margin edge / eye), anchor-centring t,
/// plus midpoints between consecutive criticals (smooth sin/linear
/// segments peak inside). ~O(targets) evaluations vs 241-step scan.
fn candidate_ts(free: (f32, f32), win: (f32, f32), targets: &[Target],
                maybes: &[NormalizedBox], margin: f32, img: (f32, f32)) -> Vec<f32> {
    let mut ts = vec![0.0f32, 0.5, 1.0];
    let horiz = free.0 > 0.0;
    let span = if horiz { free.0 } else { free.1 };
    if span <= 0.0 { return vec![0.5]; }
    let push_px = |pos: f32, ts: &mut Vec<f32>| {
        let t = pos / span;
        if (0.0..=1.0).contains(&t) { ts.push(t); }
    };
    for tg in targets {
        let (bx, by) = (tg.bbox.x * img.0, tg.bbox.y * img.1);
        let (bw, bh) = (tg.bbox.w * img.0, tg.bbox.h * img.1);
        let mg = margin * bh;
        if horiz {
            for p in [bx, bx + bw - win.0, bx - mg, bx + bw + mg - win.0,
                      bx + bw / 2.0 - win.0 / 2.0] { push_px(p, &mut ts); }
            if let Some(eyes) = tg.eyes {
                for e in eyes { push_px(e.0 * img.0, &mut ts); push_px(e.0 * img.0 - win.0, &mut ts); }
            }
        } else {
            for p in [by, by + bh - win.1, by - mg, by + bh + mg - win.1,
                      tg.anchor_y * img.1 - win.1 / 3.0] { push_px(p, &mut ts); }
            if let Some(eyes) = tg.eyes {
                for e in eyes { push_px(e.1 * img.1, &mut ts); push_px(e.1 * img.1 - win.1, &mut ts); }
            }
        }
    }
    for mb in maybes {
        if horiz { push_px(mb.x * img.0, &mut ts); push_px(mb.right() * img.0 - win.0, &mut ts); }
        else { push_px(mb.y * img.1, &mut ts); push_px(mb.bottom() * img.1 - win.1, &mut ts); }
    }
    ts.sort_by(|a, b| a.total_cmp(b));
    ts.dedup_by(|a, b| (*a - *b).abs() < 1e-6);
    let mut out = Vec::with_capacity(ts.len() * 2);
    for w in ts.windows(2) { out.push(w[0]); out.push((w[0] + w[1]) / 2.0); }
    out.push(*ts.last().unwrap());
    out
}

fn solve_pan(req: &CropRequest, targets: &[Target], maybes: &[NormalizedBox],
             zoom: f32, scan_steps: Option<usize>) -> (f32, f32, Score) {
    let img = (req.image_w as f32, req.image_h as f32);
    let win = cover_window_px(req, zoom);
    let free = (img.0 - win.0, img.1 - win.1);
    let current_t = req.current.map(|c| {
        if free.0 > free.1 { (c.x * img.0 / free.0.max(1e-9)).clamp(0.0, 1.0) }
        else { (c.y * img.1 / free.1.max(1e-9)).clamp(0.0, 1.0) }
    });
    let eval = |t: f32| score_at(t, free, win, targets, maybes, req.margin, img, current_t);
    let mut best_t = 0.5f32; let mut best_s: Score = (i32::MIN, i32::MIN, f32::NEG_INFINITY);
    match scan_steps {
        Some(n) => { // unoptimized reference (explorer 241-step scan)
            for i in 0..=n {
                let t = i as f32 / n as f32; let s = eval(t);
                if s > best_s { best_s = s; best_t = t; }
            }
        }
        None => {
            for t in candidate_ts(free, win, targets, maybes, req.margin, img) {
                let s = eval(t);
                if s > best_s { best_s = s; best_t = t; }
            }
            // Local refine: ternary-style shrinking around best.
            let mut step = 0.02f32;
            while step > 1e-5 {
                for t in [best_t - step, best_t + step] {
                    if (0.0..=1.0).contains(&t) {
                        let s = eval(t);
                        if s > best_s { best_s = s; best_t = t; }
                    }
                }
                step *= 0.5;
            }
        }
    }
    (free.0 * best_t, free.1 * best_t, best_s)
}

fn build_result(req: &CropRequest, faces: &[Face], classes: &[SubjectClass],
                win_px: (f32, f32, f32, f32), reason: CropReason, zoom: f32) -> CropResult {
    let img = (req.image_w as f32, req.image_h as f32);
    let window = NormalizedBox::new(win_px.0 / img.0, win_px.1 / img.1,
                                    win_px.2 / img.0, win_px.3 / img.1);
    let subjects: Vec<&Face> = faces.iter().zip(classes)
        .filter(|(_, c)| **c == SubjectClass::Subject).map(|(f, _)| f).collect();
    let kept = subjects.iter().filter(|f| {
        let hb = f.head_box();
        hb.x >= window.x && hb.y >= window.y
            && hb.right() <= window.right() + 1e-6 && hb.bottom() <= window.bottom() + 1e-6
    }).count();
    let margin_achieved = if subjects.is_empty() { None } else {
        Some(subjects.iter().map(|f| {
            let hb = f.head_box();
            let mx = (hb.x - window.x).min(window.right() - hb.right()) * img.0;
            let my = (hb.y - window.y).min(window.bottom() - hb.bottom()) * img.1;
            mx.min(my) / (hb.h * img.1).max(1e-9)
        }).fold(f32::INFINITY, f32::min))
    };
    CropResult { window, reason, heads_kept: kept, heads_total: subjects.len(),
                 margin_achieved, zoom }
}

/// Full pipeline: classify -> faces / D-FINE fallback / centre.
/// `scan_steps=Some(240)` = unoptimized reference for parity bench.
pub fn solve_with(req: &CropRequest, faces: &[Face], objects: &[ObjectBox],
                  scan_steps: Option<usize>) -> CropResult {
    let classes = classify(faces);
    let mut targets: Vec<Target> = Vec::new();
    let mut maybes: Vec<NormalizedBox> = Vec::new();
    for (f, c) in faces.iter().zip(&classes) {
        match c {
            SubjectClass::Subject => targets.push(Target {
                bbox: f.head_box(), anchor_y: f.eye_line_y(), eyes: Some(f.eyes) }),
            SubjectClass::Maybe => maybes.push(f.head_box()),
            SubjectClass::Background => {}
        }
    }
    let mut reason = CropReason::FaceFramed;
    if targets.is_empty() {
        match select_fallback(objects) {
            Some(fb) => {
                reason = CropReason::SubjectBoxFramed;
                targets.push(Target { anchor_y: fb.anchor_y.unwrap_or_else(|| fb.bbox.cy()),
                                      bbox: fb.bbox, eyes: None });
            }
            None => {
                // Hard rule: no signal = centre exactly (explorer bug fix).
                let mut r = centre_crop(req);
                r.heads_total = 0;
                return r;
            }
        }
    }
    // Zoom: z=1 default. Auto only zooms if every target still fits
    // with margin at the smaller window (never trades inclusion).
    let mut zoom = 1.0f32;
    if let ZoomPolicy::Auto { max } = req.zoom {
        let max = max.min(1.15);
        let mut z = max;
        while z > 1.0 {
            let (x, y, _) = solve_pan(req, &targets, &maybes, z, scan_steps);
            let win = cover_window_px(req, z);
            let img = (req.image_w as f32, req.image_h as f32);
            let fits = targets.iter().all(|t| {
                t.bbox.x * img.0 >= x && t.bbox.y * img.1 >= y
                    && t.bbox.right() * img.0 <= x + win.0
                    && t.bbox.bottom() * img.1 <= y + win.1
            });
            if fits { zoom = z; break; }
            z -= 0.05;
        }
    }
    let (x, y, _) = solve_pan(req, &targets, &maybes, zoom, scan_steps);
    let win = cover_window_px(req, zoom);
    let mut result = build_result(req, faces, &classes, (x, y, win.0, win.1), reason, zoom);
    if reason == CropReason::FaceFramed && result.heads_kept < result.heads_total {
        result.reason = CropReason::FaceBestEffort;
    }
    result
}

pub fn solve(req: &CropRequest, faces: &[Face], objects: &[ObjectBox]) -> CropResult {
    solve_with(req, faces, objects, None)
}

/// Index-time cache shape (pipeline_version, pins separate table).
/// Stores RAW detections down to cache floors — faces >=0.50,
/// objects >=0.40 ALL classes (no whitelist) — so operating
/// thresholds/whitelist/classifier can be re-tuned at solve time
/// without re-indexing. `fallback` is a convenience snapshot;
/// solve() recomputes from raw objects.
pub const PIPELINE_VERSION: u32 = 2;
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct IndexedPhoto {
    pub faces: Vec<(Face, SubjectClass)>, // class = snapshot at index time
    pub objects: Vec<ObjectBox>,
    pub fallback: Option<FallbackSubject>,
    pub pipeline_version: u32,
}
pub fn index_photo(faces: Vec<Face>, objects: &[ObjectBox]) -> IndexedPhoto {
    let faces: Vec<Face> = faces.into_iter()
        .filter(|f| f.conf >= CACHE_FACE_CONF || f.pin == Some(true)).collect();
    let objects: Vec<ObjectBox> = objects.iter()
        .filter(|o| o.conf >= CACHE_OBJECT_CONF).cloned().collect();
    let classes = classify(&faces);
    let has_subject = classes.iter().any(|c| *c == SubjectClass::Subject);
    let fallback = if has_subject { None } else { select_fallback(&objects) };
    IndexedPhoto { faces: faces.into_iter().zip(classes).collect(),
                   objects, fallback, pipeline_version: PIPELINE_VERSION }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn face(x: f32, y: f32, w: f32, h: f32, conf: f32) -> Face {
        Face::new(NormalizedBox::new(x, y, w, h),
                  [(x + w * 0.3, y + h * 0.4), (x + w * 0.7, y + h * 0.4)], conf)
    }
    #[test] fn no_signal_is_centre_exactly() {
        let req = CropRequest::new(1280, 1102, 0.75);
        let r = solve(&req, &[], &[]);
        assert_eq!(r.reason, CropReason::FallbackCentre);
        assert_eq!(r.window, centre_crop(&req).window);
        // Low-conf / non-whitelist objects are no signal too.
        let objs = vec![ObjectBox { class: "person".into(), conf: 0.39,
            bbox: NormalizedBox::new(0.1, 0.1, 0.05, 0.1) },
            ObjectBox { class: "train".into(), conf: 0.75,
            bbox: NormalizedBox::new(0.0, 0.2, 0.9, 0.6) }];
        assert_eq!(solve(&req, &[], &objs).window, centre_crop(&req).window);
    }
    #[test] fn lone_tiny_face_never_subject() {
        let faces = vec![face(0.5, 0.5, 0.01, 0.015, 0.99)];
        assert_eq!(classify(&faces), vec![SubjectClass::Background]);
    }
    #[test] fn photobomber_is_maybe() {
        let faces = vec![face(0.3, 0.2, 0.2, 0.3, 0.9), face(0.8, 0.2, 0.05, 0.08, 0.9)];
        let c = classify(&faces);
        assert_eq!(c[0], SubjectClass::Subject);
        assert_eq!(c[1], SubjectClass::Maybe);
        let couple = vec![face(0.2, 0.2, 0.18, 0.3, 0.9), face(0.55, 0.2, 0.17, 0.28, 0.9)];
        assert!(classify(&couple).iter().all(|c| *c == SubjectClass::Subject));
    }
    #[test] fn pin_unpin_wins() {
        let mut f = face(0.5, 0.5, 0.01, 0.015, 0.9); f.pin = Some(true);
        assert_eq!(classify(&[f]), vec![SubjectClass::Subject]);
        let mut g = face(0.3, 0.2, 0.2, 0.3, 0.9); g.pin = Some(false);
        assert_eq!(classify(&[g]), vec![SubjectClass::Background]);
    }
    #[test] fn edge_face_kept_vs_centre() {
        // Face at right edge, landscape -> portrait frame.
        let req = CropRequest::new(1280, 853, 0.75);
        let faces = vec![face(0.78, 0.15, 0.18, 0.4, 0.95)];
        let r = solve(&req, &faces, &[]);
        assert_eq!(r.heads_kept, 1);
        assert!(r.window.right() > 0.95);
        assert!(r.window.x >= 0.0 && r.window.right() <= 1.0 + 1e-6);
    }
    #[test] fn group_not_bisected() {
        // Two faces far apart, narrow frame: keep one intact over two halves.
        let req = CropRequest::new(1600, 900, 0.5625);
        let faces = vec![face(0.05, 0.25, 0.14, 0.35, 0.95),
                         face(0.80, 0.25, 0.14, 0.35, 0.95)];
        let r = solve(&req, &faces, &[]);
        assert_eq!(r.heads_kept, 1);
        assert_eq!(r.reason, CropReason::FaceBestEffort);
    }
    #[test] fn two_dogs_union() {
        let objs = vec![
            ObjectBox { class: "dog".into(), conf: 0.97,
                bbox: NormalizedBox::new(0.05, 0.3, 0.3, 0.5) },
            ObjectBox { class: "dog".into(), conf: 0.9,
                bbox: NormalizedBox::new(0.6, 0.32, 0.28, 0.45) }];
        let fb = select_fallback(&objs).unwrap();
        assert!(fb.bbox.x <= 0.05 && fb.bbox.right() >= 0.88);
        let req = CropRequest::new(1280, 853, 1.0);
        assert_eq!(solve(&req, &[], &objs).reason, CropReason::SubjectBoxFramed);
    }
    #[test] fn turned_person_anchor_full_box() {
        let objs = vec![ObjectBox { class: "person".into(), conf: 0.92,
            bbox: NormalizedBox::new(0.4, 0.1, 0.2, 0.7) }];
        let fb = select_fallback(&objs).unwrap();
        assert_eq!(fb.bbox.h, 0.7); // not shrunk
        assert!((fb.anchor_y.unwrap() - (0.1 + 0.14)).abs() < 1e-6);
    }
    #[test] fn aspect_extremes_inside_photo() {
        let faces = vec![face(0.4, 0.3, 0.2, 0.35, 0.95)];
        for aspect in [0.3f32, 0.5625, 1.0, 1.78, 3.0] {
            let req = CropRequest::new(1280, 960, aspect);
            let r = solve(&req, &faces, &[]);
            assert!(r.window.x >= -1e-6 && r.window.y >= -1e-6);
            assert!(r.window.right() <= 1.0 + 1e-6 && r.window.bottom() <= 1.0 + 1e-6);
            let got = (r.window.w * 1280.0) / (r.window.h * 960.0);
            assert!((got - aspect).abs() < 0.01, "aspect {aspect} got {got}");
        }
    }
    #[test] fn three_clipped_never_beat_intact() {
        // Narrow portrait frame from landscape: window w=0.316 of image.
        // Faces at x .02/.30/.58/.86 (head boxes ~.19 wide): a window
        // can hold 1 intact + clip neighbours, or clip 3 partially.
        // Lexicographic intact count must win over summed partials.
        let req = CropRequest::new(1600, 900, 0.5625);
        let faces: Vec<Face> = [0.02, 0.30, 0.58, 0.86].iter()
            .map(|&x| face(x, 0.25, 0.14, 0.35, 0.95)).collect();
        let r = solve(&req, &faces, &[]);
        assert!(r.heads_kept >= 1, "kept {} window {:?}", r.heads_kept, r.window);
        // And the kept head must be fully inside, not bisected.
        let kept = faces.iter().filter(|f| {
            let hb = f.head_box();
            hb.x >= r.window.x && hb.right() <= r.window.right() + 1e-6
        }).count();
        assert_eq!(kept, r.heads_kept);
    }
    #[test] fn four_faces_two_intact_beats_four_clipped() {
        // Window holds exactly 2 of 4 heads intact; centre position
        // would clip all 4. Solver must pick a 2-intact position.
        let req = CropRequest::new(1600, 900, 1.0); // window w=0.5625
        let faces: Vec<Face> = [0.03, 0.28, 0.53, 0.78].iter()
            .map(|&x| face(x, 0.25, 0.14, 0.35, 0.95)).collect();
        let r = solve(&req, &faces, &[]);
        assert_eq!(r.heads_kept, 2, "window {:?}", r.window);
    }
    #[test] fn cache_below_threshold_solve_time_filtering() {
        // Sub-threshold face stored, but not a subject at solve time;
        // non-whitelist object stored, never selected as fallback.
        let faces = vec![face(0.3, 0.2, 0.2, 0.3, 0.55), face(0.3, 0.2, 0.2, 0.3, 0.45)];
        let objs = vec![
            ObjectBox { class: "train".into(), conf: 0.9,
                bbox: NormalizedBox::new(0.0, 0.2, 0.9, 0.6) },
            ObjectBox { class: "dog".into(), conf: 0.45,
                bbox: NormalizedBox::new(0.1, 0.3, 0.3, 0.5) },
            ObjectBox { class: "cat".into(), conf: 0.35,
                bbox: NormalizedBox::new(0.1, 0.3, 0.3, 0.5) }];
        let idx = index_photo(faces, &objs);
        assert_eq!(idx.faces.len(), 1);          // 0.45 face below cache floor
        assert_eq!(idx.objects.len(), 2);        // train kept, cat 0.35 dropped
        assert_eq!(idx.faces[0].1, SubjectClass::Background); // 0.55 < 0.65 operating
        assert!(idx.fallback.is_none());         // dog 0.45 < 0.5, train not whitelisted
        let req = CropRequest::new(1280, 853, 0.75);
        let raw_faces: Vec<Face> = idx.faces.iter().map(|(f, _)| f.clone()).collect();
        assert_eq!(solve(&req, &raw_faces, &idx.objects).reason,
                   CropReason::FallbackCentre);
    }
    #[test] fn candidate_matches_scan() {
        let cases: Vec<(CropRequest, Vec<Face>)> = vec![
            (CropRequest::new(1280, 853, 0.75), vec![face(0.7, 0.1, 0.2, 0.45, 0.95)]),
            (CropRequest::new(900, 1600, 1.78), vec![face(0.3, 0.6, 0.3, 0.25, 0.9)]),
            (CropRequest::new(1600, 900, 1.0),
             vec![face(0.1, 0.2, 0.12, 0.3, 0.9), face(0.6, 0.25, 0.11, 0.28, 0.9),
                  face(0.85, 0.3, 0.04, 0.09, 0.8)]),
        ];
        for (req, faces) in cases {
            let a = solve_with(&req, &faces, &[], None);
            let b = solve_with(&req, &faces, &[], Some(240));
            assert!((a.window.x - b.window.x).abs() < 0.01
                 && (a.window.y - b.window.y).abs() < 0.01,
                 "candidate {:?} vs scan {:?}", a.window, b.window);
            assert_eq!(a.heads_kept, b.heads_kept, "cand {:?} kept {} scan {:?} kept {}", a.window, a.heads_kept, b.window, b.heads_kept);
        }
    }
}
