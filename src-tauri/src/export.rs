use crate::media::decode_to_srgb;
use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, ImageEncoder, Rgba, RgbaImage};
use moxcms::ColorProfile;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::Emitter;

// ---------- Render plan (frontend geometry, Rust pixels) ----------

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
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub scaled_width: u32,
    pub scaled_height: u32,
    pub angle_deg: f64,
    pub pan_x: f64,
    pub pan_y: f64,
    pub corner_radius_px: f64,
    #[serde(default)]
    pub mirror: bool,
}

fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}


// ---------- Render plan execution ----------

fn lanczos3_kernel(x: f64) -> f64 {
    if x == 0.0 {
        return 1.0;
    }
    if x.abs() >= 3.0 {
        return 0.0;
    }
    let px = std::f64::consts::PI * x;
    (px.sin() / px) * ((px / 3.0).sin() / (px / 3.0))
}

/// Rotate with expanded canvas, Lanczos3-kernel sampling (premultiplied alpha).
fn rotate_expand(img: &RgbaImage, angle_deg: f64) -> RgbaImage {
    if angle_deg.abs() < 0.001 {
        return img.clone();
    }
    let (w, h) = img.dimensions();
    let theta = angle_deg.to_radians();
    let (sin, cos) = theta.sin_cos();
    let nw = ((w as f64 * cos.abs()) + (h as f64 * sin.abs()) - 1e-9).max(1.0).ceil() as u32;
    let nh = ((w as f64 * sin.abs()) + (h as f64 * cos.abs()) - 1e-9).max(1.0).ceil() as u32;
    let mut out = RgbaImage::new(nw, nh);
    let (cx, cy) = (w as f64 / 2.0, h as f64 / 2.0);
    let (ncx, ncy) = (nw as f64 / 2.0, nh as f64 / 2.0);
    for y in 0..nh {
        for x in 0..nw {
            let dx = x as f64 + 0.5 - ncx;
            let dy = y as f64 + 0.5 - ncy;
            let sx = dx * cos + dy * sin + cx - 0.5;
            let sy = -dx * sin + dy * cos + cy - 0.5;
            if sx < -3.0 || sy < -3.0 || sx > w as f64 + 2.0 || sy > h as f64 + 2.0 {
                continue;
            }
            let x0 = (sx - 2.0).floor() as i32;
            let y0 = (sy - 2.0).floor() as i32;
            let mut acc = [0f64; 4];
            let mut wsum = 0f64;
            for yy in y0..y0 + 6 {
                let wy = lanczos3_kernel(sy - yy as f64);
                if wy == 0.0 {
                    continue;
                }
                for xx in x0..x0 + 6 {
                    let weight = wy * lanczos3_kernel(sx - xx as f64);
                    if weight == 0.0 {
                        continue;
                    }
                    wsum += weight;
                    if xx >= 0 && yy >= 0 && (xx as u32) < w && (yy as u32) < h {
                        let p = img.get_pixel(xx as u32, yy as u32).0;
                        let a = p[3] as f64 / 255.0;
                        acc[0] += p[0] as f64 * a * weight;
                        acc[1] += p[1] as f64 * a * weight;
                        acc[2] += p[2] as f64 * a * weight;
                        acc[3] += p[3] as f64 * weight;
                    }
                }
            }
            if wsum.abs() < 1e-9 {
                continue;
            }
            let alpha = (acc[3] / wsum).clamp(0.0, 255.0);
            let unpremul = |v: f64| -> u8 {
                if alpha <= 0.5 {
                    0
                } else {
                    ((v / wsum) * 255.0 / alpha).clamp(0.0, 255.0) as u8
                }
            };
            out.put_pixel(
                x,
                y,
                Rgba([unpremul(acc[0]), unpremul(acc[1]), unpremul(acc[2]), alpha as u8]),
            );
        }
    }
    out
}

fn resize_exact_simd(resizer: &mut Resizer, src: &RgbaImage, nw: u32, nh: u32) -> Result<RgbaImage, String> {
    let nw = nw.max(1);
    let nh = nh.max(1);
    let (w, h) = src.dimensions();
    if w == nw && h == nh {
        return Ok(src.clone());
    }
    let src_view = ImageRef::new(w, h, src.as_raw(), PixelType::U8x4).map_err(|e| e.to_string())?;
    let mut dst = Image::new(nw, nh, PixelType::U8x4);
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    resizer.resize(&src_view, &mut dst, &opts).map_err(|e| e.to_string())?;
    RgbaImage::from_raw(nw, nh, dst.into_vec()).ok_or_else(|| "resize buffer mismatch".into())
}

/// Fast lossless orthogonal rotation matching `rotate_expand` sign conventions;
/// falls back to Lanczos3 `rotate_expand` for arbitrary fine angles.
fn rotate_frame_image(img: RgbaImage, angle_deg: f64) -> RgbaImage {
    let norm = angle_deg.rem_euclid(360.0);
    if norm < 0.001 || (360.0 - norm) < 0.001 {
        img
    } else if (norm - 90.0).abs() < 0.001 {
        image::imageops::rotate90(&img)
    } else if (norm - 180.0).abs() < 0.001 {
        image::imageops::rotate180(&img)
    } else if (norm - 270.0).abs() < 0.001 {
        image::imageops::rotate270(&img)
    } else {
        rotate_expand(&img, angle_deg)
    }
}

