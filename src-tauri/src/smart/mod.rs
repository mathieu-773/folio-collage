//! Smart-crop backend: resource discovery, Tauri commands, and the
//! `--index-worker` subprocess (locked spec 2026-12-25; bundle ORT +
//! models in the .deb, app runs fine if the lib/models are missing).
//!
//! Indexing runs in a child process (self re-exec) so a native ORT
//! crash can never take the UI down and sessions/RAM die with the
//! batch. The solver is pure core code and runs in-process.
//!
//! Resource discovery order:
//!   1. `$FOLIO_SMART_DIR`
//!   2. `<exe>/../share/folio/smart`   (.deb layout: /usr/bin + /usr/share)
//!   3. `<exe>/smart`                  (tarball layout)
//!   4. `<crate>/resources/smart`      (dev; models in repo, lib via
//!                                      `$FOLIO_ORT_LIB` or dropped in)
//! A dir is usable iff it holds `yunet.onnx` + `dfine.onnx` and an
//! ORT lib: `$FOLIO_ORT_LIB` if set, else `<dir>/libonnxruntime.so`.

// Ported prototype modules are library-like: parts of their API
// (scalar resize path, index_photo) are exercised by tests/parity
// checks rather than the production path.
#[allow(dead_code)]
pub mod core;
#[allow(dead_code)]
pub mod detect;
pub mod ort_adapter;

use core::{
    classify, solve, CropRequest, Face, NormalizedBox, ObjectBox, SubjectClass,
    CACHE_FACE_CONF, CACHE_OBJECT_CONF, PIPELINE_VERSION,
};
use detect::{FaceDetector, ObjectDetector, Preview};
use ort_adapter::{DFineDetector, OrtRuntime, YuNetDetector};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

