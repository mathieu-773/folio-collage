//! ort load-dynamic adapters.
//! Runtime lib is NOT linked: `OrtRuntime::load(path)` dlopens the
//! bundled libonnxruntime.so from the smart resource dir. Dropping a
//! detector drops its session (arena/weights freed); dropping the
//! runtime after sessions is the unload path. One environment per
//! process (ort constraint) — sessions come and go inside it.

use std::path::Path;

use ort::environment::Environment;
use ort::session::Session;
use ort::value::TensorRef;

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};

use super::detect::{
    dfine_decode, dfine_tensor_into, letterbox_geom, yunet_decode, yunet_tensor_into,
    FaceDetector, ObjectDetector, Preview,
};

/// SIMD bilinear resize into a reused destination image (round 2).
/// Tensor diff vs scalar fused path <=1/255; explorer16 parity held.
fn resize_fir(resizer: &mut Resizer, dst: &mut Option<Image<'static>>,
              p: &Preview, new_w: u32, new_h: u32) -> Result<(), String> {
    let src = ImageRef::new(p.w, p.h, p.rgb, PixelType::U8x3)
        .map_err(|e| e.to_string())?;
    let need_new = dst.as_ref()
        .is_none_or(|d| d.width() != new_w || d.height() != new_h);
    if need_new { *dst = Some(Image::new(new_w, new_h, PixelType::U8x3)); }
    let opts = ResizeOptions::new()
        .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear));
    resizer.resize(&src, dst.as_mut().unwrap(), &opts)
        .map_err(|e| e.to_string())
}
use super::core::{Face, ObjectBox, CACHE_FACE_CONF, CACHE_OBJECT_CONF};

pub struct OrtRuntime {
    env: Environment,
    /// Session options (round 2 experiments; env FOLIO_ARENA=0,
    /// FOLIO_MEM_PATTERN=0, FOLIO_SPIN=0). Defaults = ORT defaults,
    /// which won the round-2 option sweep.
    arena: bool, mem_pattern: bool, spin: bool,
}

impl OrtRuntime {
    pub fn load(lib_path: &Path) -> Result<Self, String> {
        // Microsoft builds may start telemetry at load; env opt-out
        // must be set before dlopen, with_telemetry(false) after.
        std::env::set_var("ORT_DISABLE_TELEMETRY", "1");
        let env = ort::init_from(lib_path)
            .map_err(|e| format!("load {}: {e}", lib_path.display()))?
            .with_telemetry(false)
            .build()
            .map_err(|e| format!("ort environment: {e}"))?;
        let env_flag = |k: &str| std::env::var(k).map(|v| v != "0").unwrap_or(true);
        Ok(Self { env,
                  arena: env_flag("FOLIO_ARENA"),
                  mem_pattern: env_flag("FOLIO_MEM_PATTERN"),
                  spin: env_flag("FOLIO_SPIN") })
    }
    fn session(&self, model: &Path, threads: usize) -> Result<Session, String> {
        Session::builder(&self.env)
            .map_err(|e| e.to_string())?
            .with_intra_threads(threads.max(1))
            .map_err(|e| e.to_string())?
            .with_inter_threads(1)
            .map_err(|e| e.to_string())?
            .with_memory_pattern(self.mem_pattern)
            .map_err(|e| e.to_string())?
            .with_intra_op_spinning(self.spin)
            .map_err(|e| e.to_string())?
            .with_execution_providers(
                [ort::ep::CPU::default().with_arena_allocator(self.arena).build()])
            .map_err(|e| e.to_string())?
            .commit_from_file(model)
            .map_err(|e| format!("session {}: {e}", model.display()))
    }
}

pub struct YuNetDetector {
    session: Session,
    resizer: Resizer,
    resized: Option<Image<'static>>,
    tensor: Vec<f32>, // reused tensor buffer (round 2)
}
impl YuNetDetector {
    pub fn new(rt: &OrtRuntime, model: &Path, threads: usize) -> Result<Self, String> {
        let session = rt.session(model, threads)?;
        Ok(Self { session, resizer: Resizer::new(), resized: None, tensor: Vec::new() })
    }
    fn detect_inner(&mut self, p: &Preview) -> Result<Vec<Face>, String> {
        let lb = letterbox_geom(p.w, p.h, 640);
        // SIMD resize + BGR tensor fill (pad 114) into reused buffers;
        // TensorRef borrows the tensor buffer, no copy/allocation.
        resize_fir(&mut self.resizer, &mut self.resized, p, lb.new_w, lb.new_h)?;
        yunet_tensor_into(self.resized.as_ref().unwrap().buffer(), &lb, &mut self.tensor);
        let input = TensorRef::from_array_view(([1usize, 3, 640, 640], &*self.tensor))
            .map_err(|e| e.to_string())?;
        let outputs = self.session
            .run(ort::inputs!["input" => input])
            .map_err(|e| e.to_string())?;
        // Borrow output slices directly (no per-head copies).
        let head = |name: &str| -> Result<&[f32], String> {
            let (_, data) = outputs[name].try_extract_tensor::<f32>()
                .map_err(|e| format!("output {name}: {e}"))?;
            Ok(data)
        };
        let mut heads = Vec::new();
        for stride in [8, 16, 32] {
            heads.push((head(&format!("cls_{stride}"))?, head(&format!("obj_{stride}"))?,
                        head(&format!("bbox_{stride}"))?, head(&format!("kps_{stride}"))?));
        }
        // Decode at cache floor; operating conf applies at solve time.
        Ok(yunet_decode(&heads, &lb, p.w, p.h, CACHE_FACE_CONF))
    }
}
impl FaceDetector for YuNetDetector {
    fn detect(&mut self, p: &Preview) -> Result<Vec<Face>, String> {
        self.detect_inner(p)
    }
}

pub struct DFineDetector {
    session: Session,
    resizer: Resizer,
    resized: Option<Image<'static>>,
    tensor: Vec<f32>,
}
impl DFineDetector {
    pub fn new(rt: &OrtRuntime, model: &Path, threads: usize) -> Result<Self, String> {
        let session = rt.session(model, threads)?;
        Ok(Self { session, resizer: Resizer::new(), resized: None, tensor: Vec::new() })
    }
    /// Raw boxes conf>=0.40, ALL classes (cache floor); whitelist +
    /// operating thresholds + union live in select_fallback at solve time.
    fn detect_inner(&mut self, p: &Preview) -> Result<Vec<ObjectBox>, String> {
        // SIMD stretch-resize (as trained) + /255 tensor, reused buffers.
        resize_fir(&mut self.resizer, &mut self.resized, p, 640, 640)?;
        dfine_tensor_into(self.resized.as_ref().unwrap().buffer(), &mut self.tensor);
        let input = TensorRef::from_array_view(([1usize, 3, 640, 640], &*self.tensor))
            .map_err(|e| e.to_string())?;
        let outputs = self.session
            .run(ort::inputs!["pixel_values" => input])
            .map_err(|e| e.to_string())?;
        let (_, logits) = outputs["logits"].try_extract_tensor::<f32>()
            .map_err(|e| e.to_string())?;
        let (_, boxes) = outputs["pred_boxes"].try_extract_tensor::<f32>()
            .map_err(|e| e.to_string())?;
        Ok(dfine_decode(logits, boxes, CACHE_OBJECT_CONF))
    }
}
impl ObjectDetector for DFineDetector {
    fn detect(&mut self, p: &Preview) -> Result<Vec<ObjectBox>, String> {
        self.detect_inner(p)
    }
}