fn render_frame_with_resizer(frame: &PlanFrame, resizer: &mut Resizer) -> Result<RgbaImage, String> {
    let src = decode_to_srgb(Path::new(&frame.source_path))?;
    let mut scaled = resize_exact_simd(resizer, &src, frame.scaled_width, frame.scaled_height)?;
    drop(src);
    if frame.mirror {
        image::imageops::flip_horizontal_in_place(&mut scaled);
    }
    let rotated = rotate_frame_image(scaled, frame.angle_deg);
    let (rot_w, rot_h) = (rotated.width() as i32, rotated.height() as i32);
    let (fw, fh) = (frame.width as i32, frame.height as i32);
    let desired_left = (rot_w as f64 / 2.0 - frame.pan_x * fw as f64 - fw as f64 / 2.0).round() as i32;
    let desired_top = (rot_h as f64 / 2.0 - frame.pan_y * fh as f64 - fh as f64 / 2.0).round() as i32;
    let mut out = RgbaImage::new(frame.width, frame.height);
    let copy_x0 = (-desired_left).max(0).min(fw);
    let copy_x1 = (rot_w - desired_left).max(0).min(fw);
    let copy_y0 = (-desired_top).max(0).min(fh);
    let copy_y1 = (rot_h - desired_top).max(0).min(fh);
    if copy_x1 > copy_x0 && copy_y1 > copy_y0 {
        let src_raw = rotated.as_raw();
        let dst_raw = out.as_mut();
        let src_stride = rot_w as usize * 4;
        let dst_stride = fw as usize * 4;
        let row_bytes = (copy_x1 - copy_x0) as usize * 4;
        for y in copy_y0..copy_y1 {
            let sy = (desired_top + y) as usize;
            let sx = (desired_left + copy_x0) as usize;
            let src_start = sy * src_stride + sx * 4;
            let dst_start = y as usize * dst_stride + copy_x0 as usize * 4;
            dst_raw[dst_start..dst_start + row_bytes]
                .copy_from_slice(&src_raw[src_start..src_start + row_bytes]);
        }
    }
    apply_squircle_mask(&mut out, frame.corner_radius_px);
    Ok(out)
}

/// Apply an Apple-style G2/G3 continuous corner (superellipse n = 4, reach 1.6 * r)
/// alpha mask with analytical gradient anti-aliasing matching `shared/squircle.ts`.
fn apply_squircle_mask(out: &mut RgbaImage, corner_radius_px: f64) {
    if corner_radius_px <= 0.01 {
        return;
    }
    let fw = out.width();
    let fh = out.height();
    let a = (corner_radius_px * 1.6)
        .min(fw as f64 / 2.0)
        .min(fh as f64 / 2.0);
    if a <= 0.5 {
        return;
    }
    let a4 = a.powi(4);
    let band = -4.0 * a.powi(3);
    for y in 0..fh {
        let py = y as f64 + 0.5;
        let v = (a - py).max(py - (fh as f64 - a)).max(0.0);
        if v <= 0.0 {
            continue;
        }
        let v2 = v * v;
        let v4 = v2 * v2;
        let v6 = v4 * v2;
        for x in 0..fw {
            let px = x as f64 + 0.5;
            let u = (a - px).max(px - (fw as f64 - a)).max(0.0);
            if u <= 0.0 {
                continue;
            }
            let u2 = u * u;
            let u4 = u2 * u2;
            let f = u4 + v4 - a4;
            if f > band {
                let grad = 4.0 * (u4 * u2 + v6).sqrt();
                let dist = if grad > 1e-9 { f / grad } else { 0.0 };
                if dist > -0.5 {
                    let cov = (0.5 - dist).clamp(0.0, 1.0);
                    let alpha = (cov * 255.0).round() as u8;
                    let p = out.get_pixel_mut(x, y);
                    p.0[3] = ((p.0[3] as u32 * alpha as u32) / 255) as u8;
                }
            }
        }
    }
}

/// Bounds-clipped RGBA composite with fast opaque pixel copy.
fn composite_rgba(canvas: &mut RgbaImage, overlay: &RgbaImage, left: i32, top: i32) {
    let cw = canvas.width() as i32;
    let ch = canvas.height() as i32;
    let ow = overlay.width() as i32;
    let oh = overlay.height() as i32;
    let x0 = (-left).max(0).min(ow);
    let y0 = (-top).max(0).min(oh);
    let x1 = (cw - left).max(0).min(ow);
    let y1 = (ch - top).max(0).min(oh);
    if x1 <= x0 || y1 <= y0 {
        return;
    }
    let dst_stride = cw as usize * 4;
    let src_stride = ow as usize * 4;
    let dst_raw = canvas.as_mut();
    let src_raw = overlay.as_raw();
    for sy in y0..y1 {
        let dy = (top + sy) as usize;
        let mut si = sy as usize * src_stride + x0 as usize * 4;
        let mut di = dy * dst_stride + (left + x0) as usize * 4;
        for _ in x0..x1 {
            let sa = src_raw[si + 3] as u32;
            if sa == 255 {
                dst_raw[di..di + 4].copy_from_slice(&src_raw[si..si + 4]);
            } else if sa > 0 {
                let da = dst_raw[di + 3] as u32;
                let inv = 255 - sa;
                let out_a = sa + (da * inv) / 255;
                if out_a > 0 {
                    for c in 0..3 {
                        let num = src_raw[si + c] as u32 * sa
                            + (dst_raw[di + c] as u32 * da * inv) / 255;
                        dst_raw[di + c] = (num / out_a).min(255) as u8;
                    }
                    dst_raw[di + 3] = out_a.min(255) as u8;
                }
            }
            si += 4;
            di += 4;
        }
    }
}