// ---------- wire DTOs (camelCase JSON contract with the frontend) ----------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FaceDto {
    pub bbox: NormalizedBox,
    pub eyes: [[f32; 2]; 2],
    pub conf: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectDto {
    pub class: String,
    pub conf: f32,
    pub bbox: NormalizedBox,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexEntry {
    pub faces: Vec<FaceDto>,
    pub objects: Vec<ObjectDto>,
    pub pipeline_version: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoRef {
    pub id: String,
    pub path: String,
    pub hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartStatus {
    pub available: bool,
    pub reason: Option<String>,
    pub pipeline_version: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartIndexResponse {
    pub results: BTreeMap<String, IndexEntry>,
    pub available: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartSolveRequest {
    pub faces: Vec<FaceDto>,
    #[serde(default)]
    pub objects: Vec<ObjectDto>,
    pub aspect: f32,
    #[serde(default)]
    pub pins: Option<Vec<bool>>,
}

/// Headless `folio --smart-solve`: one SmartSolveRequest JSON on stdin,
/// SmartSolveResponse JSON on stdout. Lets agent CLI reuse the exact
/// solver instead of a JS port drifting from it.
pub fn run_smart_solve_cli() -> i32 {
    use std::io::Read;
    let mut buf = String::new();
    if std::io::stdin().read_to_string(&mut buf).is_err() { return 1; }
    match serde_json::from_str::<SmartSolveRequest>(&buf) {
        Ok(r) => {
            let resp = smart_solve(r.faces, r.objects, r.aspect, r.pins);
            println!("{}", serde_json::to_string(&resp).unwrap());
            0
        }
        Err(e) => { eprintln!("bad smart-solve request: {e}"); 1 }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartSolveResponse {
    pub window: NormalizedBox,
    /// CropReason variant name: FaceFramed | FaceBestEffort |
    /// SubjectBoxFramed | FallbackCentre | Manual.
    pub reason: String,
    pub heads_kept: usize,
    pub heads_total: usize,
    pub margin_achieved: Option<f32>,
    pub zoom: f32,
    /// Per-face class, aligned with the input faces:
    /// "Subject" | "Maybe" | "Background" (SubjectClass variant names,
    /// matching the frontend's expectation).
    pub classes: Vec<String>,
}

impl From<&Face> for FaceDto {
    fn from(f: &Face) -> Self {
        Self {
            bbox: f.bbox,
            eyes: [[f.eyes[0].0, f.eyes[0].1], [f.eyes[1].0, f.eyes[1].1]],
            conf: f.conf,
        }
    }
}
impl From<&FaceDto> for Face {
    fn from(f: &FaceDto) -> Self {
        Face::new(
            f.bbox,
            [(f.eyes[0][0], f.eyes[0][1]), (f.eyes[1][0], f.eyes[1][1])],
            f.conf,
        )
    }
}
impl From<&ObjectBox> for ObjectDto {
    fn from(o: &ObjectBox) -> Self {
        Self { class: o.class.clone(), conf: o.conf, bbox: o.bbox }
    }
}
impl From<&ObjectDto> for ObjectBox {
    fn from(o: &ObjectDto) -> Self {
        ObjectBox { class: o.class.clone(), conf: o.conf, bbox: o.bbox }
    }
}

/// Cache-floor filter (faces >= 0.50, objects >= 0.40): sub-threshold
/// detections are stored so operating thresholds can be re-tuned at
/// solve time without re-indexing.
fn filtered(mut e: IndexEntry) -> IndexEntry {
    e.faces.retain(|f| f.conf >= CACHE_FACE_CONF);
    e.objects.retain(|o| o.conf >= CACHE_OBJECT_CONF);
    e.pipeline_version = PIPELINE_VERSION;
    e
}

// ---------- resource discovery ----------

#[derive(Clone, Debug)]
pub struct SmartResources {
    pub dir: PathBuf,
    pub yunet: PathBuf,
    pub dfine: PathBuf,
    pub ort_lib: PathBuf,
}

fn non_empty_file(p: &Path) -> bool {
    std::fs::metadata(p).map(|m| m.is_file() && m.len() > 0).unwrap_or(false)
}

fn check_dir(dir: &Path, ort_override: Option<&Path>) -> Result<SmartResources, String> {
    let yunet = dir.join("yunet.onnx");
    let dfine = dir.join("dfine.onnx");
    for (name, p) in [("yunet.onnx", &yunet), ("dfine.onnx", &dfine)] {
        if !non_empty_file(p) {
            return Err(format!("{name} missing in {}", dir.display()));
        }
    }
    let ort_lib = match ort_override {
        Some(p) => {
            if !non_empty_file(p) {
                return Err(format!("FOLIO_ORT_LIB={} is not a readable file", p.display()));
            }
            p.to_path_buf()
        }
        None => {
            let p = dir.join("libonnxruntime.so");
            if !non_empty_file(&p) {
                return Err(format!(
                    "libonnxruntime.so missing in {} (set FOLIO_ORT_LIB)",
                    dir.display()
                ));
            }
            p
        }
    };
    Ok(SmartResources { dir: dir.to_path_buf(), yunet, dfine, ort_lib })
}

fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            dirs.push(exe_dir.join("../share/folio/smart"));
            dirs.push(exe_dir.join("smart"));
        }
    }
    dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/smart"));
    dirs
}

pub fn discover() -> Result<SmartResources, String> {
    let ort_override = std::env::var_os("FOLIO_ORT_LIB")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    if let Some(dir) = std::env::var_os("FOLIO_SMART_DIR").filter(|v| !v.is_empty()) {
        // Explicit override: respect it exactly, explain what's wrong.
        return check_dir(&PathBuf::from(dir), ort_override.as_deref());
    }
    let mut best_reason: Option<String> = None;
    let mut searched = Vec::new();
    for dir in candidate_dirs() {
        searched.push(dir.display().to_string());
        match check_dir(&dir, ort_override.as_deref()) {
            Ok(r) => return Ok(r),
            Err(e) => {
                // Prefer the most actionable reason: a dir that has the
                // models but no lib (the dev checkout) over empty dirs.
                if e.contains("libonnxruntime") || best_reason.is_none() {
                    best_reason = Some(e);
                }
            }
        }
    }
    Err(best_reason.unwrap_or_else(|| {
        format!("smart resources not found (searched: {})", searched.join(", "))
    }))
}

// ---------- Tauri commands ----------

#[tauri::command]
pub fn smart_status() -> SmartStatus {
    match discover() {
        Ok(_) => SmartStatus {
            available: true,
            reason: None,
            pipeline_version: PIPELINE_VERSION,
        },
        Err(reason) => SmartStatus {
            available: false,
            reason: Some(reason),
            pipeline_version: PIPELINE_VERSION,
        },
    }
}

/// Solve a crop window from cached detections. `aspect` is the target
/// window's w/h **in normalized photo coordinates**, i.e.
/// frame_aspect / image_aspect (the contract carries no image dims;
/// normalized boxes make this the only well-defined reading).
/// `pins`, when provided with the same length as `faces`, overrides
/// classification: true = subject, false = background.
#[tauri::command]
pub fn smart_solve(
    faces: Vec<FaceDto>,
    objects: Vec<ObjectDto>,
    aspect: f32,
    pins: Option<Vec<bool>>,
) -> SmartSolveResponse {
    let mut core_faces: Vec<Face> = faces.iter().map(Face::from).collect();
    if let Some(pins) = &pins {
        if pins.len() == core_faces.len() {
            for (f, p) in core_faces.iter_mut().zip(pins) {
                f.pin = Some(*p);
            }
        }
    }
    let core_objects: Vec<ObjectBox> = objects.iter().map(ObjectBox::from).collect();
    let classes: Vec<String> = classify(&core_faces)
        .iter()
        .map(|c| match c {
            SubjectClass::Subject => "Subject",
            SubjectClass::Maybe => "Maybe",
            SubjectClass::Background => "Background",
        }
        .to_string())
        .collect();
    let aspect = if aspect.is_finite() && aspect > 0.0 { aspect } else { 1.0 };
    // Square dummy dims: window w/h in normalized coords == aspect.
    // Inclusion/centre terms are axis-scale invariant; only the margin
    // term's x/y balance is approximate for non-square photos.
    let req = CropRequest::new(1000, 1000, aspect);
    let r = solve(&req, &core_faces, &core_objects);
    SmartSolveResponse {
        window: r.window,
        reason: format!("{:?}", r.reason),
        heads_kept: r.heads_kept,
        heads_total: r.heads_total,
        margin_achieved: r.margin_achieved,
        zoom: r.zoom,
        classes,
    }
}

/// Index photos (cache-first, worker subprocess for misses). Async +
/// spawn_blocking: never blocks the UI thread. Graceful when smart
/// resources are missing: cache hits still returned, available=false.
#[tauri::command]
pub async fn smart_index(
    photos: Vec<PhotoRef>,
    cache_dir: String,
) -> Result<SmartIndexResponse, String> {
    tauri::async_runtime::spawn_blocking(move || index_impl(photos, &cache_dir))
        .await
        .map_err(|e| format!("smart_index task: {e}"))
}

// ---------- index implementation (blocking; runs off the UI thread) ----------

fn valid_hash(hash: &str) -> bool {
    !hash.is_empty()
        && hash.len() <= 128
        && hash.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn cache_file(cache_dir: &Path, hash: &str) -> Option<PathBuf> {
    valid_hash(hash).then(|| {
        cache_dir
            .join("smart")
            .join(format!("{hash}-v{PIPELINE_VERSION}.json"))
    })
}

fn read_cache(cache_dir: &Path, hash: &str) -> Option<IndexEntry> {
    let path = cache_file(cache_dir, hash)?;
    let text = std::fs::read_to_string(path).ok()?;
    let entry: IndexEntry = serde_json::from_str(&text).ok()?;
    (entry.pipeline_version == PIPELINE_VERSION).then(|| filtered(entry))
}

fn write_cache(cache_dir: &Path, hash: &str, entry: &IndexEntry) {
    let Some(path) = cache_file(cache_dir, hash) else { return };
    let Some(parent) = path.parent() else { return };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let tmp = parent.join(format!(".{hash}-v{PIPELINE_VERSION}.{}.tmp", std::process::id()));
    let Ok(text) = serde_json::to_string(entry) else { return };
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// Synchronous index for the agent core (place must smart-crop inside
/// the edit transaction, never race async indexing).
pub fn index_photos(photos: Vec<PhotoRef>, cache_dir: &str) -> SmartIndexResponse {
    index_impl(photos, cache_dir)
}

fn index_impl(photos: Vec<PhotoRef>, cache_dir: &str) -> SmartIndexResponse {
    let cache_dir = Path::new(cache_dir);
    let mut results: BTreeMap<String, IndexEntry> = BTreeMap::new();
    // Misses grouped by hash (same photo under two ids indexes once).
    let mut miss_groups: BTreeMap<String, Vec<PhotoRef>> = BTreeMap::new();
    for photo in photos {
        match read_cache(cache_dir, &photo.hash) {
            Some(entry) => {
                results.insert(photo.id.clone(), entry);
            }
            None => {
                let key = if valid_hash(&photo.hash) {
                    photo.hash.clone()
                } else {
                    photo.id.clone()
                };
                miss_groups.entry(key).or_default().push(photo);
            }
        }
    }
    if miss_groups.is_empty() {
        return SmartIndexResponse { results, available: true };
    }
    let resources = match discover() {
        Ok(r) => r,
        Err(reason) => {
            eprintln!("smart_index unavailable: {reason}");
            return SmartIndexResponse { results, available: false };
        }
    };
    let requests: Vec<PhotoRef> =
        miss_groups.values().map(|g| g[0].clone()).collect();
    let (entries, worker_ok) = run_worker(&resources, &requests);
    for (key, group) in &miss_groups {
        if let Some(entry) = entries.get(&group[0].id) {
            write_cache(cache_dir, &group[0].hash, entry);
            for photo in group {
                results.insert(photo.id.clone(), entry.clone());
            }
            let _ = key;
        }
    }
    crate::media::trim_memory();
    SmartIndexResponse { results, available: worker_ok }
}

/// Worker protocol: stdin JSON lines (PhotoRef), stdout JSON lines
/// (WorkerResponse). Returns entries by photo id + whether the worker
/// itself was healthy (per-photo decode errors don't flip it).
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerResponse {
    id: String,
    entry: Option<IndexEntry>,
    error: Option<String>,
    /// True when the pipeline itself failed (resources/ORT init):
    /// every request will fail the same way.
    #[serde(default)]
    fatal: bool,
}

fn run_worker(
    resources: &SmartResources,
    requests: &[PhotoRef],
) -> (BTreeMap<String, IndexEntry>, bool) {
    let mut entries = BTreeMap::new();
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            eprintln!("smart_index: current_exe: {e}");
            return (entries, false);
        }
    };
    let mut child = match std::process::Command::new(exe)
        .arg("--index-worker")
        .env("FOLIO_SMART_DIR", &resources.dir)
        .env("FOLIO_ORT_LIB", &resources.ort_lib)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("smart_index: spawn worker: {e}");
            return (entries, false);
        }
    };
    // Writer thread: responses can exceed the pipe buffer while we are
    // still writing requests (large batches would deadlock otherwise).
    let mut stdin = child.stdin.take().expect("piped stdin");
    let req_lines: Vec<String> = requests
        .iter()
        .filter_map(|r| serde_json::to_string(r).ok())
        .collect();
    let writer = std::thread::spawn(move || {
        for line in req_lines {
            if writeln!(stdin, "{line}").is_err() {
                break;
            }
        }
        // stdin drops here -> worker sees EOF and exits.
    });
    let mut worker_ok = true;
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<WorkerResponse>(&line) {
                Ok(resp) => {
                    if resp.fatal {
                        worker_ok = false;
                    }
                    if let Some(err) = &resp.error {
                        eprintln!("smart_index worker {}: {err}", resp.id);
                    }
                    if let Some(entry) = resp.entry {
                        entries.insert(resp.id, filtered(entry));
                    }
                }
                Err(e) => {
                    eprintln!("smart_index: bad worker line ({e}): {line}");
                    worker_ok = false;
                }
            }
        }
    }
    let _ = writer.join();
    match child.wait() {
        Ok(status) if status.success() => {}
        Ok(status) => {
            eprintln!("smart_index worker exited with {status}");
            if entries.is_empty() {
                worker_ok = false;
            }
        }
        Err(e) => {
            eprintln!("smart_index worker wait: {e}");
            worker_ok = false;
        }
    }
    (entries, worker_ok)
}

