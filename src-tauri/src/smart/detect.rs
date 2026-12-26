//! Detector interfaces + pure pre/post-processing (unit-tested, no ORT).
//! The load-dynamic ORT adapters in `super::ort_adapter` plug in
//! behind these traits.

use super::core::{Face, NormalizedBox, ObjectBox};

/// RGB preview pixels (EXIF-oriented, cached preview, not original).
pub struct Preview<'a> { pub rgb: &'a [u8], pub w: u32, pub h: u32 }

pub trait FaceDetector {
    fn detect(&mut self, preview: &Preview) -> Result<Vec<Face>, String>;
}
pub trait ObjectDetector {
    fn detect(&mut self, preview: &Preview) -> Result<Vec<ObjectBox>, String>;
}

// ---- YuNet: 640 letterbox, BGR, pad 114, conf>=0.65 (spec §4.1) ----

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Letterbox { pub scale: f32, pub new_w: u32, pub new_h: u32, pub size: u32 }

pub fn letterbox_geom(w: u32, h: u32, size: u32) -> Letterbox {
    let scale = (size as f32 / w as f32).min(size as f32 / h as f32);
    Letterbox { scale, size,
        new_w: (w as f32 * scale).round() as u32,
        new_h: (h as f32 * scale).round() as u32 }
}

/// Fill planar BGR f32 tensor [3,size,size] from resized RGB rows.
/// `resized_rgb` is new_w*new_h*3 bytes (resize done by image lib).
/// BGR order is load-bearing: RGB input halved recall (spec §9.6).
pub fn yunet_tensor(resized_rgb: &[u8], lb: &Letterbox) -> Vec<f32> {
    let s = lb.size as usize;
    let mut out = vec![114.0f32; 3 * s * s];
    let (b_plane, rest) = out.split_at_mut(s * s);
    let (g_plane, r_plane) = rest.split_at_mut(s * s);
    for y in 0..lb.new_h as usize {
        let src_row = &resized_rgb[y * lb.new_w as usize * 3..(y + 1) * lb.new_w as usize * 3];
        let dst = y * s;
        for (x, px) in src_row.chunks_exact(3).enumerate() {
            b_plane[dst + x] = px[2] as f32;
            g_plane[dst + x] = px[1] as f32;
            r_plane[dst + x] = px[0] as f32;
        }
    }
    out
}

/// Greedy NMS, IoU threshold (YuNet 0.45 in reference pipeline).
pub fn nms_faces(mut faces: Vec<Face>, iou_thresh: f32) -> Vec<Face> {
    faces.sort_by(|a, b| b.conf.total_cmp(&a.conf));
    let mut kept: Vec<Face> = Vec::new();
    for f in faces {
        if kept.iter().all(|k| k.bbox.iou(&f.bbox) < iou_thresh) { kept.push(f); }
    }
    kept
}

// ---- D-FINE Nano: stretch 640x640 RGB /255, logits[300,80]+cxcywh ----

pub const COCO_LABELS: [&str; 80] = [
    "person","bicycle","car","motorcycle","airplane","bus","train","truck",
    "boat","traffic light","fire hydrant","stop sign","parking meter","bench",
    "bird","cat","dog","horse","sheep","cow","elephant","bear","zebra",
    "giraffe","backpack","umbrella","handbag","tie","suitcase","frisbee",
    "skis","snowboard","sports ball","kite","baseball bat","baseball glove",
    "skateboard","surfboard","tennis racket","bottle","wine glass","cup",
    "fork","knife","spoon","bowl","banana","apple","sandwich","orange",
    "broccoli","carrot","hot dog","pizza","donut","cake","chair","couch",
    "potted plant","bed","dining table","toilet","tv","laptop","mouse",
    "remote","keyboard","cell phone","microwave","oven","toaster","sink",
    "refrigerator","book","clock","vase","scissors","teddy bear","hair drier",
    "toothbrush"];