pub fn render_plan_buffer_with_progress(
    plan: &RenderPlan,
    on_frame_done: &(dyn Fn() + Sync),
) -> Result<RgbaImage, String> {
    let mut canvas = RgbaImage::from_pixel(plan.width_px, plan.height_px, Rgba(plan.background));
    let count = plan.frames.len();
    if count == 0 {
        return Ok(canvas);
    }
    if count == 1 {
        let mut resizer = Resizer::new();
        let buf = render_frame_with_resizer(&plan.frames[0], &mut resizer)?;
        on_frame_done();
        composite_rgba(&mut canvas, &buf, plan.frames[0].left, plan.frames[0].top);
    } else {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2)
            .clamp(1, 4)
            .min(count);
        let next_idx = AtomicUsize::new(0);
        let aborted = AtomicBool::new(false);
        let first_err: Mutex<Option<String>> = Mutex::new(None);
        let slots: Mutex<Vec<Option<RgbaImage>>> = Mutex::new((0..count).map(|_| None).collect());

        std::thread::scope(|s| {
            for _ in 0..workers {
                let frames = &plan.frames;
                let next_idx = &next_idx;
                let aborted = &aborted;
                let first_err = &first_err;
                let slots = &slots;
                s.spawn(move || {
                    let mut resizer = Resizer::new();
                    loop {
                        if aborted.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= count {
                            break;
                        }
                        match render_frame_with_resizer(&frames[idx], &mut resizer) {
                            Ok(buf) => {
                                if let Ok(mut guard) = slots.lock() {
                                    guard[idx] = Some(buf);
                                }
                                on_frame_done();
                            }
                            Err(e) => {
                                aborted.store(true, Ordering::Relaxed);
                                if let Ok(mut err_guard) = first_err.lock() {
                                    if err_guard.is_none() {
                                        *err_guard = Some(e);
                                    }
                                }
                                break;
                            }
                        }
                    }
                });
            }
        });

        if let Some(err) = first_err.into_inner().ok().flatten() {
            return Err(err);
        }
        let rendered = slots.into_inner().map_err(|_| "render slot lock poisoned".to_string())?;
        for (frame, maybe_buf) in plan.frames.iter().zip(rendered.into_iter()) {
            if let Some(buf) = maybe_buf {
                composite_rgba(&mut canvas, &buf, frame.left, frame.top);
            }
        }
    }
    if plan.background[3] < 255 {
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
    }
    Ok(canvas)
}

pub fn render_plan_buffer(plan: &RenderPlan) -> Result<RgbaImage, String> {
    render_plan_buffer_with_progress(plan, &|| {})
}

pub fn render_plan(plan: &RenderPlan, out_path: &Path) -> Result<(), String> {
    let canvas = render_plan_buffer(plan)?;
    let fmt = image::ImageFormat::from_path(out_path).unwrap_or(image::ImageFormat::Png);
    let mut bytes = Vec::new();
    canvas
        .write_to(&mut std::io::Cursor::new(&mut bytes), fmt)
        .map_err(|e| e.to_string())?;
    crate::media::write_atomic(out_path, &bytes)
}

fn srgb_icc() -> Option<&'static [u8]> {
    static ICC: OnceLock<Option<Vec<u8>>> = OnceLock::new();
    ICC.get_or_init(|| ColorProfile::new_srgb().encode().ok()).as_deref()
}

fn encode_jpeg(
    img: &RgbaImage,
    quality: u8,
    chroma_subsampling: Option<&str>,
) -> Result<Vec<u8>, String> {
    let w = u16::try_from(img.width())
        .map_err(|_| format!("JPEG width {} exceeds 65535", img.width()))?;
    let h = u16::try_from(img.height())
        .map_err(|_| format!("JPEG height {} exceeds 65535", img.height()))?;
    let mut buf: Vec<u8> = Vec::new();
    let mut enc = jpeg_encoder::Encoder::new(&mut buf, quality.clamp(1, 100));
    let sampling = if chroma_subsampling == Some("4:2:0") {
        jpeg_encoder::SamplingFactor::R_4_2_0
    } else {
        jpeg_encoder::SamplingFactor::R_4_4_4
    };
    enc.set_sampling_factor(sampling);
    if let Some(icc) = srgb_icc() {
        let _ = enc.add_icc_profile(icc);
    }
    // render_plan_buffer has already composited alpha onto background; ColorType::Rgba ignores alpha and writes 3-component YCbCr without cloning/converting the full-res canvas.
    enc.encode(img.as_raw(), w, h, jpeg_encoder::ColorType::Rgba)
        .map_err(|e| e.to_string())?;
    Ok(buf)
}

/// Minimal single-page PDF embedding a JPEG at exact physical mm size.
fn make_pdf(jpeg: &[u8], width_px: u32, height_px: u32, page_w_mm: f64, page_h_mm: f64) -> Vec<u8> {
    let pt_w = page_w_mm / 25.4 * 72.0;
    let pt_h = page_h_mm / 25.4 * 72.0;
    let content = format!("q {pt_w:.2} 0 0 {pt_h:.2} 0 0 cm /Im0 Do Q\n");
    let mut out: Vec<u8> = Vec::new();
    let mut offsets: Vec<usize> = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let obj = |out: &mut Vec<u8>, offsets: &mut Vec<usize>, body: &[u8]| {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", offsets.len()).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    };
    obj(&mut out, &mut offsets, b"<< /Type /Catalog /Pages 2 0 R >>");
    obj(&mut out, &mut offsets, b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    obj(
        &mut out,
        &mut offsets,
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {pt_w:.2} {pt_h:.2}] \
             /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>"
        )
        .as_bytes(),
    );
    // Image XObject (binary stream)
    offsets.push(out.len());
    out.extend_from_slice(
        format!(
            "4 0 obj\n<< /Type /XObject /Subtype /Image /Width {width_px} /Height {height_px} \
             /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            jpeg.len()
        )
        .as_bytes(),
    );
    out.extend_from_slice(jpeg);
    out.extend_from_slice(b"\nendstream\nendobj\n");
    obj(
        &mut out,
        &mut offsets,
        format!("<< /Length {} >>\nstream\n{}endstream", content.len(), content).as_bytes(),
    );
    let xref_pos = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
    out.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
            offsets.len() + 1
        )
        .as_bytes(),
    );
    out
}