// ---------- --index-worker subprocess ----------

struct Worker {
    resources: SmartResources,
    runtime: Option<OrtRuntime>,
    yunet: Option<YuNetDetector>,
    dfine: Option<DFineDetector>,
    init_error: Option<String>,
    threads: usize,
}

impl Worker {
    fn new(resources: SmartResources) -> Self {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 4))
            .unwrap_or(2);
        Self {
            resources,
            runtime: None,
            yunet: None,
            dfine: None,
            init_error: None,
            threads,
        }
    }

    fn ensure_yunet(&mut self) -> Result<(), String> {
        if let Some(e) = &self.init_error {
            return Err(e.clone());
        }
        if self.yunet.is_none() {
            let init = (|| {
                let rt = OrtRuntime::load(&self.resources.ort_lib)?;
                let yunet = YuNetDetector::new(&rt, &self.resources.yunet, self.threads)?;
                Ok::<_, String>((rt, yunet))
            })();
            match init {
                Ok((rt, yunet)) => {
                    self.runtime = Some(rt);
                    self.yunet = Some(yunet);
                }
                Err(e) => {
                    self.init_error = Some(e.clone());
                    return Err(e);
                }
            }
        }
        Ok(())
    }

    fn index_one(&mut self, photo: &PhotoRef) -> Result<IndexEntry, String> {
        self.ensure_yunet().map_err(|e| format!("fatal: {e}"))?;
        // Existing media helper: EXIF orientation applied, ICC -> sRGB,
        // HEIC handled. Detection coords are in oriented-photo space.
        let rgba = crate::media::decode_to_srgb(Path::new(&photo.path))?;
        // Detect on a preview-sized image (spec: 1600-2048 max edge),
        // never re-decode/resize more than needed.
        let img = image::DynamicImage::ImageRgba8(rgba);
        let img = if img.width().max(img.height()) > 2048 {
            img.resize(2048, 2048, image::imageops::FilterType::Triangle)
        } else {
            img
        };
        let rgb = img.to_rgb8();
        let (w, h) = rgb.dimensions();
        let preview = Preview { rgb: rgb.as_raw(), w, h };

        let faces = self.yunet.as_mut().expect("yunet init").detect(&preview)?;
        // D-FINE only if no subject face (classify at operating 0.65).
        let has_subject =
            classify(&faces).iter().any(|c| *c == SubjectClass::Subject);
        let objects = if has_subject {
            Vec::new()
        } else {
            if self.dfine.is_none() {
                let rt = self.runtime.as_ref().expect("runtime init");
                self.dfine = Some(
                    DFineDetector::new(rt, &self.resources.dfine, self.threads)
                        .map_err(|e| format!("fatal: {e}"))?,
                );
            }
            self.dfine.as_mut().expect("dfine init").detect(&preview)?
        };
        Ok(filtered(IndexEntry {
            faces: faces.iter().map(FaceDto::from).collect(),
            objects: objects.iter().map(ObjectDto::from).collect(),
            pipeline_version: PIPELINE_VERSION,
        }))
    }
}