/// Decode D-FINE outputs. Early-exit: only queries whose max logit
/// can reach conf_thresh get sigmoid/argmax over 80 classes.
/// Optimized vs naive: single pass, no per-query allocation.
pub fn dfine_decode(logits: &[f32], boxes_cxcywh: &[f32], conf_thresh: f32) -> Vec<ObjectBox> {
    let logit_thresh = (conf_thresh / (1.0 - conf_thresh)).ln();
    let mut out = Vec::new();
    for q in 0..300 {
        let row = &logits[q * 80..(q + 1) * 80];
        let (mut best_i, mut best_v) = (0usize, f32::NEG_INFINITY);
        for (i, &v) in row.iter().enumerate() {
            if v > best_v { best_v = v; best_i = i; }
        }
        if best_v < logit_thresh { continue; }
        let conf = 1.0 / (1.0 + (-best_v).exp());
        let b = &boxes_cxcywh[q * 4..q * 4 + 4];
        let (cx, cy, w, h) = (b[0], b[1], b[2].min(1.0), b[3].min(1.0));
        out.push(ObjectBox {
            class: COCO_LABELS[best_i].to_string(), conf,
            bbox: NormalizedBox::new((cx - w / 2.0).max(0.0), (cy - h / 2.0).max(0.0), w, h),
        });
    }
    out.sort_by(|a, b| b.conf.total_cmp(&a.conf));
    out
}

/// yunet_tensor into a reused buffer (no allocation after warmup).
pub fn yunet_tensor_into(resized_rgb: &[u8], lb: &Letterbox, out: &mut Vec<f32>) {
    let s = lb.size as usize;
    if out.len() < 3 * s * s { out.resize(3 * s * s, 114.0); }
    out.truncate(3 * s * s);
    out.fill(114.0);
    let (b_plane, rest) = out.split_at_mut(s * s);
    let (g_plane, r_plane) = rest.split_at_mut(s * s);
    for y in 0..lb.new_h as usize {
        let src_row = &resized_rgb[y * lb.new_w as usize * 3..(y + 1) * lb.new_w as usize * 3];
        let dst = y * s;
        for (x, px) in src_row.chunks_exact(3).enumerate() {
            b_plane[dst + x] = px[2] as f32;
            g_plane[dst + x] = px[1] as f32;
            r_plane[dst + x] = px[0] as f32;
        }
    }
}

/// dfine_tensor into a reused buffer.
pub fn dfine_tensor_into(resized_rgb: &[u8], out: &mut Vec<f32>) {
    let n = 640 * 640;
    if out.len() < 3 * n { out.resize(3 * n, 0.0); }
    out.truncate(3 * n);
    let (r_plane, rest) = out.split_at_mut(n);
    let (g_plane, b_plane) = rest.split_at_mut(n);
    for (i, px) in resized_rgb.chunks_exact(3).enumerate() {
        r_plane[i] = px[0] as f32 / 255.0;
        g_plane[i] = px[1] as f32 / 255.0;
        b_plane[i] = px[2] as f32 / 255.0;
    }
}

/// Planar RGB f32 /255 from resized 640x640 RGB bytes (D-FINE input).
pub fn dfine_tensor(resized_rgb: &[u8]) -> Vec<f32> {
    let n = 640 * 640;
    let mut out = vec![0.0f32; 3 * n];
    let (r_plane, rest) = out.split_at_mut(n);
    let (g_plane, b_plane) = rest.split_at_mut(n);
    for (i, px) in resized_rgb.chunks_exact(3).enumerate() {
        r_plane[i] = px[0] as f32 / 255.0;
        g_plane[i] = px[1] as f32 / 255.0;
        b_plane[i] = px[2] as f32 / 255.0;
    }
    out
}

/// Separable triangle (bilinear) resize of RGB bytes, PIL-compatible
/// geometry: filter support scales with downscale factor so large
/// reductions average instead of aliasing. Pure, no image-lib dep;
/// Folio can swap in its preview pipeline (parity tolerance covers it).
pub fn resize_bilinear_rgb(rgb: &[u8], w: u32, h: u32, new_w: u32, new_h: u32) -> Vec<u8> {
    fn axis_weights(src: u32, dst: u32) -> Vec<Vec<(usize, f32)>> {
        let scale = src as f32 / dst as f32;
        let support = scale.max(1.0); // triangle radius in src px
        (0..dst).map(|i| {
            let center = (i as f32 + 0.5) * scale;
            let lo = ((center - support).floor() as i64).max(0);
            let hi = ((center + support).ceil() as i64).min(src as i64);
            let mut v: Vec<(usize, f32)> = (lo..hi).map(|x| {
                let d = ((x as f32 + 0.5) - center).abs() / support;
                (x as usize, (1.0 - d).max(0.0))
            }).filter(|(_, wt)| *wt > 0.0).collect();
            let sum: f32 = v.iter().map(|(_, wt)| wt).sum();
            if sum > 0.0 { for (_, wt) in &mut v { *wt /= sum; } }
            v
        }).collect()
    }
    if (w, h) == (new_w, new_h) { return rgb.to_vec(); }
    let xw = axis_weights(w, new_w);
    let mut tmp = vec![0f32; new_w as usize * h as usize * 3];
    for y in 0..h as usize {
        for (dx, weights) in xw.iter().enumerate() {
            for &(sx, wt) in weights {
                let s = (y * w as usize + sx) * 3;
                let d = (y * new_w as usize + dx) * 3;
                for c in 0..3 { tmp[d + c] += rgb[s + c] as f32 * wt; }
            }
        }
    }
    let yw = axis_weights(h, new_h);
    let mut acc = vec![0f32; new_w as usize * new_h as usize * 3];
    for (dy, weights) in yw.iter().enumerate() {
        for &(sy, wt) in weights {
            for x in 0..new_w as usize * 3 {
                acc[dy * new_w as usize * 3 + x] += tmp[sy * new_w as usize * 3 + x] * wt;
            }
        }
    }
    acc.iter().map(|v| v.round().clamp(0.0, 255.0) as u8).collect()
}