/// Embed print density so other software knows the physical size.
/// JPEG: JFIF APP0 density (units=1, dots/inch). PNG: pHYs chunk
/// (pixels/metre, unit=1). TIFF: XResolution/YResolution/ResolutionUnit.
fn jpeg_set_dpi(mut bytes: Vec<u8>, dpi: f64) -> Vec<u8> {
    let d = dpi.round().clamp(1.0, 65535.0) as u16;
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return bytes;
    }
    // Existing JFIF APP0 right after SOI? Patch density fields in place.
    if bytes.len() >= 18
        && bytes[2] == 0xFF
        && bytes[3] == 0xE0
        && &bytes[6..11] == b"JFIF\0"
    {
        bytes[13] = 1; // units: dots per inch
        bytes[14..16].copy_from_slice(&d.to_be_bytes());
        bytes[16..18].copy_from_slice(&d.to_be_bytes());
        return bytes;
    }
    // Insert a JFIF APP0 segment after SOI.
    let mut seg = vec![0xFF, 0xE0, 0x00, 0x10];
    seg.extend_from_slice(b"JFIF\0");
    seg.extend_from_slice(&[1, 1, 1]); // version 1.1, units=dpi
    seg.extend_from_slice(&d.to_be_bytes());
    seg.extend_from_slice(&d.to_be_bytes());
    seg.extend_from_slice(&[0, 0]); // no thumbnail
    bytes.splice(2..2, seg);
    bytes
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

fn png_set_dpi(bytes: Vec<u8>, dpi: f64) -> Vec<u8> {
    if bytes.len() < 8 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
        return bytes;
    }
    let ppm = (dpi / 0.0254).round().clamp(1.0, u32::MAX as f64) as u32;
    let mut chunk_data = Vec::new();
    chunk_data.extend_from_slice(b"pHYs");
    chunk_data.extend_from_slice(&ppm.to_be_bytes());
    chunk_data.extend_from_slice(&ppm.to_be_bytes());
    chunk_data.push(1); // unit: metre
    let mut chunk = Vec::new();
    chunk.extend_from_slice(&9u32.to_be_bytes());
    chunk.extend_from_slice(&chunk_data);
    chunk.extend_from_slice(&crc32(&chunk_data).to_be_bytes());
    // Walk chunks: replace existing pHYs, else insert right after IHDR.
    let mut out = bytes[0..8].to_vec();
    let mut pos = 8usize;
    let mut inserted = false;
    while pos + 8 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let name = &bytes[pos + 4..pos + 8];
        let total = 12 + len;
        if pos + total > bytes.len() {
            break;
        }
        if name == b"pHYs" {
            if !inserted {
                out.extend_from_slice(&chunk);
                inserted = true;
            }
        } else {
            out.extend_from_slice(&bytes[pos..pos + total]);
            if name == b"IHDR" && !inserted {
                out.extend_from_slice(&chunk);
                inserted = true;
            }
        }
        pos += total;
        if name == b"IEND" {
            break;
        }
    }
    out.extend_from_slice(&bytes[pos..]);
    out
}

fn tiff_set_dpi(bytes: Vec<u8>, dpi: f64) -> Vec<u8> {
    // Append XResolution/YResolution/ResolutionUnit by writing a new IFD0
    // at EOF (old entry value offsets stay valid, original bytes untouched)
    // and pointing the header at it.
    if bytes.len() < 8 {
        return bytes;
    }
    let le = match &bytes[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return bytes,
    };
    let u16at = |b: &[u8], o: usize| -> u16 {
        let v = [b[o], b[o + 1]];
        if le { u16::from_le_bytes(v) } else { u16::from_be_bytes(v) }
    };
    let u32at = |b: &[u8], o: usize| -> u32 {
        let v = [b[o], b[o + 1], b[o + 2], b[o + 3]];
        if le { u32::from_le_bytes(v) } else { u32::from_be_bytes(v) }
    };
    if u16at(&bytes, 2) != 42 {
        return bytes;
    }
    let ifd_off = u32at(&bytes, 4) as usize;
    if ifd_off + 2 > bytes.len() {
        return bytes;
    }
    let count = u16at(&bytes, ifd_off) as usize;
    if ifd_off + 2 + count * 12 + 4 > bytes.len() {
        return bytes;
    }
    let mut entries: Vec<[u8; 12]> = (0..count)
        .map(|i| {
            let s = ifd_off + 2 + i * 12;
            bytes[s..s + 12].try_into().unwrap()
        })
        .filter(|e: &[u8; 12]| !matches!(u16at(e, 0), 282 | 283 | 296))
        .collect();
    let w16 = |v: u16| if le { v.to_le_bytes() } else { v.to_be_bytes() };
    let w32 = |v: u32| if le { v.to_le_bytes() } else { v.to_be_bytes() };
    let d = dpi.round().clamp(1.0, u32::MAX as f64) as u32;
    let mut out = bytes;
    if out.len() % 2 == 1 {
        out.push(0);
    }
    // Rationals first (dpi/1 for X and Y), then the new IFD.
    let xres_off = out.len() as u32;
    out.extend_from_slice(&w32(d));
    out.extend_from_slice(&w32(1));
    let yres_off = out.len() as u32;
    out.extend_from_slice(&w32(d));
    out.extend_from_slice(&w32(1));
    let new_ifd_off = out.len() as u32;
    for (tag, typ, cnt, val) in [
        (282u16, 5u16, 1u32, xres_off), // XResolution RATIONAL
        (283, 5, 1, yres_off),          // YResolution RATIONAL
        (296, 3, 1, 2),                 // ResolutionUnit SHORT = inch
    ] {
        let mut e = [0u8; 12];
        e[0..2].copy_from_slice(&w16(tag));
        e[2..4].copy_from_slice(&w16(typ));
        e[4..8].copy_from_slice(&w32(cnt));
        if typ == 3 {
            e[8..10].copy_from_slice(&w16(val as u16));
        } else {
            e[8..12].copy_from_slice(&w32(val));
        }
        entries.push(e);
    }
    entries.sort_by_key(|e| u16at(e, 0));
    out.extend_from_slice(&w16(entries.len() as u16));
    for e in &entries {
        out.extend_from_slice(e);
    }
    out.extend_from_slice(&w32(0)); // no next IFD
    out[4..8].copy_from_slice(&w32(new_ifd_off));
    out
}

