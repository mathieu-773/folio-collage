#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageReader, Rgba, RgbaImage};
use moxcms::{ColorProfile, Layout, TransformOptions};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::Manager;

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

// ---------- PhotoItem / scan types (mirror shared/types.ts) ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoItem {
    pub id: String,
    pub filename: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub subfolder: String,
    pub width: u32,
    pub height: u32,
    pub aspect_ratio: f64,
    pub orientation_type: String,
    pub capture_date: String,
    pub date_source: String,
    pub rating: u32,
    pub format: String,
    pub color_space: String,
    pub has_embedded_profile: bool,
    pub file_size: u64,
    pub hash: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanError {
    pub file: String,
    pub error: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResponse {
    pub folder: String,
    pub recursive: bool,
    pub photos: Vec<PhotoItem>,
    pub skipped: usize,
    pub errors: Vec<ScanError>,
    pub cache_dir: String,
}

const SUPPORTED_EXTS: [&str; 8] = ["jpg", "jpeg", "png", "webp", "tiff", "tif", "heic", "heif"];

fn ext_of(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase()
}
fn is_heic(path: &Path) -> bool {
    matches!(ext_of(path).as_str(), "heic" | "heif")
}

/// Stable FNV-1a 64-bit hash, hex. Used for photo ids (path) and content hash.
fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn file_content_hash(path: &Path) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    if let Ok(mut f) = std::fs::File::open(path) {
        let mut buf = [0u8; 65536];
        loop {
            match f.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for &b in &buf[..n] {
                        hash ^= b as u64;
                        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
                    }
                }
            }
        }
    }
    format!("{hash:016x}")
}

fn photo_id(abs_path: &Path) -> String {
    fnv1a_hex(abs_path.to_string_lossy().as_bytes())
}