// ---- Fused resize + tensor fill (optimization round 2) ----
// Old path: resize_bilinear_rgb (u8 image) -> *_tensor (planar f32),
// two full passes + rounding to u8 between them + fresh allocations.
// Fused: horizontal triangle pass into a reused planar f32 scratch,
// vertical pass writes scaled/channel-ordered values directly into
// the reused tensor buffer. No u8 rounding (values differ from old
// path by <=0.5/255 — closer to the true resample), no intermediate
// image, contiguous per-plane FMA loops (autovectorizes).

/// Flat axis weights: (start, len) per dst index into `taps`.
struct AxisWeights { spans: Vec<(usize, usize)>, taps: Vec<(usize, f32)> }
fn axis_weights_flat(src: u32, dst: u32) -> AxisWeights {
    let scale = src as f32 / dst as f32;
    let support = scale.max(1.0);
    let mut spans = Vec::with_capacity(dst as usize);
    let mut taps = Vec::new();
    for i in 0..dst {
        let center = (i as f32 + 0.5) * scale;
        let lo = ((center - support).floor() as i64).max(0);
        let hi = ((center + support).ceil() as i64).min(src as i64);
        let start = taps.len();
        let mut sum = 0.0f32;
        for x in lo..hi {
            let d = ((x as f32 + 0.5) - center).abs() / support;
            let wt = (1.0 - d).max(0.0);
            if wt > 0.0 { taps.push((x as usize, wt)); sum += wt; }
        }
        if sum > 0.0 { for t in &mut taps[start..] { t.1 /= sum; } }
        spans.push((start, taps.len() - start));
    }
    AxisWeights { spans, taps }
}

/// Resize RGB `w`x`h` to `new_w`x`new_h`, writing planar f32 into a
/// `canvas`x`canvas` tensor (top-left anchored, pad elsewhere).
/// `order` maps output plane -> source channel ([2,1,0]=BGR,
/// [0,1,2]=RGB); `scale` multiplies values (1.0 YuNet, 1/255 D-FINE);
/// `pad` is the already-scaled pad value. `scratch`/`out` are reused
/// across calls (resized as needed, never shrunk).
#[allow(clippy::too_many_arguments)]
pub fn resize_to_tensor(rgb: &[u8], w: u32, h: u32, new_w: u32, new_h: u32,
                        canvas: u32, order: [usize; 3], scale: f32, pad: f32,
                        scratch: &mut Vec<f32>, out: &mut Vec<f32>) {
    let (w, h, nw, nh, cv) = (w as usize, h as usize, new_w as usize,
                               new_h as usize, canvas as usize);
    // Horizontal: scratch planes [3][h][nw].
    // Every scratch element is written below: grow only, never zero-fill.
    if scratch.len() < 3 * h * nw { scratch.resize(3 * h * nw, 0.0); }
    scratch.truncate(3 * h * nw);
    let xw = axis_weights_flat(w as u32, new_w);
    for y in 0..h {
        let src_row = &rgb[y * w * 3..(y + 1) * w * 3];
        for (dx, &(start, len)) in xw.spans.iter().enumerate() {
            let (mut r, mut g, mut b) = (0.0f32, 0.0f32, 0.0f32);
            for &(sx, wt) in &xw.taps[start..start + len] {
                let px = &src_row[sx * 3..sx * 3 + 3];
                r += px[0] as f32 * wt; g += px[1] as f32 * wt; b += px[2] as f32 * wt;
            }
            scratch[y * nw + dx] = r;
            scratch[h * nw + y * nw + dx] = g;
            scratch[2 * h * nw + y * nw + dx] = b;
        }
    }
    // Vertical + scale + channel order directly into tensor planes.
    // Image area is fully overwritten (first tap assigns); only the
    // pad region needs filling, so a reused buffer costs no memset.
    if out.len() < 3 * cv * cv { out.resize(3 * cv * cv, pad); }
    out.truncate(3 * cv * cv);
    if nw < cv || nh < cv {
        for plane in 0..3 {
            let p = &mut out[plane * cv * cv..(plane + 1) * cv * cv];
            for row in p[..nh * cv].chunks_mut(cv) { row[nw..].fill(pad); }
            p[nh * cv..].fill(pad);
        }
    }
    let yw = axis_weights_flat(h as u32, new_h);
    for plane in 0..3 {
        let src_plane = &scratch[order[plane] * h * nw..(order[plane] + 1) * h * nw];
        let dst_plane = &mut out[plane * cv * cv..(plane + 1) * cv * cv];
        for (dy, &(start, len)) in yw.spans.iter().enumerate() {
            let dst_row = &mut dst_plane[dy * cv..dy * cv + nw];
            for (k, &(sy, wt)) in yw.taps[start..start + len].iter().enumerate() {
                let src_row = &src_plane[sy * nw..(sy + 1) * nw];
                let s = wt * scale;
                if k == 0 {
                    for (d, &v) in dst_row.iter_mut().zip(src_row) { *d = v * s; }
                } else {
                    for (d, &v) in dst_row.iter_mut().zip(src_row) { *d += v * s; }
                }
            }
        }
    }
}

