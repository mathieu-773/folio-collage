#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use image::{DynamicImage, ImageDecoder, ImageReader, Rgba, RgbaImage};
use moxcms::{ColorProfile, Layout, TransformOptions};
use serde::Deserialize;
use std::path::{Path, PathBuf};

/// Pixel-space render plan produced by the TypeScript frontend.
/// Geometry (crop/cover/pan/rotation math) stays in shared/geometry.ts;
/// Rust only executes pixels. See docs/tauri-rust-feasibility.md.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPlan {
    pub width_px: u32,
    pub height_px: u32,
    pub background: [u8; 4],
    pub frames: Vec<PlanFrame>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanFrame {
    pub source_path: String,
    /// Destination rect on the output canvas, px.
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    /// Placed image size before rotation/crop, px (from computeImageTransform).
    pub scaled_width: u32,
    pub scaled_height: u32,
    pub angle_deg: f64,
    pub pan_x: f64,
    pub pan_y: f64,
    pub corner_radius_px: f64,
}

fn exif_orientation(path: &Path) -> u32 {
    let file = match std::fs::File::open(path) { Ok(f) => f, Err(_) => return 1 };
    let mut reader = std::io::BufReader::new(file);
    let exif = match exif::Reader::new().read_from_container(&mut reader) {
        Ok(e) => e,
        Err(_) => return 1,
    };
    exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .unwrap_or(1)
}

fn apply_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// Single decode entry point: EXIF-orient + ICC→sRGB (moxcms).
/// HEIC branch is isolated here so it can swap per-OS later
/// (libheif-rs on Linux, ImageIO/WIC elsewhere). Spike uses the
/// system heif-convert, same as the current Node pipeline's first choice.
pub fn decode_to_srgb(path: &Path) -> Result<RgbaImage, String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let decode_path: PathBuf = if ext == "heic" || ext == "heif" {
        let tmp = std::env::temp_dir().join(format!(
            "folio-heic-{}.png",
            path.file_stem().and_then(|s| s.to_str()).unwrap_or("img")
        ));
        let status = std::process::Command::new("heif-convert")
            .arg(path).arg(&tmp)
            .status()
            .map_err(|e| format!("heif-convert spawn: {e}"))?;
        if !status.success() {
            return Err(format!("heif-convert failed for {}", path.display()));
        }
        tmp
    } else {
        path.to_path_buf()
    };

    let reader = ImageReader::open(&decode_path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let icc = decoder.icc_profile().ok().flatten();
    let img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    let img = if decode_path == path {
        apply_orientation(img, exif_orientation(path))
    } else {
        img // heif-convert already applies orientation
    };

    let rgba = img.to_rgba8();
    let Some(icc) = icc else { return Ok(rgba) };
    let src_profile = ColorProfile::new_from_slice(&icc).map_err(|e| format!("icc parse: {e:?}"))?;
    let dst_profile = ColorProfile::new_srgb();
    let transform = src_profile
        .create_transform_8bit(Layout::Rgb, &dst_profile, Layout::Rgb, TransformOptions::default())
        .map_err(|e| format!("icc transform: {e:?}"))?;
    let (w, h) = rgba.dimensions();
    let mut rgb: Vec<u8> = Vec::with_capacity((w * h * 3) as usize);
    for px in rgba.pixels() { rgb.extend_from_slice(&px.0[..3]); }
    let mut out = vec![0u8; rgb.len()];
    let row = (w * 3) as usize;
    for (s, d) in rgb.chunks_exact(row).zip(out.chunks_exact_mut(row)) {
        transform.transform(s, d).map_err(|e| format!("icc apply: {e:?}"))?;
    }
    let mut result = RgbaImage::new(w, h);
    for (i, px) in result.pixels_mut().enumerate() {
        *px = Rgba([out[i * 3], out[i * 3 + 1], out[i * 3 + 2], rgba.get_pixel((i as u32) % w, (i as u32) / w).0[3]]);
    }
    Ok(result)
}