/// Entry point for `folio --index-worker`: JSON lines in/out.
/// Returns the process exit code. Stdout is protocol-only; logs go
/// to stderr.
pub fn run_index_worker() -> i32 {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let resources = match discover() {
        Ok(r) => r,
        Err(reason) => {
            // Still answer every request so the parent can report
            // unavailable instead of hanging / guessing.
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                let id = serde_json::from_str::<PhotoRef>(&line)
                    .map(|p| p.id)
                    .unwrap_or_default();
                let resp = WorkerResponse {
                    id,
                    entry: None,
                    error: Some(reason.clone()),
                    fatal: true,
                };
                if writeln!(out, "{}", serde_json::to_string(&resp).unwrap()).is_err() {
                    break;
                }
                let _ = out.flush();
            }
            return 0;
        }
    };
    let mut worker = Worker::new(resources);
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<PhotoRef>(&line) {
            Ok(photo) => match worker.index_one(&photo) {
                Ok(entry) => WorkerResponse {
                    id: photo.id,
                    entry: Some(entry),
                    error: None,
                    fatal: false,
                },
                Err(e) => WorkerResponse {
                    id: photo.id,
                    entry: None,
                    fatal: e.starts_with("fatal: "),
                    error: Some(e),
                },
            },
            Err(e) => WorkerResponse {
                id: String::new(),
                entry: None,
                error: Some(format!("bad request line: {e}")),
                fatal: false,
            },
        };
        if writeln!(out, "{}", serde_json::to_string(&resp).unwrap()).is_err() {
            break;
        }
        let _ = out.flush();
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn face_dto(x: f32, conf: f32) -> FaceDto {
        FaceDto {
            bbox: NormalizedBox::new(x, 0.2, 0.18, 0.3),
            eyes: [[x + 0.05, 0.32], [x + 0.13, 0.32]],
            conf,
        }
    }

    #[test]
    fn solve_pins_override_classify() {
        let faces = vec![face_dto(0.1, 0.95), face_dto(0.65, 0.95)];
        // No pins: two similar faces -> both subject.
        let r = smart_solve(faces.clone(), vec![], 0.75, None);
        assert_eq!(r.classes, vec!["Subject", "Subject"]);
        assert_eq!(r.heads_total, 2);
        // Pins: second face forced background.
        let r = smart_solve(faces.clone(), vec![], 0.75, Some(vec![true, false]));
        assert_eq!(r.classes, vec!["Subject", "Background"]);
        assert_eq!(r.heads_total, 1);
        // All unpinned -> no subject -> centre (no objects).
        let r = smart_solve(faces, vec![], 0.75, Some(vec![false, false]));
        assert_eq!(r.classes, vec!["Background", "Background"]);
        assert_eq!(r.reason, "FallbackCentre");
        assert_eq!(r.heads_total, 0);
    }

    #[test]
    fn solve_wrong_length_pins_ignored() {
        let faces = vec![face_dto(0.4, 0.95)];
        let r = smart_solve(faces, vec![], 1.0, Some(vec![false, false]));
        assert_eq!(r.classes, vec!["Subject"]);
    }

    #[test]
    fn cache_path_sanitizes_hash() {
        let dir = Path::new("/tmp/cache");
        assert!(cache_file(dir, "abc123").is_some());
        assert!(cache_file(dir, "../etc/passwd").is_none());
        assert!(cache_file(dir, "").is_none());
        assert!(cache_file(dir, "a/b").is_none());
        let p = cache_file(dir, "abc123").unwrap();
        assert!(p.ends_with(format!("smart/abc123-v{PIPELINE_VERSION}.json")));
    }

    #[test]
    fn check_dir_reports_missing_pieces() {
        let dir = std::env::temp_dir().join(format!("folio-smart-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let err = check_dir(&dir, None).unwrap_err();
        assert!(err.contains("yunet.onnx"), "{err}");
        std::fs::write(dir.join("yunet.onnx"), b"x").unwrap();
        std::fs::write(dir.join("dfine.onnx"), b"x").unwrap();
        let err = check_dir(&dir, None).unwrap_err();
        assert!(err.contains("libonnxruntime.so"), "{err}");
        std::fs::write(dir.join("libonnxruntime.so"), b"x").unwrap();
        assert!(check_dir(&dir, None).is_ok());
        // FOLIO_ORT_LIB override pointing nowhere fails even with lib present.
        let err = check_dir(&dir, Some(Path::new("/nonexistent/lib.so"))).unwrap_err();
        assert!(err.contains("FOLIO_ORT_LIB"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn index_impl_cache_hit_and_graceful_unavailable() {
        let dir = std::env::temp_dir()
            .join(format!("folio-smart-cache-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Seed a cache entry for hash "hit123".
        let entry = IndexEntry {
            faces: vec![face_dto(0.1, 0.9)],
            objects: vec![],
            pipeline_version: PIPELINE_VERSION,
        };
        write_cache(&dir, "hit123", &entry);
        assert!(dir.join(format!("smart/hit123-v{PIPELINE_VERSION}.json")).exists());
        // Force unavailable for the miss (explicit bad override dir).
        std::env::set_var("FOLIO_SMART_DIR", "/nonexistent-folio-smart");
        let resp = index_impl(
            vec![
                PhotoRef { id: "a".into(), path: "/nope.jpg".into(), hash: "hit123".into() },
                PhotoRef { id: "b".into(), path: "/nope.jpg".into(), hash: "miss456".into() },
            ],
            dir.to_str().unwrap(),
        );
        std::env::remove_var("FOLIO_SMART_DIR");
        assert!(!resp.available);
        assert_eq!(resp.results.len(), 1);
        assert_eq!(resp.results["a"].faces.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn entry_json_is_camel_case_contract() {
        let entry = IndexEntry {
            faces: vec![face_dto(0.1, 0.9)],
            objects: vec![ObjectDto {
                class: "dog".into(),
                conf: 0.97,
                bbox: NormalizedBox::new(0.1, 0.3, 0.3, 0.5),
            }],
            pipeline_version: PIPELINE_VERSION,
        };
        let v: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&entry).unwrap()).unwrap();
        assert_eq!(v["pipelineVersion"], PIPELINE_VERSION);
        assert_eq!(v["faces"][0]["bbox"]["x"], 0.1);
        assert!((v["faces"][0]["eyes"][0][0].as_f64().unwrap() - 0.15).abs() < 1e-6);
        assert_eq!(v["objects"][0]["class"], "dog");
    }
}