// ---------- Dates ----------

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn iso_from_unix(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z",
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn valid_date(y: i64, m: u32, d: u32) -> bool {
    (1900..=2100).contains(&y) && (1..=12).contains(&m) && d >= 1 && {
        let (yy, mm, dd) = civil_from_days(days_from_civil(y, m, d));
        yy == y && mm == m && dd == d
    }
}

fn iso_utc(y: i64, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> Option<String> {
    if !valid_date(y, mo, d) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    Some(iso_from_unix(
        days_from_civil(y, mo, d) * 86_400 + h as i64 * 3600 + mi as i64 * 60 + s as i64,
    ))
}

/// Filename dates: IMG_20260619_..., 2026-06-19, Screenshot_2026-06-19-08-30-00.
fn parse_filename_date(filename: &str) -> Option<String> {
    let bytes = filename.as_bytes();
    let digits = |start: usize, len: usize| -> Option<u32> {
        if start + len > bytes.len() {
            return None;
        }
        let s = &filename[start..start + len];
        if s.bytes().all(|b| b.is_ascii_digit()) {
            s.parse().ok()
        } else {
            None
        }
    };
    for i in 0..bytes.len() {
        if i > 0 && bytes[i - 1].is_ascii_digit() {
            continue;
        }
        let Some(year) = digits(i, 4) else { continue };
        if !(1900..=2100).contains(&year) {
            continue;
        }
        // YYYYMMDD
        if let (Some(mo), Some(d)) = (digits(i + 4, 2), digits(i + 6, 2)) {
            if valid_date(year as i64, mo, d) {
                let (mut h, mut mi, mut s) = (12, 0, 0);
                // optional _HHMMSS / -HHMMSS
                let j = i + 8;
                if j < bytes.len() && (bytes[j] == b'_' || bytes[j] == b'-' || bytes[j] == b' ') {
                    if let (Some(hh), Some(mm)) = (digits(j + 1, 2), digits(j + 3, 2)) {
                        if hh <= 23 && mm <= 59 {
                            h = hh;
                            mi = mm;
                            s = digits(j + 5, 2).filter(|v| *v <= 60).unwrap_or(0);
                        }
                    }
                }
                return iso_utc(year as i64, mo, d, h, mi, s);
            }
        }
        // YYYY-MM-DD / YYYY_MM_DD
        if i + 10 <= bytes.len() && (bytes[i + 4] == b'-' || bytes[i + 4] == b'_') && bytes[i + 7] == bytes[i + 4] {
            if let (Some(mo), Some(d)) = (digits(i + 5, 2), digits(i + 8, 2)) {
                if valid_date(year as i64, mo, d) {
                    let (mut h, mut mi, mut s) = (12, 0, 0);
                    let j = i + 10;
                    if j + 6 <= bytes.len()
                        && (bytes[j] == b'-' || bytes[j] == b'_' || bytes[j] == b' ' || bytes[j] == b'T')
                    {
                        if let (Some(hh), Some(mm)) = (digits(j + 1, 2), digits(j + 4, 2)) {
                            if bytes[j + 3] == bytes[j] && hh <= 23 && mm <= 59 {
                                h = hh;
                                mi = mm;
                                if j + 9 <= bytes.len() && bytes[j + 6] == bytes[j] {
                                    s = digits(j + 7, 2).filter(|v| *v <= 60).unwrap_or(0);
                                }
                            }
                        }
                    }
                    return iso_utc(year as i64, mo, d, h, mi, s);
                }
            }
        }
    }
    None
}

fn parse_exif_offset(s: &str) -> Option<i64> {
    // "+02:00" / "-05:30"
    let s = s.trim().trim_end_matches('\0');
    let b = s.as_bytes();
    if b.len() < 6 || (b[0] != b'+' && b[0] != b'-') || b[3] != b':' {
        return None;
    }
    let h: i64 = s.get(1..3)?.parse().ok()?;
    let m: i64 = s.get(4..6)?.parse().ok()?;
    if h > 14 || m > 59 {
        return None;
    }
    let secs = h * 3600 + m * 60;
    Some(if b[0] == b'-' { -secs } else { secs })
}

/// Naive EXIF wall-clock -> unix seconds in the machine's local timezone
/// (mktime honours DST for that date). EXIF times are local capture times,
/// not UTC; treating them as UTC shifted photos across month boundaries.
fn local_unix(y: i64, mo: u32, d: u32, h: u32, mi: u32, sec: u32) -> Option<i64> {
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        tm.tm_year = (y - 1900) as libc::c_int;
        tm.tm_mon = (mo - 1) as libc::c_int;
        tm.tm_mday = d as libc::c_int;
        tm.tm_hour = h as libc::c_int;
        tm.tm_min = mi as libc::c_int;
        tm.tm_sec = sec as libc::c_int;
        tm.tm_isdst = -1;
        let t = libc::mktime(&mut tm);
        if t < 0 { None } else { Some(t as i64) }
    }
}

fn parse_exif_datetime(s: &str, offset_secs: Option<i64>) -> Option<String> {
    // "YYYY:MM:DD HH:MM:SS"
    let b = s.trim().as_bytes();
    if b.len() < 19 {
        return None;
    }
    let num = |a: usize, n: usize| s.get(a..a + n)?.parse::<u32>().ok();
    let (y, mo, d, h, mi, sec) = (
        num(0, 4)? as i64,
        num(5, 2)?,
        num(8, 2)?,
        num(11, 2)?,
        num(14, 2)?,
        num(17, 2)?,
    );
    if !valid_date(y, mo, d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let unix = match offset_secs {
        Some(off) => days_from_civil(y, mo, d) * 86_400 + h as i64 * 3600 + mi as i64 * 60 + sec as i64 - off,
        None => local_unix(y, mo, d, h, mi, sec)?,
    };
    Some(iso_from_unix(unix))
}

struct ExifInfo {
    orientation: u32,
    capture_date: Option<String>,
}

fn read_exif(path: &Path) -> ExifInfo {
    let mut info = ExifInfo { orientation: 1, capture_date: None };
    let Ok(file) = std::fs::File::open(path) else { return info };
    let mut reader = std::io::BufReader::new(file);
    let Ok(exif) = exif::Reader::new().read_from_container(&mut reader) else { return info };
    if let Some(v) = exif
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
    {
        if (1..=8).contains(&v) {
            info.orientation = v;
        }
    }
    let offset_secs = [
        exif::Tag::OffsetTimeOriginal,
        exif::Tag::OffsetTimeDigitized,
        exif::Tag::OffsetTime,
    ]
    .iter()
    .find_map(|tag| {
        exif.get_field(*tag, exif::In::PRIMARY).and_then(|f| match &f.value {
            exif::Value::Ascii(parts) => parts
                .first()
                .and_then(|p| std::str::from_utf8(p).ok())
                .and_then(parse_exif_offset),
            _ => None,
        })
    });
    for tag in [exif::Tag::DateTimeOriginal, exif::Tag::DateTimeDigitized, exif::Tag::DateTime] {
        for ifd in [exif::In::PRIMARY, exif::In::THUMBNAIL] {
            if let Some(field) = exif.get_field(tag, ifd) {
                if let exif::Value::Ascii(ref parts) = field.value {
                    if let Some(first) = parts.first() {
                        if let Ok(s) = std::str::from_utf8(first) {
                            if let Some(iso) = parse_exif_datetime(s.trim_end_matches('\0'), offset_secs) {
                                info.capture_date = Some(iso);
                                return info;
                            }
                        }
                    }
                }
            }
        }
    }
    info
}

fn scan_xmp_rating(path: &Path) -> u32 {
    let Ok(mut f) = std::fs::File::open(path) else { return 0 };
    let mut buf = vec![0u8; 262_144];
    let n = f.read(&mut buf).unwrap_or(0);
    let text = String::from_utf8_lossy(&buf[..n]);
    let lower = text.to_lowercase();
    if let Some(pos) = lower.find("xmp:rating") {
        let rest = &text[pos + 10..];
        let rest = rest.trim_start_matches(['>', '=', '"', '\'', ' ', '\t', '\r', '\n']);
        let num: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '-').collect();
        if let Ok(v) = num.parse::<i32>() {
            return v.clamp(0, 5) as u32;
        }
    }
    0
}

// ---------- Decode: EXIF orient + ICC→sRGB ----------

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

fn icc_to_srgb(rgba: RgbaImage, icc: &[u8]) -> Result<RgbaImage, String> {
    let src_profile = ColorProfile::new_from_slice(icc).map_err(|e| format!("icc parse: {e:?}"))?;
    let dst_profile = ColorProfile::new_srgb();
    let transform = src_profile
        .create_transform_8bit(Layout::Rgb, &dst_profile, Layout::Rgb, TransformOptions::default())
        .map_err(|e| format!("icc transform: {e:?}"))?;
    let (w, h) = rgba.dimensions();
    let mut rgb: Vec<u8> = Vec::with_capacity((w * h * 3) as usize);
    for px in rgba.pixels() {
        rgb.extend_from_slice(&px.0[..3]);
    }
    let mut out = vec![0u8; rgb.len()];
    let row = (w * 3) as usize;
    if row > 0 {
        for (s, d) in rgb.chunks_exact(row).zip(out.chunks_exact_mut(row)) {
            transform.transform(s, d).map_err(|e| format!("icc apply: {e:?}"))?;
        }
    }
    let mut result = RgbaImage::new(w, h);
    for (i, px) in result.pixels_mut().enumerate() {
        let alpha = rgba.get_pixel((i as u32) % w, (i as u32) / w).0[3];
        *px = Rgba([out[i * 3], out[i * 3 + 1], out[i * 3 + 2], alpha]);
    }
    Ok(result)
}

/// HEIC decode via libheif-rs (feature `libheif`, Linux-first: needs
/// libheif dev headers, e.g. Ubuntu `libheif-dev`). Returns sRGB pixels;
/// libheif applies grid/crop/rotation during decode.
#[cfg(feature = "libheif")]
fn decode_heic_libheif(path: &Path) -> Result<RgbaImage, String> {
    use libheif_rs::{ColorSpace, HeifContext, LibHeif, RgbChroma};
    let lib = LibHeif::new();
    let ctx = HeifContext::read_from_file(path.to_string_lossy().as_ref())
        .map_err(|e| format!("libheif open: {e}"))?;
    let handle = ctx.primary_image_handle().map_err(|e| format!("libheif handle: {e}"))?;
    let image = lib
        .decode(&handle, ColorSpace::Rgb(RgbChroma::Rgba), None)
        .map_err(|e| format!("libheif decode: {e}"))?;
    let planes = image.planes();
    let plane = planes.interleaved.ok_or("libheif: no interleaved plane")?;
    let (w, h) = (plane.width, plane.height);
    let mut out = RgbaImage::new(w, h);
    let row = w as usize * 4;
    for y in 0..h as usize {
        let src = &plane.data[y * plane.stride..y * plane.stride + row];
        out.as_mut()[y * row..(y + 1) * row].copy_from_slice(src);
    }
    Ok(out)
}

/// HEIC fallback: system heif-convert (same first choice as the Node pipeline).
fn decode_heic_convert(path: &Path) -> Result<RgbaImage, String> {
    let tmp = std::env::temp_dir().join(format!(
        "folio-heic-{}.png",
        fnv1a_hex(path.to_string_lossy().as_bytes())
    ));
    let status = std::process::Command::new("heif-convert")
        .arg(path)
        .arg(&tmp)
        .stdout(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("heif-convert spawn: {e}"))?;
    if !status.success() {
        return Err(format!("heif-convert failed for {}", path.display()));
    }
    let img = ImageReader::open(&tmp)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| e.to_string())?;
    Ok(img.to_rgba8()) // heif-convert already applies orientation
}