/// YuNet raw-head decode (strides 8/16/32 on 640 canvas).
/// Each head: (cls[N], obj[N], bbox[N*4], kps[N*10]); score =
/// sqrt(clip(cls)*clip(obj)); eyes = landmarks 0,1. Mirrors the
/// Python reference exactly, then NMS IoU 0.45.
pub fn yunet_decode(heads: &[(&[f32], &[f32], &[f32], &[f32])],
                    lb: &Letterbox, img_w: u32, img_h: u32, conf: f32) -> Vec<Face> {
    let mut dets = Vec::new();
    for (si, &(cls, obj, bbox, kps)) in heads.iter().enumerate() {
        let stride = [8usize, 16, 32][si];
        let g = 640 / stride;
        for i in 0..cls.len() {
            let score = (cls[i].clamp(0.0, 1.0) * obj[i].clamp(0.0, 1.0)).sqrt();
            if score < conf { continue; }
            let (col, row) = ((i % g) as f32, (i / g) as f32);
            let s = stride as f32;
            let cx = (col + bbox[i * 4]) * s;
            let cy = (row + bbox[i * 4 + 1]) * s;
            let bw = bbox[i * 4 + 2].exp() * s;
            let bh = bbox[i * 4 + 3].exp() * s;
            let eye = |j: usize| (
                (col + kps[i * 10 + 2 * j]) * s / lb.scale / img_w as f32,
                (row + kps[i * 10 + 2 * j + 1]) * s / lb.scale / img_h as f32);
            dets.push(Face::new(
                NormalizedBox::new((cx - bw / 2.0) / lb.scale / img_w as f32,
                                   (cy - bh / 2.0) / lb.scale / img_h as f32,
                                   bw / lb.scale / img_w as f32,
                                   bh / lb.scale / img_h as f32),
                [eye(0), eye(1)], score));
        }
    }
    nms_faces(dets, 0.45)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn letterbox_bgr_order() {
        let lb = letterbox_geom(1280, 853, 640);
        assert_eq!((lb.new_w, lb.new_h), (640, 427));
        // One red pixel RGB(255,0,0) -> B plane 0, R plane 255.
        let rgb = vec![255u8, 0, 0];
        let lb1 = Letterbox { scale: 1.0, new_w: 1, new_h: 1, size: 2 };
        let t = yunet_tensor(&rgb, &lb1);
        assert_eq!(t[0], 0.0); assert_eq!(t[8], 255.0); assert_eq!(t[1], 114.0);
    }
    #[test] fn dfine_decode_threshold_and_box() {
        let mut logits = vec![-10.0f32; 300 * 80];
        logits[16] = 3.0; // query 0, class dog, sigmoid=0.953
        let mut boxes = vec![0.5f32; 300 * 4];
        boxes[2] = 0.4; boxes[3] = 0.6;
        let out = dfine_decode(&logits, &boxes, 0.5);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].class, "dog");
        assert!((out[0].conf - 0.953).abs() < 0.01);
        assert!((out[0].bbox.x - 0.3).abs() < 1e-6);
    }
    #[test] fn nms_dedupes() {
        let mk = |conf: f32| Face::new(NormalizedBox::new(0.1, 0.1, 0.2, 0.3),
                                       [(0.15, 0.2), (0.25, 0.2)], conf);
        assert_eq!(nms_faces(vec![mk(0.9), mk(0.8)], 0.45).len(), 1);
    }
    #[test] fn resize_identity_and_average() {
        let rgb = vec![0u8, 0, 0, 255, 255, 255];
        assert_eq!(resize_bilinear_rgb(&rgb, 2, 1, 2, 1), rgb);
        // 2x1 -> 1x1 averages black+white to mid-grey.
        let one = resize_bilinear_rgb(&rgb, 2, 1, 1, 1);
        assert!((one[0] as i32 - 128).abs() <= 2, "{one:?}");
        // Solid colour stays solid at any size.
        let solid = vec![77u8; 4 * 4 * 3];
        assert!(resize_bilinear_rgb(&solid, 4, 4, 640, 640).iter().all(|&v| v == 77));
    }
    #[test] fn fused_resize_tensor_parity() {
        // Deterministic pseudo-random image, downscale + letterbox pad.
        let (w, h) = (320u32, 213u32);
        let rgb: Vec<u8> = (0..w * h * 3).map(|i| ((i.wrapping_mul(2654435761)) >> 13) as u8).collect();
        let lb = letterbox_geom(w, h, 640);
        let old = yunet_tensor(&resize_bilinear_rgb(&rgb, w, h, lb.new_w, lb.new_h), &lb);
        let (mut scratch, mut out) = (Vec::new(), Vec::new());
        resize_to_tensor(&rgb, w, h, lb.new_w, lb.new_h, 640, [2, 1, 0], 1.0, 114.0,
                         &mut scratch, &mut out);
        assert_eq!(old.len(), out.len());
        // Only difference: old path rounds resized pixels to u8.
        let max_diff = old.iter().zip(&out).map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(max_diff <= 0.51, "max_diff {max_diff}");
        // Reused buffers: second call (different size) still correct pad.
        resize_to_tensor(&rgb, w, h, 640, 640, 640, [0, 1, 2], 1.0 / 255.0, 0.0,
                         &mut scratch, &mut out);
        let old_d = dfine_tensor(&resize_bilinear_rgb(&rgb, w, h, 640, 640));
        let max_diff = old_d.iter().zip(&out).map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(max_diff <= 0.51 / 255.0, "dfine max_diff {max_diff}");
        // Solid colour exact through fused path.
        let solid = vec![77u8; 4 * 4 * 3];
        resize_to_tensor(&solid, 4, 4, 8, 4, 8, [2, 1, 0], 1.0, 114.0,
                         &mut scratch, &mut out);
        assert!(out[..32].iter().all(|&v| (v - 77.0).abs() < 1e-4));
        assert!(out[32..64].iter().all(|&v| v == 114.0)); // pad rows
    }
    #[test] fn yunet_decode_synthetic_head() {
        // One stride-8 cell (col 10,row 20) firing, rest silent.
        let n = 80 * 80;
        let (mut cls, mut obj) = (vec![0f32; n], vec![0f32; n]);
        let (mut bbox, mut kps) = (vec![0f32; n * 4], vec![0f32; n * 10]);
        let i = 20 * 80 + 10;
        cls[i] = 0.9; obj[i] = 0.9;
        bbox[i * 4 + 2] = (10f32).ln(); bbox[i * 4 + 3] = (20f32).ln();
        kps[i * 10] = 0.3; kps[i * 10 + 1] = 0.4;
        kps[i * 10 + 2] = 0.7; kps[i * 10 + 3] = 0.4;
        let empty: &[f32] = &[];
        let lb = letterbox_geom(640, 640, 640);
        let faces = yunet_decode(&[(&cls, &obj, &bbox, &kps),
                                   (empty, empty, empty, empty),
                                   (empty, empty, empty, empty)], &lb, 640, 640, 0.65);
        assert_eq!(faces.len(), 1);
        assert!((faces[0].conf - 0.9).abs() < 1e-6);
        // cx=(10+0)*8=80px, w=80px -> x=40/640; h=160px, cy=160 -> y=80/640.
        assert!((faces[0].bbox.x - 40.0 / 640.0).abs() < 1e-6);
        assert!((faces[0].bbox.h - 160.0 / 640.0).abs() < 1e-6);
        assert!((faces[0].eyes[0].0 - 10.3 * 8.0 / 640.0).abs() < 1e-6);
    }
}