fn encode_export(
    img: &RgbaImage,
    format: &str,
    quality: u8,
    dpi: f64,
    page_w_mm: f64,
    page_h_mm: f64,
    chroma_subsampling: Option<&str>,
) -> Result<Vec<u8>, String> {
    let mut buf: Vec<u8> = Vec::new();
    match format {
        "jpeg" | "jpg" => Ok(jpeg_set_dpi(encode_jpeg(img, quality, chroma_subsampling)?, dpi)),
        "png" => {
            let mut enc = image::codecs::png::PngEncoder::new(&mut buf);
            if let Some(icc) = srgb_icc() {
                let _ = enc.set_icc_profile(icc.to_vec());
            }
            enc.write_image(
                img.as_raw(),
                img.width(),
                img.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| e.to_string())?;
            Ok(png_set_dpi(buf, dpi))
        }
        "webp" => {
            // Lossy via libwebp when the webp-lossy feature is on
            // (quality 100 = lossless); otherwise image crate lossless.
            #[cfg(feature = "webp-lossy")]
            {
                let enc = webp::Encoder::from_rgba(img.as_raw(), img.width(), img.height());
                let mem = if quality >= 100 {
                    enc.encode_lossless()
                } else {
                    enc.encode(quality.clamp(1, 99) as f32)
                };
                if !mem.is_empty() {
                    return Ok(mem.to_vec());
                }
                // fall through to lossless on encoder failure
            }
            let enc = image::codecs::webp::WebPEncoder::new_lossless(&mut buf);
            enc.write_image(
                img.as_raw(),
                img.width(),
                img.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| e.to_string())?;
            Ok(buf)
        }
        "tiff" | "tif" => {
            let rgb = DynamicImage::ImageRgba8(img.clone()).to_rgb8();
            let mut cursor = std::io::Cursor::new(&mut buf);
            let mut enc = image::codecs::tiff::TiffEncoder::new(&mut cursor);
            if let Some(icc) = srgb_icc() {
                let _ = enc.set_icc_profile(icc.to_vec());
            }
            enc.write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| e.to_string())?;
            drop(cursor);
            Ok(tiff_set_dpi(buf, dpi))
        }
        "pdf" => {
            let jpeg = jpeg_set_dpi(encode_jpeg(img, quality.max(92), Some("4:4:4"))?, dpi);
            Ok(make_pdf(&jpeg, img.width(), img.height(), page_w_mm, page_h_mm))
        }
        other => Err(format!("Unsupported export format: {other}")),
    }
}

fn sanitize_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let trimmed = cleaned.trim_matches('-').to_string();
    if trimmed.is_empty() { "page".into() } else { trimmed }
}

fn format_ext(format: &str) -> &'static str {
    match format {
        "jpeg" | "jpg" => "jpg",
        "png" => "png",
        "webp" => "webp",
        "tiff" | "tif" => "tif",
        "pdf" => "pdf",
        _ => "jpg",
    }
}


// ---------- Tauri commands ----------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub saved_path: String,
    pub width_px: u32,
    pub height_px: u32,
}

pub fn export_plan_sync(
    plan: RenderPlan,
    out_path: String,
    format: String,
    quality: u8,
    dpi: f64,
    page_width_mm: f64,
    page_height_mm: f64,
    chroma_subsampling: Option<String>,
) -> Result<ExportResult, String> {
    let img = render_plan_buffer(&plan)?;
    let bytes = encode_export(
        &img,
        &format,
        quality,
        dpi,
        page_width_mm,
        page_height_mm,
        chroma_subsampling.as_deref(),
    )?;
    crate::media::write_atomic(Path::new(&out_path), &bytes)?;
    Ok(ExportResult {
        saved_path: out_path,
        width_px: img.width(),
        height_px: img.height(),
    })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub export_id: String,
    pub stage: &'static str,
    pub completed_frames: usize,
    pub total_frames: usize,
    pub current_page: usize,
    pub total_pages: usize,
    pub page_name: String,
}

fn emit_export_progress(
    app: &tauri::AppHandle,
    export_id: Option<&str>,
    stage: &'static str,
    completed_frames: usize,
    total_frames: usize,
    current_page: usize,
    total_pages: usize,
    page_name: &str,
) {
    let Some(id) = export_id else {
        return;
    };
    let _ = app.emit(
        "export-progress",
        ExportProgress {
            export_id: id.to_string(),
            stage,
            completed_frames,
            total_frames,
            current_page,
            total_pages,
            page_name: page_name.to_string(),
        },
    );
}