fn decode_heic(path: &Path) -> Result<RgbaImage, String> {
    #[cfg(feature = "libheif")]
    {
        match decode_heic_libheif(path) {
            Ok(img) => return Ok(img),
            Err(e) => eprintln!("libheif-rs failed ({e}), falling back to heif-convert"),
        }
    }
    decode_heic_convert(path)
}

/// Single decode entry point. Returns (pixels, had_embedded_icc).
pub fn decode_to_srgb_info(path: &Path) -> Result<(RgbaImage, bool), String> {
    if is_heic(path) {
        return Ok((decode_heic(path)?, false));
    }
    let reader = ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let icc = decoder.icc_profile().ok().flatten();
    let img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    let img = apply_orientation(img, read_exif(path).orientation);
    let rgba = img.to_rgba8();
    match icc {
        Some(icc) => Ok((icc_to_srgb(rgba, &icc)?, true)),
        None => Ok((rgba, false)),
    }
}

pub fn decode_to_srgb(path: &Path) -> Result<RgbaImage, String> {
    Ok(decode_to_srgb_info(path)?.0)
}

/// Header-only dimensions (post-orientation) + ICC presence, no full decode.
fn header_info(path: &Path) -> Option<(u32, u32, bool)> {
    if is_heic(path) {
        return None;
    }
    let reader = ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    let has_icc = decoder.icc_profile().ok().flatten().is_some();
    let orient = read_exif(path).orientation;
    if (5..=8).contains(&orient) {
        Some((h, w, has_icc))
    } else {
        Some((w, h, has_icc))
    }
}

// ---------- App dirs / cache ----------