/// Bilinear rotate with expanded canvas, transparent background.
fn rotate_expand(img: &RgbaImage, angle_deg: f64) -> RgbaImage {
    if angle_deg.abs() < 0.001 { return img.clone(); }
    let (w, h) = img.dimensions();
    let theta = angle_deg.to_radians();
    let (sin, cos) = theta.sin_cos();
    let nw = ((w as f64 * cos.abs()) + (h as f64 * sin.abs())).ceil() as u32;
    let nh = ((w as f64 * sin.abs()) + (h as f64 * cos.abs())).ceil() as u32;
    let mut out = RgbaImage::new(nw, nh);
    let (cx, cy) = (w as f64 / 2.0, h as f64 / 2.0);
    let (ncx, ncy) = (nw as f64 / 2.0, nh as f64 / 2.0);
    for y in 0..nh {
        for x in 0..nw {
            let dx = x as f64 + 0.5 - ncx;
            let dy = y as f64 + 0.5 - ncy;
            // inverse rotation (image y-down, angle clockwise like sharp)
            let sx = dx * cos + dy * sin + cx - 0.5;
            let sy = -dx * sin + dy * cos + cy - 0.5;
            if sx < -0.5 || sy < -0.5 || sx > w as f64 - 0.5 || sy > h as f64 - 0.5 { continue; }
            let x0 = sx.floor().max(0.0) as u32;
            let y0 = sy.floor().max(0.0) as u32;
            let x1 = (x0 + 1).min(w - 1);
            let y1 = (y0 + 1).min(h - 1);
            let fx = (sx - x0 as f64).clamp(0.0, 1.0);
            let fy = (sy - y0 as f64).clamp(0.0, 1.0);
            let mut px = [0f64; 4];
            for (xx, yy, weight) in [
                (x0, y0, (1.0 - fx) * (1.0 - fy)),
                (x1, y0, fx * (1.0 - fy)),
                (x0, y1, (1.0 - fx) * fy),
                (x1, y1, fx * fy),
            ] {
                let p = img.get_pixel(xx, yy).0;
                for c in 0..4 { px[c] += p[c] as f64 * weight; }
            }
            out.put_pixel(x, y, Rgba([px[0] as u8, px[1] as u8, px[2] as u8, px[3] as u8]));
        }
    }
    out
}

fn render_frame(frame: &PlanFrame) -> Result<RgbaImage, String> {
    let src = decode_to_srgb(Path::new(&frame.source_path))?;
    let scaled = image::imageops::resize(
        &src,
        frame.scaled_width.max(1),
        frame.scaled_height.max(1),
        image::imageops::FilterType::Lanczos3,
    );
    let rotated = rotate_expand(&scaled, frame.angle_deg);
    let (rot_w, rot_h) = rotated.dimensions();
    let (fw, fh) = (frame.width as i32, frame.height as i32);
    let desired_left = (rot_w as f64 / 2.0 - frame.pan_x * fw as f64 - fw as f64 / 2.0).round() as i32;
    let desired_top = (rot_h as f64 / 2.0 - frame.pan_y * fh as f64 - fh as f64 / 2.0).round() as i32;
    let mut out = RgbaImage::new(frame.width, frame.height);
    for y in 0..fh {
        for x in 0..fw {
            let sx = desired_left + x;
            let sy = desired_top + y;
            if sx >= 0 && sy >= 0 && (sx as u32) < rot_w && (sy as u32) < rot_h {
                out.put_pixel(x as u32, y as u32, *rotated.get_pixel(sx as u32, sy as u32));
            }
        }
    }
    if frame.corner_radius_px > 0.01 {
        let r = frame.corner_radius_px.min(fw as f64 / 2.0).min(fh as f64 / 2.0);
        for y in 0..frame.height {
            for x in 0..frame.width {
                let dx = (r - x as f64 - 0.5).max(x as f64 + 0.5 - (fw as f64 - r)).max(0.0);
                let dy = (r - y as f64 - 0.5).max(y as f64 + 0.5 - (fh as f64 - r)).max(0.0);
                let dist = (dx * dx + dy * dy).sqrt();
                if dist > r {
                    let alpha = ((r + 0.5 - dist).clamp(0.0, 1.0) * 255.0) as u8;
                    let px = out.get_pixel_mut(x, y);
                    px.0[3] = ((px.0[3] as u32 * alpha as u32) / 255) as u8;
                }
            }
        }
    }
    Ok(out)
}

pub fn render_plan(plan: &RenderPlan, out_path: &Path) -> Result<(), String> {
    let mut canvas = RgbaImage::from_pixel(plan.width_px, plan.height_px, Rgba(plan.background));
    for frame in &plan.frames {
        let buf = render_frame(frame)?;
        image::imageops::overlay(&mut canvas, &buf, frame.left as i64, frame.top as i64);
    }
    // Flatten onto background for JPEG-style output parity with sharp export.
    let bg = Rgba(plan.background);
    for px in canvas.pixels_mut() {
        let a = px.0[3] as u32;
        if a < 255 {
            for c in 0..3 {
                px.0[c] = ((px.0[c] as u32 * a + bg.0[c] as u32 * (255 - a)) / 255) as u8;
            }
            px.0[3] = 255;
        }
    }
    canvas.save(out_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn export_render_plan(plan: RenderPlan, out_path: String) -> Result<(), String> {
    render_plan(&plan, Path::new(&out_path))
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Headless spike mode: folio --export <plan.json> <out.png>
    if args.len() == 4 && args[1] == "--export" {
        let plan_json = std::fs::read_to_string(&args[2]).expect("read plan");
        let plan: RenderPlan = serde_json::from_str(&plan_json).expect("parse plan");
        render_plan(&plan, Path::new(&args[3])).expect("render plan");
        println!("wrote {}", args[3]);
        return;
    }
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![export_render_plan])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
}