#[tauri::command]
pub async fn export_plan(
    app: tauri::AppHandle,
    plan: RenderPlan,
    out_path: String,
    format: String,
    quality: u8,
    dpi: f64,
    page_width_mm: f64,
    page_height_mm: f64,
    chroma_subsampling: Option<String>,
    export_id: Option<String>,
) -> Result<ExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = expand_tilde(&out_path);
        let dest_str = dest.to_string_lossy().to_string();
        let total_frames = plan.frames.len();
        let completed = AtomicUsize::new(0);
        emit_export_progress(&app, export_id.as_deref(), "rendering", 0, total_frames, 1, 1, "");
        let img = render_plan_buffer_with_progress(&plan, &|| {
            let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
            emit_export_progress(&app, export_id.as_deref(), "rendering", done, total_frames, 1, 1, "");
        })?;
        emit_export_progress(&app, export_id.as_deref(), "encoding", total_frames, total_frames, 1, 1, "");
        let bytes = encode_export(
            &img,
            &format,
            quality,
            dpi,
            page_width_mm,
            page_height_mm,
            chroma_subsampling.as_deref(),
        )?;
        crate::media::write_atomic(&dest, &bytes)?;
        Ok(ExportResult {
            saved_path: dest_str,
            width_px: img.width(),
            height_px: img.height(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchPage {
    pub name: String,
    pub plan: RenderPlan,
    #[serde(default)]
    pub page_width_mm: Option<f64>,
    #[serde(default)]
    pub page_height_mm: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResult {
    pub saved_path: String,
    pub page_count: usize,
}

#[tauri::command]
pub async fn export_batch(
    app: tauri::AppHandle,
    plans: Vec<BatchPage>,
    out_path: String,
    format: String,
    quality: u8,
    dpi: f64,
    page_width_mm: f64,
    page_height_mm: f64,
    chroma_subsampling: Option<String>,
    export_id: Option<String>,
) -> Result<BatchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = expand_tilde(&out_path);
        let dest_str = dest.to_string_lossy().to_string();
        if let Some(parent) = dest.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        let tmp = crate::media::unique_tmp_path(&dest);
        let total_pages = plans.len();
        let total_frames: usize = plans.iter().map(|p| p.plan.frames.len()).sum();
        let completed = AtomicUsize::new(0);
        // JPEG/PNG/WebP/PDF are already compressed; only TIFF benefits from ZIP deflate.
        let method = match format.as_str() {
            "tiff" | "tif" => zip::CompressionMethod::Deflated,
            _ => zip::CompressionMethod::Stored,
        };
        let build = (|| -> Result<(), String> {
            let file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
            let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
            let options = zip::write::SimpleFileOptions::default().compression_method(method);
            let ext = format_ext(&format);
            for (i, page) in plans.iter().enumerate() {
                let page_num = i + 1;
                emit_export_progress(
                    &app,
                    export_id.as_deref(),
                    "rendering",
                    completed.load(Ordering::Relaxed),
                    total_frames,
                    page_num,
                    total_pages,
                    &page.name,
                );
                let img = render_plan_buffer_with_progress(&page.plan, &|| {
                    let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                    emit_export_progress(
                        &app,
                        export_id.as_deref(),
                        "rendering",
                        done,
                        total_frames,
                        page_num,
                        total_pages,
                        &page.name,
                    );
                })?;
                emit_export_progress(
                    &app,
                    export_id.as_deref(),
                    "encoding",
                    completed.load(Ordering::Relaxed),
                    total_frames,
                    page_num,
                    total_pages,
                    &page.name,
                );
                let pw = page.page_width_mm.unwrap_or(page_width_mm);
                let ph = page.page_height_mm.unwrap_or(page_height_mm);
                let bytes = encode_export(
                    &img,
                    &format,
                    quality,
                    dpi,
                    pw,
                    ph,
                    chroma_subsampling.as_deref(),
                )?;
                let entry = format!("{:02}-{}.{}", page_num, sanitize_name(&page.name), ext);
                zip.start_file(entry, options).map_err(|e| e.to_string())?;
                zip.write_all(&bytes).map_err(|e| e.to_string())?;
            }
            emit_export_progress(
                &app,
                export_id.as_deref(),
                "packaging",
                total_frames,
                total_frames,
                total_pages,
                total_pages,
                "",
            );
            let mut inner = zip.finish().map_err(|e| e.to_string())?;
            inner.flush().map_err(|e| e.to_string())?;
            inner.get_ref().sync_all().map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(e) = build {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        std::fs::rename(&tmp, &dest).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        Ok(BatchResult { saved_path: dest_str, page_count: total_pages })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_render_plan(plan: RenderPlan, out_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || render_plan(&plan, Path::new(&out_path)))
        .await
        .map_err(|e| e.to_string())?
}


#[cfg(test)]
mod dpi_tests {
    use super::*;

    fn test_img() -> RgbaImage {
        RgbaImage::from_pixel(16, 12, Rgba([200, 30, 30, 255]))
    }

    fn jpeg_sof_sampling_factors(bytes: &[u8]) -> Vec<u8> {
        assert!(bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8, "SOI marker");
        let mut pos = 2usize;
        while pos + 4 <= bytes.len() {
            assert_eq!(bytes[pos], 0xFF, "expected marker prefix at {pos}");
            while pos < bytes.len() && bytes[pos] == 0xFF {
                pos += 1;
            }
            if pos >= bytes.len() {
                break;
            }
            let marker = bytes[pos];
            pos += 1;
            if marker == 0xD9 || marker == 0xDA {
                break; // EOI or SOS (entropy data follows)
            }
            if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
                continue; // standalone markers
            }
            let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
            assert!(seg_len >= 2 && pos + seg_len <= bytes.len(), "valid segment length");
            let payload = &bytes[pos + 2..pos + seg_len];
            if marker == 0xC0 || marker == 0xC2 {
                let ncomp = payload[5] as usize;
                return (0..ncomp).map(|i| payload[6 + i * 3 + 1]).collect();
            }
            pos += seg_len;
        }
        panic!("SOF0/SOF2 marker not found in JPEG");
    }

    #[test]
    fn jpeg_has_jfif_density_300() {
        let b = encode_export(&test_img(), "jpeg", 90, 300.0, 297.0, 210.0, None).unwrap();
        assert_eq!(&b[0..2], &[0xFF, 0xD8]);
        let pos = b.windows(5).position(|w| w == b"JFIF\0").expect("JFIF APP0");
        assert_eq!(b[pos + 7], 1, "units = dots per inch");
        assert_eq!(u16::from_be_bytes([b[pos + 8], b[pos + 9]]), 300);
        assert_eq!(u16::from_be_bytes([b[pos + 10], b[pos + 11]]), 300);
        // Still decodes.
        assert!(image::load_from_memory(&b).is_ok());
    }

    #[test]
    fn jpeg_chroma_444_vs_420() {
        let img = test_img();
        let b444 =
            encode_export(&img, "jpeg", 92, 300.0, 297.0, 210.0, Some("4:4:4")).unwrap();
        let b420 =
            encode_export(&img, "jpeg", 92, 300.0, 297.0, 210.0, Some("4:2:0")).unwrap();

        assert_eq!(jpeg_sof_sampling_factors(&b444), vec![0x11, 0x11, 0x11]);
        assert_eq!(jpeg_sof_sampling_factors(&b420), vec![0x22, 0x11, 0x11]);

        for b in [&b444, &b420] {
            let pos = b.windows(5).position(|w| w == b"JFIF\0").expect("JFIF APP0");
            assert_eq!(b[pos + 7], 1, "units = dots per inch");
            assert_eq!(u16::from_be_bytes([b[pos + 8], b[pos + 9]]), 300);
            assert_eq!(u16::from_be_bytes([b[pos + 10], b[pos + 11]]), 300);
            assert!(
                b.windows(12).any(|w| w == b"ICC_PROFILE\0"),
                "embedded sRGB ICC profile"
            );
            let decoded = image::load_from_memory(b).expect("valid JPEG");
            assert_eq!((decoded.width(), decoded.height()), (img.width(), img.height()));
        }
    }

    #[test]
    fn png_has_phys_chunk_300dpi() {
        let b = encode_export(&test_img(), "png", 90, 300.0, 297.0, 210.0, None).unwrap();
        let pos = b.windows(4).position(|w| w == b"pHYs").expect("pHYs chunk");
        let ppm = u32::from_be_bytes(b[pos + 4..pos + 8].try_into().unwrap());
        assert_eq!(ppm, 11811); // 300 / 0.0254
        assert_eq!(b[pos + 12], 1, "unit = metre");
        let crc = u32::from_be_bytes(b[pos + 13..pos + 17].try_into().unwrap());
        assert_eq!(crc, crc32(&b[pos..pos + 13]));
        assert!(image::load_from_memory(&b).is_ok());
    }

    #[test]
    fn tiff_has_resolution_tags_300() {
        let b = encode_export(&test_img(), "tiff", 90, 300.0, 297.0, 210.0, None).unwrap();
        let le = &b[0..2] == b"II";
        let u16at = |o: usize| {
            let v = [b[o], b[o + 1]];
            if le { u16::from_le_bytes(v) } else { u16::from_be_bytes(v) }
        };
        let u32at = |o: usize| {
            let v: [u8; 4] = b[o..o + 4].try_into().unwrap();
            if le { u32::from_le_bytes(v) } else { u32::from_be_bytes(v) }
        };
        let ifd = u32at(4) as usize;
        let count = u16at(ifd) as usize;
        let mut found = std::collections::HashMap::new();
        for i in 0..count {
            let e = ifd + 2 + i * 12;
            found.insert(u16at(e), e);
        }
        for tag in [282u16, 283] {
            let e = found[&tag];
            assert_eq!(u16at(e + 2), 5, "RATIONAL");
            let off = u32at(e + 8) as usize;
            assert_eq!(u32at(off), 300);
            assert_eq!(u32at(off + 4), 1);
        }
        let e = found[&296];
        assert_eq!(u16at(e + 8), 2, "ResolutionUnit = inch");
        assert!(image::load_from_memory(&b).is_ok());
    }
}

#[cfg(test)]
mod webp_tests {
    use super::*;

    #[test]
    fn webp_lossy_smaller_and_decodes() {
        // Noisy gradient: lossless is big, lossy q80 much smaller.
        let mut img = RgbaImage::new(256, 256);
        for (x, y, p) in img.enumerate_pixels_mut() {
            let mut h = x.wrapping_mul(2654435761) ^ y.wrapping_mul(2246822519);
            h ^= h >> 13;
            let n = (h % 48) as i32 - 24;
            let clamp = |v: i32| v.clamp(0, 255) as u8;
            *p = Rgba([clamp(x as i32 + n), clamp(y as i32 + n), clamp((x + y) as i32 / 2 + n), 255]);
        }
        let lossy = encode_export(&img, "webp", 80, 300.0, 100.0, 100.0, None).unwrap();
        let lossless = encode_export(&img, "webp", 100, 300.0, 100.0, 100.0, None).unwrap();
        assert_eq!(&lossy[0..4], b"RIFF");
        assert_eq!(&lossy[8..12], b"WEBP");
        #[cfg(feature = "webp-lossy")]
        assert!(
            lossy.len() < lossless.len() / 2,
            "lossy {} vs lossless {}",
            lossy.len(),
            lossless.len()
        );
        let decoded = image::load_from_memory(&lossy).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (256, 256));
    }
}

#[cfg(test)]
mod squircle_tests {
    use super::*;

    #[test]
    fn squircle_corners_smooth_and_fuller_than_circle() {
        let mut img = RgbaImage::from_pixel(100, 100, Rgba([255, 0, 0, 255]));
        apply_squircle_mask(&mut img, 20.0);

        // Corner apex is clipped out, straight edge at tangent reach (32px) is fully opaque
        assert_eq!(img.get_pixel(0, 0).0[3], 0);
        assert_eq!(img.get_pixel(32, 0).0[3], 255);
        assert_eq!(img.get_pixel(0, 32).0[3], 255);
        assert_eq!(img.get_pixel(50, 50).0[3], 255);

        // For n=4, a=32: pixel (5,5) center (5.5,5.5) -> u=v=26.5 -> (26.5/32)^4*2 = 0.941 < 1 (inside!)
        // whereas plain circle r=20 center (20,20) has dist=20.51 > 20 (outside!)
        // and pixel (4,4) center (4.5,4.5) -> u=v=27.5 -> (27.5/32)^4*2 = 1.091 > 1 (outside!)
        assert!(img.get_pixel(5, 5).0[3] > 180, "expected (5,5) inside squircle, got alpha={}", img.get_pixel(5, 5).0[3]);
        assert!(img.get_pixel(4, 4).0[3] < 80, "expected (4,4) outside squircle, got alpha={}", img.get_pixel(4, 4).0[3]);
        assert_eq!(img.get_pixel(99, 0).0[3], 0);
        assert_eq!(img.get_pixel(0, 99).0[3], 0);
        assert_eq!(img.get_pixel(99, 99).0[3], 0);
    }

    #[test]
    fn render_plan_clips_off_canvas_frame() {
        let dir = std::env::temp_dir().join(format!("folio-clip-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src_path = dir.join("solid.png");
        RgbaImage::from_pixel(40, 40, Rgba([10, 120, 240, 255]))
            .save(&src_path)
            .unwrap();

        let plan = RenderPlan {
            width_px: 80,
            height_px: 60,
            background: [255, 255, 255, 255],
            frames: vec![
                PlanFrame {
                    source_path: src_path.to_string_lossy().to_string(),
                    left: -20,
                    top: -10,
                    width: 60,
                    height: 40,
                    scaled_width: 60,
                    scaled_height: 60,
                    angle_deg: 0.0,
                    pan_x: 0.0,
                    pan_y: 0.0,
                    corner_radius_px: 0.0,
                    mirror: false,
                },
                PlanFrame {
                    source_path: src_path.to_string_lossy().to_string(),
                    left: 60,
                    top: 40,
                    width: 50,
                    height: 40,
                    scaled_width: 50,
                    scaled_height: 50,
                    angle_deg: 0.0,
                    pan_x: 0.0,
                    pan_y: 0.0,
                    corner_radius_px: 0.0,
                    mirror: false,
                },
            ],
        };
        let canvas = render_plan_buffer(&plan).expect("render clipped frames");
        assert_eq!(canvas.dimensions(), (80, 60));
        // Visible part of frame 1: [0..40, 0..30]
        assert_eq!(canvas.get_pixel(0, 0).0, [10, 120, 240, 255]);
        assert_eq!(canvas.get_pixel(39, 29).0, [10, 120, 240, 255]);
        assert_eq!(canvas.get_pixel(45, 29).0, [255, 255, 255, 255]);
        // Visible part of frame 2: [60..80, 40..60]
        assert_eq!(canvas.get_pixel(79, 59).0, [10, 120, 240, 255]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod perf_and_parity_tests {
    use super::*;

    #[test]
    fn fast_orthogonal_rotation_matches_rotate_expand() {
        let mut src = RgbaImage::new(5, 3);
        for y in 0..3 {
            for x in 0..5 {
                src.put_pixel(x, y, Rgba([(x * 50) as u8, (y * 80) as u8, ((x + y) * 30) as u8, 255]));
            }
        }
        for angle in [0.0, 90.0, -90.0, 180.0, 270.0, 360.0] {
            let fast = rotate_frame_image(src.clone(), angle);
            let ref_img = rotate_expand(&src, angle);
            assert_eq!(fast.dimensions(), ref_img.dimensions(), "dim mismatch for angle {angle}");
            for y in 0..fast.height() {
                for x in 0..fast.width() {
                    let a = fast.get_pixel(x, y).0;
                    let b = ref_img.get_pixel(x, y).0;
                    for c in 0..4 {
                        assert!(
                            (a[c] as i32 - b[c] as i32).abs() <= 2,
                            "angle {angle} pixel ({x},{y}) ch {c}: fast={} ref={}",
                            a[c],
                            b[c]
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn expand_tilde_and_parallel_z_order() {
        let home = std::env::var("HOME").unwrap_or_default();
        if !home.is_empty() {
            assert_eq!(expand_tilde("~/Pictures/out.jpg"), PathBuf::from(&home).join("Pictures/out.jpg"));
            assert_eq!(expand_tilde("~"), PathBuf::from(&home));
        }
        assert_eq!(expand_tilde("/tmp/a.jpg"), PathBuf::from("/tmp/a.jpg"));

        let dir = std::env::temp_dir().join(format!("folio-zorder-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let red = dir.join("red.png");
        let green = dir.join("green.png");
        let blue = dir.join("blue.png");
        RgbaImage::from_pixel(30, 30, Rgba([220, 20, 20, 255])).save(&red).unwrap();
        RgbaImage::from_pixel(30, 30, Rgba([20, 200, 40, 255])).save(&green).unwrap();
        RgbaImage::from_pixel(30, 30, Rgba([30, 80, 240, 255])).save(&blue).unwrap();

        let mk = |p: &Path, left: i32, top: i32, r: f64| PlanFrame {
            source_path: p.to_string_lossy().to_string(),
            left,
            top,
            width: 30,
            height: 30,
            scaled_width: 30,
            scaled_height: 30,
            angle_deg: 0.0,
            pan_x: 0.0,
            pan_y: 0.0,
            corner_radius_px: r,
            mirror: false,
        };
        let plan = RenderPlan {
            width_px: 60,
            height_px: 60,
            background: [255, 255, 255, 255],
            frames: vec![
                mk(&red, 0, 0, 0.0),
                mk(&green, 10, 10, 0.0),
                mk(&blue, 20, 20, 6.0),
            ],
        };
        let done_count = AtomicUsize::new(0);
        let out = render_plan_buffer_with_progress(&plan, &|| {
            done_count.fetch_add(1, Ordering::Relaxed);
        })
        .unwrap();
        assert_eq!(done_count.load(Ordering::Relaxed), 3);
        // Frame 1 red visible at (2,2), frame 2 green at (12,12), frame 3 blue center at (35,35),
        // and blue's rounded corner at (20,20) reveals green underneath.
        assert_eq!(out.get_pixel(2, 2).0, [220, 20, 20, 255]);
        assert_eq!(out.get_pixel(12, 12).0, [20, 200, 40, 255]);
        assert_eq!(out.get_pixel(35, 35).0, [30, 80, 240, 255]);
        assert_eq!(out.get_pixel(20, 20).0, [20, 200, 40, 255]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