fn fallback_cache_dir() -> PathBuf {
    if let Ok(x) = std::env::var("XDG_CACHE_HOME") {
        if !x.is_empty() {
            return PathBuf::from(x).join("folio").join("folio-cache");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join(".cache").join("folio").join("folio-cache")
}

fn fallback_data_dir() -> PathBuf {
    if let Ok(x) = std::env::var("XDG_DATA_HOME") {
        if !x.is_empty() {
            return PathBuf::from(x).join("folio");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join(".local").join("share").join("folio")
}

fn cache_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_cache_dir()
        .map(|d| d.join("folio-cache"))
        .unwrap_or_else(|_| fallback_cache_dir())
}

fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path().app_data_dir().unwrap_or_else(|_| fallback_data_dir())
}

fn cache_fresh(cache_file: &Path, source: &Path) -> bool {
    let (Ok(cm), Ok(sm)) = (
        std::fs::metadata(cache_file).and_then(|m| m.modified()),
        std::fs::metadata(source).and_then(|m| m.modified()),
    ) else {
        return false;
    };
    cm >= sm
}

fn write_cache_images(id: &str, source: &Path, img: &RgbaImage, dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    for (suffix, max_dim) in [("thumb", 400u32), ("preview", 1600u32)] {
        let out = dir.join(format!("{id}-{suffix}.jpg"));
        if cache_fresh(&out, source) {
            continue;
        }
        let (w, h) = img.dimensions();
        let scale = (max_dim as f64 / w.max(h) as f64).min(1.0);
        let nw = ((w as f64 * scale).round() as u32).max(1);
        let nh = ((h as f64 * scale).round() as u32).max(1);
        let resized = if scale < 1.0 {
            image::imageops::resize(img, nw, nh, image::imageops::FilterType::Lanczos3)
        } else {
            img.clone()
        };
        let rgb = DynamicImage::ImageRgba8(resized).to_rgb8();
        if let Ok(file) = std::fs::File::create(&out) {
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(
                std::io::BufWriter::new(file),
                85,
            );
            let _ = enc.encode_image(&DynamicImage::ImageRgb8(rgb));
        }
    }
}

// ---------- Inspect / scan ----------

fn inspect_photo(path: &Path, base_folder: Option<&Path>, cache: &Path) -> Result<PhotoItem, String> {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let meta = std::fs::metadata(&abs).map_err(|e| e.to_string())?;
    let id = photo_id(&abs);
    let filename = abs
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    let thumb = cache.join(format!("{id}-thumb.jpg"));
    let preview = cache.join(format!("{id}-preview.jpg"));
    let cache_ok = cache_fresh(&thumb, &abs) && cache_fresh(&preview, &abs);

    let (width, height, has_icc) = match (cache_ok, header_info(&abs)) {
        (true, Some(info)) => info,
        _ => {
            let (img, has_icc) = decode_to_srgb_info(&abs)?;
            let (w, h) = img.dimensions();
            write_cache_images(&id, &abs, &img, cache);
            (w, h, has_icc)
        }
    };

    let exif = read_exif(&abs);
    let (capture_date, date_source) = if let Some(d) = exif.capture_date {
        (d, "exif")
    } else if let Some(d) = parse_filename_date(&filename) {
        (d, "filename")
    } else {
        let secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        (iso_from_unix(secs), "file")
    };

    let (relative_path, subfolder) = match base_folder {
        Some(base) => {
            let rel = abs.strip_prefix(base).unwrap_or(&abs);
            let rel_str = rel.to_string_lossy().to_string();
            let sub = rel
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            (rel_str, sub)
        }
        None => (filename.clone(), String::new()),
    };

    let ratio = if height > 0 { width as f64 / height as f64 } else { 1.0 };
    let orientation_type = if ratio > 1.08 {
        "landscape"
    } else if ratio < 1.0 / 1.08 {
        "portrait"
    } else {
        "square"
    };

    Ok(PhotoItem {
        id,
        filename,
        relative_path,
        absolute_path: abs.to_string_lossy().to_string(),
        subfolder,
        width,
        height,
        aspect_ratio: ratio,
        orientation_type: orientation_type.into(),
        capture_date,
        date_source: date_source.into(),
        rating: scan_xmp_rating(&abs),
        format: ext_of(&abs),
        color_space: if has_icc { "icc-converted-srgb".into() } else { "srgb".into() },
        has_embedded_profile: has_icc,
        file_size: meta.len(),
        hash: file_content_hash(&abs),
        missing: false,
    })
}

fn collect_files(dir: &Path, recursive: bool, acc: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if recursive {
                collect_files(&path, true, acc);
            }
        } else if SUPPORTED_EXTS.contains(&ext_of(&path).as_str()) {
            acc.push(path);
        }
    }
}

fn scan_folder_impl(folder: &str, recursive: bool, cache: &Path) -> Result<ScanResponse, String> {
    let resolved = std::fs::canonicalize(folder).map_err(|e| format!("{folder}: {e}"))?;
    if !resolved.is_dir() {
        return Err(format!("Not a directory: {}", resolved.display()));
    }
    let _ = std::fs::create_dir_all(cache);
    let mut files = Vec::new();
    collect_files(&resolved, recursive, &mut files);

    // Small parallel batches via scoped threads.
    let mut photos: Vec<PhotoItem> = Vec::new();
    let mut errors: Vec<ScanError> = Vec::new();
    for chunk in files.chunks(24) {
        let resolved_ref = &resolved;
        let results: Vec<Result<PhotoItem, ScanError>> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|f| {
                    scope.spawn(move || {
                        inspect_photo(f, Some(resolved_ref), cache).map_err(|error| ScanError {
                            file: f.file_name().unwrap_or_default().to_string_lossy().to_string(),
                            error,
                        })
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_else(|_| Err(ScanError {
                    file: "?".into(),
                    error: "inspect thread panicked".into(),
                })))
                .collect()
        });
        for r in results {
            match r {
                Ok(p) => photos.push(p),
                Err(e) => errors.push(e),
            }
        }
    }

    Ok(ScanResponse {
        folder: resolved.to_string_lossy().to_string(),
        recursive,
        skipped: errors.len(),
        photos,
        errors,
        cache_dir: cache.to_string_lossy().to_string(),
    })
}

fn find_sample_photos() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("sample-photos"));
            candidates.push(dir.join("../sample-photos"));
            candidates.push(dir.join("../resources/sample-photos"));
            candidates.push(dir.join("../share/folio/sample-photos"));
            candidates.push(dir.join("../lib/Folio/sample-photos"));
            candidates.push(dir.join("../../sample-photos"));
            candidates.push(dir.join("../../../sample-photos"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("sample-photos"));
        candidates.push(cwd.join("../sample-photos"));
    }
    candidates.push(PathBuf::from("/usr/share/folio/sample-photos"));
    candidates.into_iter().find(|p| p.is_dir())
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
    let nw = ((w as f64 * cos.abs()) + (h as f64 * sin.abs())).ceil() as u32;
    let nh = ((w as f64 * sin.abs()) + (h as f64 * cos.abs())).ceil() as u32;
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

