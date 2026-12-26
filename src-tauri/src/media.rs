use image::{DynamicImage, ImageDecoder, ImageReader, Rgba, RgbaImage};
use moxcms::{ColorProfile, Layout, TransformOptions};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::Manager;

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

pub(crate) fn ext_of(path: &Path) -> String {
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

pub(crate) fn fallback_cache_dir() -> PathBuf {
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

pub(crate) fn data_dir(app: &tauri::AppHandle) -> PathBuf {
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

pub(crate) fn scan_folder_impl(folder: &str, recursive: bool, cache: &Path) -> Result<ScanResponse, String> {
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


// ---------- Tauri commands ----------

#[tauri::command]
pub fn scan_folder(app: tauri::AppHandle, folder: String, recursive: bool) -> Result<ScanResponse, String> {
    scan_folder_impl(&folder, recursive, &cache_dir(&app))
}

#[tauri::command]
pub fn load_sample_photos(app: tauri::AppHandle) -> Result<ScanResponse, String> {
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
pub fn inspect_file(app: tauri::AppHandle, path: String) -> Result<PhotoItem, String> {
    let p = PathBuf::from(&path);
    let base = p.parent().map(|d| d.to_path_buf());
    inspect_photo(&p, base.as_deref(), &cache_dir(&app))
}

#[tauri::command]
pub fn save_upload(app: tauri::AppHandle, name: String, bytes: Vec<u8>) -> Result<PhotoItem, String> {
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
    if candidate.is_file() {
        return Some(candidate);
    }
    find_by_filename(&safe.to_string_lossy(), &[dir.to_path_buf()])
}

#[tauri::command]
pub fn get_cache_dir(app: tauri::AppHandle) -> String {
    cache_dir(&app).to_string_lossy().to_string()
}

/// Fast path for stored project refs: the record already carries full
/// metadata, so if the file is unchanged (same size) and both cache
/// images are fresh, rebuilding the item needs NO file reads beyond
/// stat — no full-file hash, no XMP scan, no EXIF, no decode. This is
/// what makes project open/switch near-instant (was ~6s/300 photos on
/// the build VM, warm cache, re-inspecting everything sequentially).
fn item_from_ref(refv: &serde_json::Value, found: &Path, cache: &Path) -> Option<PhotoItem> {
    let id = value_str(refv, "id").filter(|v| !v.is_empty())?;
    let width = refv.get("width").and_then(|v| v.as_u64()).filter(|v| *v > 0)? as u32;
    let height = refv.get("height").and_then(|v| v.as_u64()).filter(|v| *v > 0)? as u32;
    let hash = value_str(refv, "hash").filter(|v| !v.is_empty())?;
    let stored_size = refv.get("fileSize").and_then(|v| v.as_u64())?;
    let meta = std::fs::metadata(found).ok()?;
    if meta.len() != stored_size {
        return None; // file changed: full inspect
    }
    let thumb = cache.join(format!("{id}-thumb.jpg"));
    let preview = cache.join(format!("{id}-preview.jpg"));
    if !cache_fresh(&thumb, found) || !cache_fresh(&preview, found) {
        return None; // cache missing/stale: full inspect regenerates it
    }
    let ratio = width as f64 / height as f64;
    Some(PhotoItem {
        id,
        filename: value_str(refv, "filename").unwrap_or_default(),
        relative_path: value_str(refv, "relativePath").unwrap_or_default(),
        absolute_path: found.to_string_lossy().to_string(),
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
        capture_date: value_str(refv, "captureDate").unwrap_or_default(),
        date_source: value_str(refv, "dateSource").unwrap_or_else(|| "file".into()),
        rating: refv.get("rating").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        format: value_str(refv, "format").unwrap_or_else(|| ext_of(found)),
        color_space: value_str(refv, "colorSpace").unwrap_or_else(|| "srgb".into()),
        has_embedded_profile: refv
            .get("hasEmbeddedProfile")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        file_size: stored_size,
        hash,
        missing: false,
    })
}

fn resolve_one_ref(
    refv: &serde_json::Value,
    project_dir: Option<&str>,
    folder_index: &std::collections::HashMap<String, PathBuf>,
    sample_dir: Option<&Path>,
    cache: &Path,
) -> Option<PhotoItem> {
    let filename = value_str(refv, "filename").unwrap_or_default();
    let abs_opt = value_str(refv, "absolutePath");
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let (Some(dir), Some(rel)) = (project_dir, value_str(refv, "relativePath")) {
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
        .or_else(|| folder_index.get(&filename).cloned())
        .or_else(|| resolve_sample_fallback(abs_opt.as_deref(), &filename, sample_dir))?;
    if let Some(item) = item_from_ref(refv, &found, cache) {
        return Some(item);
    }
    let base = found.parent().map(|d| d.to_path_buf());
    let mut item = inspect_photo(&found, base.as_deref(), cache).ok()?;
    // Preserve identity/metadata from the project ref.
    if let Some(id) = value_str(refv, "id").filter(|v| !v.is_empty()) {
        item.id = id;
    }
    if let Some(r) = refv.get("rating").and_then(|v| v.as_u64()) {
        item.rating = r as u32;
    }
    if let Some(d) = value_str(refv, "captureDate").filter(|v| !v.is_empty()) {
        item.capture_date = d;
    }
    if let Some(sv) = value_str(refv, "subfolder").filter(|v| !v.is_empty()) {
        item.subfolder = sv;
    }
    if let Some(r) = value_str(refv, "relativePath").filter(|v| !v.is_empty()) {
        item.relative_path = r;
    }
    if let Some(d) = value_str(refv, "dateSource").filter(|v| !v.is_empty()) {
        item.date_source = d;
    }
    Some(item)
}

fn resolve_refs(
    refs: &[serde_json::Value],
    project_dir: Option<&str>,
    folders: &[PathBuf],
    sample_dir: Option<&Path>,
    cache: &Path,
) -> (Vec<PhotoItem>, usize) {
    // Index source folders ONCE (was: full recursive rescan per missing
    // photo). Only built when some ref might need the filename fallback.
    let mut folder_index: std::collections::HashMap<String, PathBuf> = Default::default();
    for folder in folders {
        let mut files = Vec::new();
        collect_files(folder, true, &mut files);
        for f in files {
            if let Some(name) = f.file_name().map(|n| n.to_string_lossy().to_string()) {
                folder_index.entry(name).or_insert(f);
            }
        }
    }
    // Parallel: full inspect (decode/hash) is CPU+IO heavy on cache miss.
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);
    let chunk = refs.len().div_ceil(threads.max(1)).max(1);
    let results: Vec<Option<PhotoItem>> = std::thread::scope(|scope| {
        let handles: Vec<_> = refs
            .chunks(chunk)
            .map(|part| {
                let folder_index = &folder_index;
                scope.spawn(move || {
                    part.iter()
                        .map(|r| resolve_one_ref(r, project_dir, folder_index, sample_dir, cache))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap_or_default())
            .collect()
    });
    let mut missing_count = 0;
    let photos = results
        .into_iter()
        .zip(refs.iter())
        .map(|(item, refv)| match item {
            Some(item) => item,
            None => {
                missing_count += 1;
                missing_item(refv)
            }
        })
        .collect();
    (photos, missing_count)
}

#[tauri::command]
pub async fn resolve_photos(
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

    let cache_bg = cache.clone();
    let (photos, missing_count) = tauri::async_runtime::spawn_blocking(move || {
        resolve_refs(
            &refs,
            project_dir.as_deref(),
            &folders,
            sample_dir.as_deref(),
            &cache_bg,
        )
    })
    .await
    .map_err(|e| e.to_string())?;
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
pub fn relink_folder(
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
pub fn clear_cache(app: tauri::AppHandle) -> Result<ClearCacheResult, String> {
    let dir = cache_dir(&app);
    let cleared = dir_size(&dir);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(ClearCacheResult { cleared_bytes: cleared })
}


#[cfg(test)]
mod media_tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("folio-media-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Manual benchmark (not CI): FOLIO_BENCH_DIR=<dir of photos> \
    /// cargo test --release bench_resolve -- --ignored --nocapture
    /// Times re-resolving a stored project's photos (the project-open path).
    #[test]
    #[ignore]
    fn bench_resolve_stored_photos() {
        let dir = PathBuf::from(std::env::var("FOLIO_BENCH_DIR").expect("FOLIO_BENCH_DIR"));
        let cache = dir.join("../cache");
        std::fs::create_dir_all(&cache).unwrap();
        let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jpg"))
            .collect();
        files.sort();
        // Refs as stored in a project record: full metadata already known.
        let refs: Vec<serde_json::Value> = files
            .iter()
            .map(|p| {
                serde_json::json!({
                    "id": photo_id(p),
                    "filename": p.file_name().unwrap().to_string_lossy(),
                    "absolutePath": p.to_string_lossy(),
                    "relativePath": p.file_name().unwrap().to_string_lossy(),
                    "subfolder": "",
                    "width": 4000, "height": 3000,
                    "captureDate": "2026-08-12T10:00:00",
                    "dateSource": "exif",
                    "rating": 4,
                    "format": "jpg",
                    "colorSpace": "srgb",
                    "hasEmbeddedProfile": false,
                    "fileSize": std::fs::metadata(p).unwrap().len(),
                    "hash": "0123456789abcdef",
                })
            })
            .collect();
        let t = std::time::Instant::now();
        let (photos, missing) = resolve_refs(&refs, None, &[], None, &cache);
        eprintln!(
            "BENCH resolve {} photos ({} missing) in {:?}",
            photos.len(),
            missing,
            t.elapsed()
        );
        assert_eq!(missing, 0);
    }

    #[test]
    fn item_from_ref_fast_path_and_change_detection() {
        let dir = temp_dir("fast-path");
        let photo = dir.join("IMG_1.jpg");
        std::fs::write(&photo, b"1234567890").unwrap();
        let cache = dir.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("abc-thumb.jpg"), b"t").unwrap();
        std::fs::write(cache.join("abc-preview.jpg"), b"p").unwrap();
        let refv = serde_json::json!({
            "id": "abc", "filename": "IMG_1.jpg", "width": 4000, "height": 3000,
            "hash": "deadbeef", "fileSize": 10, "rating": 5,
            "captureDate": "2026-01-01T00:00:00", "dateSource": "exif"
        });
        let item = item_from_ref(&refv, &photo, &cache).expect("fast path");
        assert_eq!(item.rating, 5);
        assert_eq!(item.hash, "deadbeef");
        // Size changed -> no fast path (full inspect instead).
        std::fs::write(&photo, b"12345678901").unwrap();
        assert!(item_from_ref(&refv, &photo, &cache).is_none());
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

        // Nested subfolder inside sample-photos (e.g. /usr/share/folio/sample-photos/2026-08-alps/...).
        let nested_dir = dir.join("2026-08-alps");
        std::fs::create_dir_all(&nested_dir).unwrap();
        let nested_file = nested_dir.join("DSC_20260812_alpine_lake.jpg");
        std::fs::write(&nested_file, b"nested-sample-bytes").unwrap();
        let resolved_nested = resolve_sample_fallback(
            Some("/old/path/sample-photos/2026-08-alps/DSC_20260812_alpine_lake.jpg"),
            "DSC_20260812_alpine_lake.jpg",
            Some(&dir),
        );
        assert_eq!(resolved_nested, Some(nested_file));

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