fn render_frame(frame: &PlanFrame) -> Result<RgbaImage, String> {
    let src = decode_to_srgb(Path::new(&frame.source_path))?;
    let src = if frame.mirror { image::imageops::flip_horizontal(&src) } else { src };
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

pub fn render_plan_buffer(plan: &RenderPlan) -> Result<RgbaImage, String> {
    let mut canvas = RgbaImage::from_pixel(plan.width_px, plan.height_px, Rgba(plan.background));
    for frame in &plan.frames {
        let buf = render_frame(frame)?;
        image::imageops::overlay(&mut canvas, &buf, frame.left as i64, frame.top as i64);
    }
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
    Ok(canvas)
}

pub fn render_plan(plan: &RenderPlan, out_path: &Path) -> Result<(), String> {
    let canvas = render_plan_buffer(plan)?;
    canvas.save(out_path).map_err(|e| e.to_string())
}

fn srgb_icc() -> Option<Vec<u8>> {
    ColorProfile::new_srgb().encode().ok()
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
        let _ = enc.add_icc_profile(&icc);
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
                let _ = enc.set_icc_profile(icc);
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
                let _ = enc.set_icc_profile(icc);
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

#[tauri::command]
fn scan_folder(app: tauri::AppHandle, folder: String, recursive: bool) -> Result<ScanResponse, String> {
    scan_folder_impl(&folder, recursive, &cache_dir(&app))
}

#[tauri::command]
fn load_sample_photos(app: tauri::AppHandle) -> Result<ScanResponse, String> {
    // Prefer the bundled resource dir, fall back to dev locations.
    let resource = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("sample-photos"))
        .filter(|p| p.is_dir());
    let dir = resource
        .or_else(find_sample_photos)
        .ok_or("sample-photos directory not found")?;
    scan_folder_impl(&dir.to_string_lossy(), true, &cache_dir(&app))
}

#[tauri::command]
fn inspect_file(app: tauri::AppHandle, path: String) -> Result<PhotoItem, String> {
    let p = PathBuf::from(&path);
    let base = p.parent().map(|d| d.to_path_buf());
    inspect_photo(&p, base.as_deref(), &cache_dir(&app))
}

#[tauri::command]
fn save_upload(app: tauri::AppHandle, name: String, bytes: Vec<u8>) -> Result<PhotoItem, String> {
    let dir = data_dir(&app).join("imports");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe: String = Path::new(&name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "upload.jpg".into());
    let dest = dir.join(&safe);
    std::fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
    inspect_photo(&dest, Some(&dir), &cache_dir(&app))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub saved_path: String,
    pub width_px: u32,
    pub height_px: u32,
}

#[tauri::command]
fn export_plan(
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
    let dest = PathBuf::from(&out_path);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        saved_path: out_path,
        width_px: img.width(),
        height_px: img.height(),
    })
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
fn export_batch(
    plans: Vec<BatchPage>,
    out_path: String,
    format: String,
    quality: u8,
    dpi: f64,
    page_width_mm: f64,
    page_height_mm: f64,
    chroma_subsampling: Option<String>,
) -> Result<BatchResult, String> {
    let dest = PathBuf::from(&out_path);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let file = std::fs::File::create(&dest).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let ext = format_ext(&format);
    for (i, page) in plans.iter().enumerate() {
        let img = render_plan_buffer(&page.plan)?;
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
        let entry = format!("{:02}-{}.{}", i + 1, sanitize_name(&page.name), ext);
        zip.start_file(entry, options).map_err(|e| e.to_string())?;
        zip.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    zip.finish().map_err(|e| e.to_string())?;
    Ok(BatchResult { saved_path: out_path, page_count: plans.len() })
}

#[tauri::command]
fn export_render_plan(plan: RenderPlan, out_path: String) -> Result<(), String> {
    render_plan(&plan, Path::new(&out_path))
}

#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let dest = PathBuf::from(&path);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&dest, contents).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

fn autosave_path(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("autosave.json")
}

#[tauri::command]
fn autosave_write(app: tauri::AppHandle, contents: String) -> Result<(), String> {
    let dest = autosave_path(&app);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&dest, contents).map_err(|e| e.to_string())
}

#[tauri::command]
fn autosave_read(app: tauri::AppHandle) -> Option<String> {
    std::fs::read_to_string(autosave_path(&app)).ok()
}

#[tauri::command]
fn autosave_clear(app: tauri::AppHandle) -> Result<(), String> {
    match std::fs::remove_file(autosave_path(&app)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveResult {
    pub photos: Vec<PhotoItem>,
    pub missing_count: usize,
    pub cache_dir: String,
}

fn value_str(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(|s| s.to_string())
}

fn find_by_filename(filename: &str, folders: &[PathBuf]) -> Option<PathBuf> {
    for folder in folders {
        let mut files = Vec::new();
        collect_files(folder, true, &mut files);
        if let Some(found) = files
            .into_iter()
            .find(|f| f.file_name().map(|n| n.to_string_lossy() == filename).unwrap_or(false))
        {
            return Some(found);
        }
    }
    None
}

fn missing_item(refv: &serde_json::Value) -> PhotoItem {
    let width = refv.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let height = refv.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let ratio = if height > 0 { width as f64 / height as f64 } else { 1.0 };
    PhotoItem {
        id: value_str(refv, "id").unwrap_or_default(),
        filename: value_str(refv, "filename").unwrap_or_default(),
        relative_path: value_str(refv, "relativePath").unwrap_or_default(),
        absolute_path: value_str(refv, "absolutePath").unwrap_or_default(),
        subfolder: value_str(refv, "subfolder").unwrap_or_default(),
        width,
        height,
        aspect_ratio: ratio,
        orientation_type: if ratio > 1.08 {
            "landscape".into()
        } else if ratio < 1.0 / 1.08 {
            "portrait".into()
        } else {
            "square".into()
        },
        capture_date: value_str(refv, "captureDate").unwrap_or_else(|| iso_from_unix(0)),
        date_source: value_str(refv, "dateSource").unwrap_or_else(|| "file".into()),
        rating: refv.get("rating").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        format: value_str(refv, "format").unwrap_or_default(),
        color_space: value_str(refv, "colorSpace").unwrap_or_else(|| "srgb".into()),
        has_embedded_profile: refv
            .get("hasEmbeddedProfile")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        file_size: refv.get("fileSize").and_then(|v| v.as_u64()).unwrap_or(0),
        hash: value_str(refv, "hash").unwrap_or_default(),
        missing: true,
    }
}

fn resolve_sample_fallback(
    abs_path: Option<&str>,
    filename: &str,
    sample_dir: Option<&Path>,
) -> Option<PathBuf> {
    if filename.is_empty() {
        return None;
    }
    let abs = abs_path?;
    if !abs.contains("sample-photos") {
        return None;
    }
    let dir = sample_dir?;
    let safe = Path::new(filename).file_name()?;
    let candidate = dir.join(safe);
    candidate.is_file().then_some(candidate)
}

#[tauri::command]
fn get_cache_dir(app: tauri::AppHandle) -> String {
    cache_dir(&app).to_string_lossy().to_string()
}

#[tauri::command]
fn resolve_photos(
    app: tauri::AppHandle,
    refs: Vec<serde_json::Value>,
    project_dir: Option<String>,
    source_folders: Vec<serde_json::Value>,
) -> Result<ResolveResult, String> {
    let cache = cache_dir(&app);
    let sample_dir = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("sample-photos"))
        .filter(|p| p.is_dir())
        .or_else(find_sample_photos);
    let folders: Vec<PathBuf> = source_folders
        .iter()
        .filter_map(|v| {
            v.as_str().map(|s| s.to_string()).or_else(|| value_str(v, "path"))
        })
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .collect();

    let mut photos = Vec::new();
    let mut missing_count = 0;
    for refv in &refs {
        let filename = value_str(refv, "filename").unwrap_or_default();
        let abs_opt = value_str(refv, "absolutePath");
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let (Some(dir), Some(rel)) = (&project_dir, value_str(refv, "relativePath")) {
            if !rel.is_empty() {
                candidates.push(Path::new(dir).join(&rel));
            }
        }
        if let Some(ref abs) = abs_opt {
            if !abs.is_empty() {
                candidates.push(PathBuf::from(abs));
            }
        }
        let found = candidates
            .into_iter()
            .find(|p| p.is_file())
            .or_else(|| find_by_filename(&filename, &folders))
            .or_else(|| resolve_sample_fallback(abs_opt.as_deref(), &filename, sample_dir.as_deref()));

        match found.and_then(|p| {
            let base = p.parent().map(|d| d.to_path_buf());
            inspect_photo(&p, base.as_deref(), &cache).ok()
        }) {
            Some(mut item) => {
                // Preserve identity/metadata from the project ref.
                if let Some(id) = value_str(refv, "id") {
                    if !id.is_empty() {
                        item.id = id;
                    }
                }
                if let Some(r) = refv.get("rating").and_then(|v| v.as_u64()) {
                    item.rating = r as u32;
                }
                if let Some(d) = value_str(refv, "captureDate") {
                    if !d.is_empty() {
                        item.capture_date = d;
                    }
                }
                // Keep the project's own grouping/date provenance instead of
                // the parent-folder-relative values inspect_photo derives.
                if let Some(s) = value_str(refv, "subfolder") {
                    if !s.is_empty() {
                        item.subfolder = s;
                    }
                }
                if let Some(r) = value_str(refv, "relativePath") {
                    if !r.is_empty() {
                        item.relative_path = r;
                    }
                }
                if let Some(d) = value_str(refv, "dateSource") {
                    if !d.is_empty() {
                        item.date_source = d;
                    }
                }
                photos.push(item);
            }
            None => {
                missing_count += 1;
                photos.push(missing_item(refv));
            }
        }
    }
    Ok(ResolveResult {
        photos,
        missing_count,
        cache_dir: cache.to_string_lossy().to_string(),
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelinkedEntry {
    pub id: String,
    pub item: PhotoItem,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelinkResult {
    pub relinked: Vec<RelinkedEntry>,
}

#[tauri::command]
fn relink_folder(
    app: tauri::AppHandle,
    missing: Vec<serde_json::Value>,
    search_folder: String,
) -> Result<RelinkResult, String> {
    let cache = cache_dir(&app);
    let folder = PathBuf::from(&search_folder);
    let mut files = Vec::new();
    collect_files(&folder, true, &mut files);
    let mut by_name: std::collections::HashMap<String, PathBuf> = std::collections::HashMap::new();
    for f in files {
        if let Some(name) = f.file_name() {
            by_name.entry(name.to_string_lossy().to_string()).or_insert(f);
        }
    }
    let mut relinked = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for m in &missing {
        let (Some(id), Some(filename)) = (value_str(m, "id"), value_str(m, "filename")) else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        if let Some(path) = by_name.get(&filename) {
            let base = path.parent().map(|d| d.to_path_buf());
            if let Ok(mut item) = inspect_photo(path, base.as_deref(), &cache) {
                item.id = id.clone();
                relinked.push(RelinkedEntry { id, item });
            }
        }
    }
    Ok(RelinkResult { relinked })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearCacheResult {
    pub cleared_bytes: u64,
}

fn dir_size(dir: &Path) -> u64 {
    let mut total = 0;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                total += dir_size(&p);
            } else if let Ok(m) = e.metadata() {
                total += m.len();
            }
        }
    }
    total
}

#[tauri::command]
fn clear_cache(app: tauri::AppHandle) -> Result<ClearCacheResult, String> {
    let dir = cache_dir(&app);
    let cleared = dir_size(&dir);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(ClearCacheResult { cleared_bytes: cleared })
}

// ---------- Project storage + bundle export/import ----------
//
// Stored projects live as one JSON file per project under
// app-data/projects/<sanitized-id>.json. The record shape is owned by the
// frontend (StoredProjectRecord in src/api/client.ts); Rust treats it as
// opaque JSON apart from reading `id` for the filename.
//
// A bundle (.folio.zip) is a zip holding project.json at the root plus the
// original image files under images/. Inside the bundled project.json the
// photo paths are relative (images/<photoId>-<filename>); the client
// rewrites them back to absolute paths after import extracts the zip.

fn projects_dir(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("projects")
}

/// Filename-safe project id: keep [A-Za-z0-9_-], map everything else to '-'.
fn sanitize_project_id(id: &str) -> Result<String, String> {
    let cleaned: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let trimmed: String = cleaned.trim_matches('-').chars().take(128).collect();
    let trimmed = trimmed.trim_matches('-').to_string();
    if trimmed.is_empty() {
        Err(format!("Invalid project id: {id:?}"))
    } else {
        Ok(trimmed)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectListEntry {
    pub record: serde_json::Value,
    pub bytes: u64,
}

#[tauri::command]
fn projects_list(app: tauri::AppHandle) -> Result<Vec<ProjectListEntry>, String> {
    let dir = projects_dir(&app);
    let mut entries = Vec::new();
    let Ok(read) = std::fs::read_dir(&dir) else {
        return Ok(entries); // no projects dir yet = no projects
    };
    for entry in read.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        // Skip unreadable/corrupt files instead of failing the whole list.
        let Ok(bytes) = entry.metadata().map(|m| m.len()) else { continue };
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        entries.push(ProjectListEntry { record, bytes });
    }
    Ok(entries)
}

#[tauri::command]
fn project_write(app: tauri::AppHandle, record: serde_json::Value) -> Result<(), String> {
    let id = record
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or("Project record has no string id")?;
    let dir = projects_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(format!("{}.json", sanitize_project_id(id)?));
    let text = serde_json::to_string_pretty(&record).map_err(|e| e.to_string())?;
    // Write-then-rename so a crash mid-write can't truncate the project.
    let tmp = dir.join(format!(".{}.json.tmp-{}", sanitize_project_id(id)?, std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &dest).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

#[tauri::command]
fn project_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let dest = projects_dir(&app).join(format!("{}.json", sanitize_project_id(&id)?));
    match std::fs::remove_file(&dest) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleFile {
    pub source_path: String,
    pub entry_name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleExportResult {
    pub saved_path: String,
    pub included_count: usize,
    pub skipped_count: usize,
}

/// True for a plain relative zip entry name (no absolute path, no `..`).
fn is_safe_entry_name(name: &str) -> bool {
    !name.is_empty()
        && Path::new(name)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
}

#[tauri::command]
fn export_project_bundle(
    out_path: String,
    project_json: String,
    files: Vec<BundleFile>,
) -> Result<BundleExportResult, String> {
    let dest = PathBuf::from(&out_path);
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    // Build next to the destination, then rename over it.
    let tmp = PathBuf::from(format!("{}.tmp-{}", dest.display(), std::process::id()));
    let result = (|| -> Result<(usize, usize), String> {
        let file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
        let deflated = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        // Originals (JPEG/HEIC/…) are already compressed; store them as-is.
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("project.json", deflated).map_err(|e| e.to_string())?;
        zip.write_all(project_json.as_bytes()).map_err(|e| e.to_string())?;

        let mut seen: HashSet<String> = HashSet::new();
        let (mut included, mut skipped) = (0usize, 0usize);
        for f in &files {
            if !is_safe_entry_name(&f.entry_name) || !seen.insert(f.entry_name.clone()) {
                skipped += 1;
                continue;
            }
            // Skip missing/unreadable originals; the bundled project.json
            // still references them, so they show up as missing on import.
            let Ok(mut src) = std::fs::File::open(&f.source_path) else {
                skipped += 1;
                continue;
            };
            zip.start_file(&f.entry_name, stored).map_err(|e| e.to_string())?;
            std::io::copy(&mut src, &mut zip).map_err(|e| e.to_string())?;
            included += 1;
        }
        zip.finish().map_err(|e| e.to_string())?;
        Ok((included, skipped))
    })();
    match result {
        Ok((included_count, skipped_count)) => {
            std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
            Ok(BundleExportResult { saved_path: out_path, included_count, skipped_count })
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportResult {
    pub project_json: String,
    pub base_dir: Option<String>,
}

fn import_zip_bundle(imports: &Path, path: &Path) -> Result<BundleImportResult, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Not a valid zip bundle: {e}"))?;

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut base = imports.join(stamp.to_string());
    let mut suffix = 1;
    while base.exists() {
        suffix += 1;
        base = imports.join(format!("{stamp}-{suffix}"));
    }
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;

    let extract = |archive: &mut zip::ZipArchive<std::fs::File>| -> Result<PathBuf, String> {
        // Candidate project.json locations, shallowest first.
        let mut candidates: Vec<PathBuf> = Vec::new();
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
            // Zip-slip guard: enclosed_name rejects absolute paths and `..`.
            let Some(enclosed) = entry.enclosed_name() else { continue };
            if entry.is_dir() {
                continue;
            }
            // Never materialise symlinks from an untrusted bundle.
            if let Some(mode) = entry.unix_mode() {
                if mode & 0o170000 == 0o120000 {
                    continue;
                }
            }
            let dest = base.join(&enclosed);
            if !dest.starts_with(&base) {
                continue;
            }
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = std::fs::File::create(&dest).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
            if enclosed.file_name().and_then(|n| n.to_str()) == Some("project.json") {
                candidates.push(enclosed);
            }
        }
        candidates.sort_by_key(|p| p.components().count());
        candidates
            .into_iter()
            .next()
            .ok_or_else(|| "Bundle contains no project.json".to_string())
    };

    match extract(&mut archive) {
        Ok(project_rel) => {
            let project_path = base.join(&project_rel);
            let project_json = std::fs::read_to_string(&project_path).map_err(|e| e.to_string())?;
            // Relative photo paths in project.json resolve against the
            // directory that holds it (the bundle root for our exports).
            let base_dir = project_path
                .parent()
                .map(|p| p.to_string_lossy().to_string());
            Ok(BundleImportResult { project_json, base_dir })
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&base);
            Err(e)
        }
    }
}

#[tauri::command]
fn import_project_bundle(app: tauri::AppHandle, path: String) -> Result<BundleImportResult, String> {
    let p = PathBuf::from(&path);
    let is_zip_ext = ext_of(&p) == "zip";
    let has_zip_magic = std::fs::File::open(&p)
        .and_then(|mut f| {
            let mut magic = [0u8; 4];
            f.read_exact(&mut magic).map(|_| magic)
        })
        .map(|m| &m == b"PK\x03\x04")
        .unwrap_or(false);
    if is_zip_ext || has_zip_magic {
        import_zip_bundle(&data_dir(&app).join("imports"), &p)
    } else {
        // Plain JSON (stored record or legacy ProjectFile). base_dir lets
        // the client resolve any relative images/ paths next to the file.
        let project_json = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
        let base_dir = p
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .map(|d| d.to_string_lossy().to_string());
        Ok(BundleImportResult { project_json, base_dir })
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Headless modes for testing:
    //   folio --export <plan.json> <out.png>
    //   folio --scan <folder> [--recursive]
    if args.len() == 4 && args[1] == "--export" {
        let plan_json = std::fs::read_to_string(&args[2]).expect("read plan");
        let plan: RenderPlan = serde_json::from_str(&plan_json).expect("parse plan");
        render_plan(&plan, Path::new(&args[3])).expect("render plan");
        println!("wrote {}", args[3]);
        return;
    }
    if args.len() >= 3 && args[1] == "--scan" {
        let recursive = args.iter().any(|a| a == "--recursive");
        let cache = fallback_cache_dir();
        match scan_folder_impl(&args[2], recursive, &cache) {
            Ok(res) => {
                println!(
                    "{}",
                    serde_json::json!({
                        "folder": res.folder,
                        "recursive": res.recursive,
                        "photoCount": res.photos.len(),
                        "skipped": res.skipped,
                        "errors": res.errors,
                        "cacheDir": res.cache_dir,
                        "photos": res.photos.iter().map(|p| serde_json::json!({
                            "filename": p.filename, "width": p.width, "height": p.height,
                            "captureDate": p.capture_date, "dateSource": p.date_source,
                            "rating": p.rating, "format": p.format,
                            "hasEmbeddedProfile": p.has_embedded_profile,
                        })).collect::<Vec<_>>(),
                    })
                );
            }
            Err(e) => {
                eprintln!("scan failed: {e}");
                std::process::exit(1);
            }
        }
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            scan_folder,
            load_sample_photos,
            inspect_file,
            save_upload,
            export_plan,
            export_batch,
            export_render_plan,
            write_text_file,
            read_text_file,
            autosave_write,
            autosave_read,
            autosave_clear,
            resolve_photos,
            relink_folder,
            get_cache_dir,
            clear_cache,
            projects_list,
            project_write,
            project_delete,
            export_project_bundle,
            import_project_bundle
        ])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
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
mod project_bundle_tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("folio-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_project_id_blocks_traversal() {
        assert_eq!(sanitize_project_id("../../etc/passwd").unwrap(), "etc-passwd");
        assert_eq!(
            sanitize_project_id("550e8400-e29b-41d4-a716-446655440000").unwrap(),
            "550e8400-e29b-41d4-a716-446655440000"
        );
        assert!(sanitize_project_id("").is_err());
        assert!(sanitize_project_id("../..").is_err());
    }

    #[test]
    fn bundle_export_import_roundtrip_skips_missing() {
        let dir = temp_dir("roundtrip");
        let source = dir.join("photo one.jpg");
        std::fs::write(&source, b"fake-jpeg-bytes").unwrap();
        let out = dir.join("My Project.folio.zip");
        let project_json = r#"{"id":"p1","title":"My Project"}"#.to_string();
        let res = export_project_bundle(
            out.to_string_lossy().to_string(),
            project_json.clone(),
            vec![
                BundleFile {
                    source_path: source.to_string_lossy().to_string(),
                    entry_name: "images/abc-photo-one.jpg".into(),
                },
                BundleFile {
                    source_path: dir.join("gone.jpg").to_string_lossy().to_string(),
                    entry_name: "images/def-gone.jpg".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(res.included_count, 1);
        assert_eq!(res.skipped_count, 1);

        let imports = dir.join("imports");
        let imported = import_zip_bundle(&imports, &out).unwrap();
        assert_eq!(imported.project_json, project_json);
        let base = PathBuf::from(imported.base_dir.unwrap());
        assert!(base.starts_with(&imports));
        assert_eq!(
            std::fs::read(base.join("images/abc-photo-one.jpg")).unwrap(),
            b"fake-jpeg-bytes"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundle_import_blocks_zip_slip() {
        let dir = temp_dir("zipslip");
        let bundle = dir.join("evil.folio.zip");
        {
            let file = std::fs::File::create(&bundle).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            zip.start_file("../evil.txt", options).unwrap();
            zip.write_all(b"evil").unwrap();
            zip.start_file("project.json", options).unwrap();
            zip.write_all(b"{}").unwrap();
            zip.finish().unwrap();
        }
        let imports = dir.join("imports");
        let imported = import_zip_bundle(&imports, &bundle).unwrap();
        assert_eq!(imported.project_json, "{}");
        assert!(!dir.join("evil.txt").exists());
        assert!(!imports.join("evil.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_sample_fallback_finds_relocated_sample() {
        let dir = temp_dir("sample-fallback");
        let sample_file = dir.join("DSC_20260812_zermatt_matterhorn.jpg");
        std::fs::write(&sample_file, b"sample-bytes").unwrap();

        let resolved = resolve_sample_fallback(
            Some("/old/path/sample-photos/DSC_20260812_zermatt_matterhorn.jpg"),
            "DSC_20260812_zermatt_matterhorn.jpg",
            Some(&dir),
        );
        assert_eq!(resolved, Some(sample_file));

        // Non-sample paths must NOT fall back to sample-photos.
        assert_eq!(
            resolve_sample_fallback(
                Some("/home/user/vacation/DSC_20260812_zermatt_matterhorn.jpg"),
                "DSC_20260812_zermatt_matterhorn.jpg",
                Some(&dir),
            ),
            None
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
