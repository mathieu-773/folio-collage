use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, ImageDecoder, ImageReader, RgbaImage};
use moxcms::{ColorProfile, Layout, TransformOptions};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

// ---------- Shared atomic file helpers ----------

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub(crate) fn unique_tmp_path(dest: &Path) -> PathBuf {
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "tmp".into());
    match dest.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            parent.join(format!(".{name}.{pid}.{seq}.tmp"))
        }
        _ => PathBuf::from(format!(".{name}.{pid}.{seq}.tmp")),
    }
}

pub(crate) fn write_atomic(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let tmp = unique_tmp_path(dest);
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    std::fs::rename(&tmp, dest).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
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

#[derive(Debug, Clone, Serialize)]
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
    #[serde(default)]
    pub cancelled: bool,
    /// Photos that needed a full pixel decode in this scan.
    #[serde(default)]
    pub full_decodes: usize,
    /// Photos refreshed from header metadata only (no pixel decode).
    #[serde(default)]
    pub metadata_refreshes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanProgressPayload {
    scan_id: String,
    phase: &'static str,
    discovered: usize,
    processed: usize,
    total: usize,
    current_file: String,
    cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanBatchPayload {
    scan_id: String,
    photos: Vec<PhotoItem>,
    cache_dir: String,
}

pub struct ScanCancelState(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl ScanCancelState {
    pub fn new() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
    fn register(&self, scan_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.0.lock() {
            map.insert(scan_id.to_string(), flag.clone());
        }
        flag
    }
    fn cancel(&self, scan_id: &str) {
        if let Ok(map) = self.0.lock() {
            if let Some(flag) = map.get(scan_id) {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }
    fn remove(&self, scan_id: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(scan_id);
        }
    }
}

const SUPPORTED_EXTS: [&str; 9] = ["jpg", "jpeg", "png", "webp", "tiff", "tif", "heic", "heif", "avif"];
/// Image formats Folio cannot decode. In a folder scan these are reported
/// (name + reason) instead of silently skipped; non-image files
/// (.txt/.xmp/.json sidecars etc.) stay ignored.
const UNSUPPORTED_IMAGE_EXTS: [&str; 22] = [
    "bmp", "gif", "jxl", "svg", "ico", "psd", "apng", "cr2", "cr3", "nef", "arw", "dng", "orf",
    "rw2", "raf", "pef", "srw", "erf", "kdc", "mrw", "x3f", "iiq",
];
pub(crate) fn unsupported_format_reason(ext: &str) -> String {
    format!(
        "unsupported format .{ext} (supported: JPG, PNG, WebP, TIFF, HEIC, AVIF)"
    )
}
const META_CACHE_VERSION: u32 = 2;
const MAX_HEIF_META_BYTES: usize = 4 * 1024 * 1024;
const APP_IDENTIFIER: &str = "ch.mathieu.folio";

pub(crate) fn ext_of(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase()
}
/// HEIF-container formats decoded via libheif / heif-convert.
/// AVIF is the same ISO-BMFF container with AV1 coding; libheif decodes
/// it when built with an AV1 decoder (dav1d/aom plugin, present on Ubuntu).
fn is_heic(path: &Path) -> bool {
    matches!(ext_of(path).as_str(), "heic" | "heif" | "avif")
}

/// Stable FNV-1a 64-bit hash, hex.
fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn fnv1a_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a_update(0xcbf2_9ce4_8422_2325, bytes))
}

/// Fast deterministic fingerprint: hashes file size + up to 64 KiB each from
/// start, midpoint, and end (<= 192 KiB read total). Never reads gigabytes
/// during folder scan; produces a valid 16-hex-char cache key.
fn file_fast_fingerprint(path: &Path, file_size: u64) -> String {
    const CHUNK: u64 = 65_536;
    let mut hash = fnv1a_update(0xcbf2_9ce4_8422_2325, &file_size.to_le_bytes());
    if let Ok(mut f) = std::fs::File::open(path) {
        let mut buf = vec![0u8; CHUNK as usize];
        let mut offsets: Vec<u64> = vec![0];
        if file_size > CHUNK * 2 {
            offsets.push(file_size / 2 - CHUNK / 2);
        }
        if file_size > CHUNK {
            offsets.push(file_size.saturating_sub(CHUNK));
        }
        for off in offsets {
            if f.seek(SeekFrom::Start(off)).is_ok() {
                if let Ok(n) = f.read(&mut buf) {
                    if n > 0 {
                        hash = fnv1a_update(hash, &buf[..n]);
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

// ---------- Dates (strictly UTF-8-safe byte scanning) ----------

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
/// Scans ASCII digit bytes directly so non-ASCII filenames can never panic.
fn parse_filename_date(filename: &str) -> Option<String> {
    let bytes = filename.as_bytes();
    let digits = |start: usize, len: usize| -> Option<u32> {
        let slice = bytes.get(start..start.checked_add(len)?)?;
        let mut val: u32 = 0;
        for &b in slice {
            if !b.is_ascii_digit() {
                return None;
            }
            val = val.checked_mul(10)?.checked_add((b - b'0') as u32)?;
        }
        Some(val)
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
        if i + 10 <= bytes.len()
            && (bytes[i + 4] == b'-' || bytes[i + 4] == b'_')
            && bytes[i + 7] == bytes[i + 4]
        {
            if let (Some(mo), Some(d)) = (digits(i + 5, 2), digits(i + 8, 2)) {
                if valid_date(year as i64, mo, d) {
                    let (mut h, mut mi, mut s) = (12, 0, 0);
                    let j = i + 10;
                    if j + 6 <= bytes.len()
                        && (bytes[j] == b'-'
                            || bytes[j] == b'_'
                            || bytes[j] == b' '
                            || bytes[j] == b'T')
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

/// Naive EXIF wall-clock -> unix seconds in the machine's local timezone.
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
        Some(off) => {
            days_from_civil(y, mo, d) * 86_400
                + h as i64 * 3600
                + mi as i64 * 60
                + sec as i64
                - off
        }
        None => local_unix(y, mo, d, h, mi, sec)?,
    };
    Some(iso_from_unix(unix))
}

#[derive(Debug, Clone)]
struct ExifInfo {
    orientation: u32,
    capture_date: Option<String>,
}

fn extract_exif_fields(exif: &exif::Exif) -> ExifInfo {
    let mut info = ExifInfo { orientation: 1, capture_date: None };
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
    for tag in [
        exif::Tag::DateTimeOriginal,
        exif::Tag::DateTimeDigitized,
        exif::Tag::DateTime,
    ] {
        for ifd in [exif::In::PRIMARY, exif::In::THUMBNAIL] {
            if let Some(field) = exif.get_field(tag, ifd) {
                if let exif::Value::Ascii(ref parts) = field.value {
                    if let Some(first) = parts.first() {
                        if let Ok(s) = std::str::from_utf8(first) {
                            if let Some(iso) =
                                parse_exif_datetime(s.trim_end_matches('\0'), offset_secs)
                            {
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

/// Parse an ISO/IEC 23008-12 HEIF `Exif` metadata block.
/// Respects the leading 4-byte big-endian `exif_tiff_header_offset`
/// (standard HEIC uses 6 for `Exif\0\0`; Xiaomi 15 wraps TIFF in
/// `FF E1 <len> Exif\0\0`, giving offset 10) and bypasses
/// `kamadak-exif`'s 128 KiB HEIF container cap.
fn parse_heif_exif_item(buf: &[u8]) -> Result<ExifInfo, String> {
    if buf.len() < 8 {
        return Err("HEIF Exif item too short".into());
    }
    let offset = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let try_tiff = |start: usize| -> Result<ExifInfo, String> {
        if start >= buf.len() {
            return Err(format!("Exif TIFF offset {start} past end ({})", buf.len()));
        }
        let exif = exif::Reader::new()
            .read_raw(buf[start..].to_vec())
            .map_err(|e| e.to_string())?;
        Ok(extract_exif_fields(&exif))
    };
    let primary_err = match 4usize.checked_add(offset) {
        Some(tiff_start) => match try_tiff(tiff_start) {
            Ok(info) => return Ok(info),
            Err(e) => e,
        },
        None => "Exif TIFF offset overflow".into(),
    };
    // Fallback: scan the first 32 bytes for a TIFF header marker (MM\0* or II*\0).
    let limit = buf.len().min(36);
    for i in 4..limit.saturating_sub(3) {
        if &buf[i..i + 4] == b"MM\x00\x2a" || &buf[i..i + 4] == b"II\x2a\x00" {
            if let Ok(info) = try_tiff(i) {
                return Ok(info);
            }
        }
    }
    Err(primary_err)
}

#[cfg(feature = "libheif")]
fn read_heif_metadata_from_handle(handle: &libheif_rs::ImageHandle, path: &Path) -> (ExifInfo, u32) {
    let mut info = ExifInfo { orientation: 1, capture_date: None };
    let mut rating: u32 = 0;

    let exif_count = handle.number_of_metadata_blocks(b"Exif");
    if exif_count > 0 {
        let mut ids = vec![0u32; exif_count as usize];
        let n = handle.metadata_block_ids(&mut ids, b"Exif");
        for id in ids.into_iter().take(n) {
            let size = handle.metadata_size(id);
            if size == 0 || size > MAX_HEIF_META_BYTES {
                eprintln!(
                    "warn: skipping oversized Exif block ({size} bytes) in {}",
                    path.display()
                );
                continue;
            }
            match handle.metadata(id) {
                Ok(buf) => match parse_heif_exif_item(&buf) {
                    Ok(parsed) => {
                        info = parsed;
                        break;
                    }
                    Err(e) => {
                        let line = format!("Exif parse failed for {}: {e}", path.display());
                        eprintln!("warn: {line}");
                        crate::logger::log("warn", "media", &line, None);
                    }
                },
                Err(e) => {
                    let line = format!("Exif read failed for {}: {e}", path.display());
                    eprintln!("warn: {line}");
                    crate::logger::log("warn", "media", &line, None);
                }
            }
        }
    }

    let mime_count = handle.number_of_metadata_blocks(b"mime");
    if mime_count > 0 {
        let mut ids = vec![0u32; mime_count as usize];
        let n = handle.metadata_block_ids(&mut ids, b"mime");
        for id in ids.into_iter().take(n) {
            if handle.metadata_content_type(id) != Some("application/rdf+xml") {
                continue;
            }
            let size = handle.metadata_size(id);
            if size == 0 || size > MAX_HEIF_META_BYTES {
                continue;
            }
            if let Ok(buf) = handle.metadata(id) {
                let r = scan_xmp_rating_bytes(&buf);
                if r > 0 {
                    rating = r;
                    break;
                }
            }
        }
    }

    (info, rating)
}

fn read_exif_container(path: &Path) -> ExifInfo {
    let mut info = ExifInfo { orientation: 1, capture_date: None };
    let Ok(file) = std::fs::File::open(path) else { return info };
    let mut reader = std::io::BufReader::new(file);
    match exif::Reader::new().read_from_container(&mut reader) {
        Ok(exif) => info = extract_exif_fields(&exif),
        Err(exif::Error::NotFound(_)) => {}
        Err(e) => {
            let line = format!("EXIF container read failed for {}: {e}", path.display());
            eprintln!("warn: {line}");
            crate::logger::log("warn", "media", &line, None);
        }
    }
    info
}

fn read_exif(path: &Path) -> ExifInfo {
    #[cfg(feature = "libheif")]
    if is_heic(path) {
        if let Ok(ctx) = libheif_rs::HeifContext::read_from_file(path.to_string_lossy().as_ref()) {
            if let Ok(handle) = ctx.primary_image_handle() {
                let (info, _) = read_heif_metadata_from_handle(&handle, path);
                if info.capture_date.is_some() || info.orientation != 1 {
                    return info;
                }
            }
        }
    }
    read_exif_container(path)
}

/// ASCII case-insensitive byte scan for `xmp:rating` (never panics on
/// Unicode like `İ` because no `String::to_lowercase` offset reuse occurs).
fn scan_xmp_rating_bytes(bytes: &[u8]) -> u32 {
    const NEEDLE: &[u8] = b"xmp:rating";
    if bytes.len() < NEEDLE.len() {
        return 0;
    }
    for i in 0..=bytes.len() - NEEDLE.len() {
        if bytes[i..i + NEEDLE.len()].eq_ignore_ascii_case(NEEDLE) {
            let mut j = i + NEEDLE.len();
            while j < bytes.len()
                && matches!(
                    bytes[j],
                    b'>' | b'=' | b'"' | b'\'' | b' ' | b'\t' | b'\r' | b'\n'
                )
            {
                j += 1;
            }
            let start = j;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b'-') {
                j += 1;
            }
            if j > start {
                if let Ok(s) = std::str::from_utf8(&bytes[start..j]) {
                    if let Ok(v) = s.parse::<i32>() {
                        return v.clamp(0, 5) as u32;
                    }
                }
            }
        }
    }
    0
}

fn scan_xmp_rating(path: &Path) -> u32 {
    let Ok(mut f) = std::fs::File::open(path) else { return 0 };
    let mut buf = vec![0u8; 262_144];
    let n = f.read(&mut buf).unwrap_or(0);
    scan_xmp_rating_bytes(&buf[..n])
}

// ---------- Decode: EXIF orient + ICC/NCLX -> sRGB ----------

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

/// Convert an RGBA image in place using `src_profile -> sRGB` row by row
/// with a single row scratch buffer (zero full-image clones/copies).
fn profile_to_srgb(rgba: &mut RgbaImage, src_profile: &ColorProfile) -> Result<(), String> {
    let dst_profile = ColorProfile::new_srgb();
    let transform = src_profile
        .create_transform_8bit(Layout::Rgba, &dst_profile, Layout::Rgba, TransformOptions::default())
        .map_err(|e| format!("icc transform: {e:?}"))?;
    let (w, _h) = rgba.dimensions();
    let row_len = w as usize * 4;
    if row_len > 0 {
        let mut row_out = vec![0u8; row_len];
        for row in rgba.as_mut().chunks_exact_mut(row_len) {
            transform
                .transform(row, &mut row_out)
                .map_err(|e| format!("icc apply: {e:?}"))?;
            row.copy_from_slice(&row_out);
        }
    }
    Ok(())
}

fn icc_to_srgb(mut rgba: RgbaImage, icc: &[u8]) -> Result<RgbaImage, String> {
    let src_profile = ColorProfile::new_from_slice(icc).map_err(|e| format!("icc parse: {e:?}"))?;
    profile_to_srgb(&mut rgba, &src_profile)?;
    Ok(rgba)
}

#[cfg(feature = "libheif")]
fn heic_has_color_profile(handle: &libheif_rs::ImageHandle) -> bool {
    if handle.color_profile_raw().is_some() {
        return true;
    }
    if let Some(nclx) = handle.color_profile_nclx() {
        use libheif_rs::ColorPrimaries;
        return matches!(
            nclx.color_primaries(),
            ColorPrimaries::SMPTE_EG_432_1
                | ColorPrimaries::SMPTE_RP_431_2
                | ColorPrimaries::ITU_R_BT_2020_2_and_2100_0
        );
    }
    false
}

#[cfg(feature = "libheif")]
fn heic_color_profile(handle: &libheif_rs::ImageHandle) -> Option<ColorProfile> {
    if let Some(raw) = handle.color_profile_raw() {
        if !raw.data.is_empty() {
            match ColorProfile::new_from_slice(&raw.data) {
                Ok(prof) => return Some(prof),
                Err(e) => {
                    let line = format!("HEIC ICC profile parse failed: {e:?}");
                    eprintln!("warn: {line}");
                    crate::logger::log("warn", "media", &line, None);
                }
            }
        }
    }
    if let Some(nclx) = handle.color_profile_nclx() {
        use libheif_rs::ColorPrimaries as HeifP;
        match nclx.color_primaries() {
            HeifP::SMPTE_EG_432_1 | HeifP::SMPTE_RP_431_2 => {
                return Some(ColorProfile::new_display_p3());
            }
            HeifP::ITU_R_BT_2020_2_and_2100_0 => {
                if let (Ok(cp), Ok(tc)) = (
                    moxcms::CicpColorPrimaries::try_from(nclx.color_primaries() as u8),
                    moxcms::TransferCharacteristics::try_from(
                        nclx.transfer_characteristics() as u8,
                    ),
                ) {
                    return Some(ColorProfile::new_from_cicp(moxcms::CicpProfile {
                        color_primaries: cp,
                        transfer_characteristics: tc,
                        matrix_coefficients: moxcms::MatrixCoefficients::Identity,
                        full_range: true,
                    }));
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(feature = "libheif")]
fn decode_handle_to_srgb(
    lib: &libheif_rs::LibHeif,
    handle: &libheif_rs::ImageHandle,
) -> Result<(RgbaImage, bool), String> {
    use libheif_rs::{ColorSpace, RgbChroma};
    let mut out = {
        let image = lib
            .decode(handle, ColorSpace::Rgb(RgbChroma::Rgba), None)
            .map_err(|e| format!("libheif decode: {e}"))?;
        let planes = image.planes();
        let plane = planes.interleaved.ok_or("libheif: no interleaved plane")?;
        let (w, h) = (plane.width, plane.height);
        let mut buf = RgbaImage::new(w, h);
        let row = w as usize * 4;
        for y in 0..h as usize {
            let src = &plane.data[y * plane.stride..y * plane.stride + row];
            buf.as_mut()[y * row..(y + 1) * row].copy_from_slice(src);
        }
        buf
    }; // libheif decoded buffer dropped here before ICC transform
    match heic_color_profile(handle) {
        Some(prof) => match profile_to_srgb(&mut out, &prof) {
            Ok(()) => Ok((out, true)),
            Err(e) => {
                let line = format!("HEIC ICC transform failed ({e}); keeping decoded pixels");
                eprintln!("warn: {line}");
                crate::logger::log("warn", "media", &line, None);
                Ok((out, false))
            }
        },
        None => Ok((out, false)),
    }
}

#[cfg(feature = "libheif")]
fn decode_heic_libheif(path: &Path) -> Result<(RgbaImage, bool), String> {
    let lib = libheif_rs::LibHeif::new();
    let ctx = libheif_rs::HeifContext::read_from_file(path.to_string_lossy().as_ref())
        .map_err(|e| format!("libheif open: {e}"))?;
    let handle = ctx
        .primary_image_handle()
        .map_err(|e| format!("libheif handle: {e}"))?;
    decode_handle_to_srgb(&lib, &handle)
}

#[cfg(feature = "libheif")]
fn heic_header_info(path: &Path) -> Option<(u32, u32, bool)> {
    let ctx = libheif_rs::HeifContext::read_from_file(path.to_string_lossy().as_ref()).ok()?;
    let handle = ctx.primary_image_handle().ok()?;
    Some((handle.width(), handle.height(), heic_has_color_profile(&handle)))
}

/// HEIC fallback: system heif-convert with unique temp file + RAII cleanup.
fn decode_heic_convert(path: &Path) -> Result<(RgbaImage, bool), String> {
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = std::env::temp_dir().join(format!(
        "folio-heic-{}-{}-{seq}.png",
        std::process::id(),
        fnv1a_hex(path.to_string_lossy().as_bytes())
    ));
    let _guard = TempFileGuard(tmp.clone());
    let status = std::process::Command::new("heif-convert")
        .arg(path)
        .arg(&tmp)
        .stdout(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("heif-convert spawn: {e}"))?;
    if !status.success() {
        return Err(format!("heif-convert failed for {}", path.display()));
    }
    let (img, has_icc) = decode_to_srgb_info(&tmp)?;
    if !has_icc {
        eprintln!(
            "warn: heif-convert fallback for {} had no embedded ICC profile; wide-gamut colors may be unconverted",
            path.display()
        );
    }
    Ok((img, has_icc))
}

fn decode_heic(path: &Path) -> Result<(RgbaImage, bool), String> {
    #[cfg(feature = "libheif")]
    {
        match decode_heic_libheif(path) {
            Ok(res) => return Ok(res),
            Err(e) => eprintln!("libheif-rs failed ({e}), falling back to heif-convert"),
        }
    }
    decode_heic_convert(path)
}

/// Single decode entry point. Returns (pixels, had_embedded_icc).
pub fn decode_to_srgb_info(path: &Path) -> Result<(RgbaImage, bool), String> {
    if is_heic(path) {
        return decode_heic(path);
    }
    let reader = ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let icc = decoder.icc_profile().ok().flatten();
    let img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    let img = apply_orientation(img, read_exif_container(path).orientation);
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
        #[cfg(feature = "libheif")]
        return heic_header_info(path);
        #[cfg(not(feature = "libheif"))]
        return None;
    }
    let reader = ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    let has_icc = decoder.icc_profile().ok().flatten().is_some();
    let orient = read_exif_container(path).orientation;
    if (5..=8).contains(&orient) {
        Some((h, w, has_icc))
    } else {
        Some((w, h, has_icc))
    }
}

// ---------- App dirs / cache ----------

pub(crate) fn fallback_cache_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("FOLIO_CACHE_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    if let Ok(x) = std::env::var("XDG_CACHE_HOME") {
        if !x.is_empty() {
            return PathBuf::from(x).join(APP_IDENTIFIER).join("folio-cache");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home)
        .join(".cache")
        .join(APP_IDENTIFIER)
        .join("folio-cache")
}

pub(crate) fn fallback_data_dir() -> PathBuf {
    if let Ok(x) = std::env::var("XDG_DATA_HOME") {
        if !x.is_empty() {
            return PathBuf::from(x).join(APP_IDENTIFIER);
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home)
        .join(".local")
        .join("share")
        .join(APP_IDENTIFIER)
}

fn cache_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(override_dir) = std::env::var("FOLIO_CACHE_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    app.path()
        .app_cache_dir()
        .map(|d| d.join("folio-cache"))
        .unwrap_or_else(|_| fallback_cache_dir())
}

pub(crate) fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path().app_data_dir().unwrap_or_else(|_| fallback_data_dir())
}

fn file_mtime_pair(meta: &std::fs::Metadata) -> (i64, u32) {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs() as i64, d.subsec_nanos()))
        .unwrap_or((0, 0))
}

fn cache_fresh(cache_file: &Path, source: &Path) -> bool {
    let (Ok(cm), Ok(sm)) = (std::fs::metadata(cache_file), std::fs::metadata(source)) else {
        return false;
    };
    if cm.len() == 0 {
        return false;
    }
    let (Ok(ct), Ok(st)) = (cm.modified(), sm.modified()) else {
        return false;
    };
    ct >= st
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedMeta {
    v: u32,
    file_size: u64,
    mtime_secs: i64,
    mtime_nanos: u32,
    width: u32,
    height: u32,
    capture_date: String,
    date_source: String,
    rating: u32,
    has_embedded_profile: bool,
    color_space: String,
    hash: String,
}

fn meta_cache_path(cache: &Path, id: &str) -> PathBuf {
    cache.join(format!("{id}-meta.json"))
}

fn read_meta_cache(cache: &Path, id: &str, file_size: u64, mtime: (i64, u32)) -> Option<CachedMeta> {
    let text = std::fs::read_to_string(meta_cache_path(cache, id)).ok()?;
    let m: CachedMeta = serde_json::from_str(&text).ok()?;
    if m.v == META_CACHE_VERSION
        && m.file_size == file_size
        && m.mtime_secs == mtime.0
        && m.mtime_nanos == mtime.1
        && m.width > 0
        && m.height > 0
        && !m.hash.is_empty()
    {
        Some(m)
    } else {
        None
    }
}

fn read_meta_cache_latest(cache: &Path, id: &str) -> Option<CachedMeta> {
    let text = std::fs::read_to_string(meta_cache_path(cache, id)).ok()?;
    let m: CachedMeta = serde_json::from_str(&text).ok()?;
    if m.v == META_CACHE_VERSION && m.width > 0 && m.height > 0 && !m.hash.is_empty() {
        Some(m)
    } else {
        None
    }
}

fn cache_image_present(path: &Path) -> bool {
    std::fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false)
}

/// Advance a cache image's mtime past a source whose bytes did not change
/// (touch/copy/restore-mtime), so later opens stay on the zero-decode path.
fn touch_cache_file(path: &Path, when: Option<SystemTime>) {
    let when = when.unwrap_or_else(SystemTime::now);
    if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(when);
    }
}

fn write_meta_cache(cache: &Path, id: &str, m: &CachedMeta) {
    if let Ok(text) = serde_json::to_string(m) {
        if let Err(e) = write_atomic(&meta_cache_path(cache, id), text.as_bytes()) {
            let line = format!("failed to write meta cache for {id}: {e}");
            eprintln!("warn: {line}");
            crate::logger::log("warn", "media", &line, None);
        }
    }
}

fn resize_rgba_simd(resizer: &mut Resizer, src: &RgbaImage, max_dim: u32) -> Result<RgbaImage, String> {
    let (w, h) = src.dimensions();
    let scale = (max_dim as f64 / w.max(h).max(1) as f64).min(1.0);
    if scale >= 1.0 {
        return Ok(src.clone());
    }
    let nw = ((w as f64 * scale).round() as u32).max(1);
    let nh = ((h as f64 * scale).round() as u32).max(1);
    let src_view = ImageRef::new(w, h, src.as_raw(), PixelType::U8x4).map_err(|e| e.to_string())?;
    let mut dst = Image::new(nw, nh, PixelType::U8x4);
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    resizer.resize(&src_view, &mut dst, &opts).map_err(|e| e.to_string())?;
    RgbaImage::from_raw(nw, nh, dst.into_vec()).ok_or_else(|| "resize buffer mismatch".into())
}

fn encode_cache_jpeg(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let (w, h) = img.dimensions();
    let mut buf = Vec::with_capacity((w as usize * h as usize) / 4 + 1024);
    let enc = jpeg_encoder::Encoder::new(&mut buf, 85);
    enc.encode(
        img.as_raw(),
        w.min(u16::MAX as u32) as u16,
        h.min(u16::MAX as u32) as u16,
        jpeg_encoder::ColorType::Rgba,
    )
    .map_err(|e| e.to_string())?;
    Ok(buf)
}

/// Generates preview (max 1600px) from full-res via SIMD Lanczos3, then
/// derives thumb (max 400px) from preview, writing both atomically.
fn write_cache_images(id: &str, source: &Path, img: &RgbaImage, dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let preview_path = dir.join(format!("{id}-preview.jpg"));
    let thumb_path = dir.join(format!("{id}-thumb.jpg"));
    let need_preview = !cache_fresh(&preview_path, source);
    let need_thumb = !cache_fresh(&thumb_path, source);
    if !need_preview && !need_thumb {
        return Ok(());
    }
    let mut resizer = Resizer::new();
    let preview_img = resize_rgba_simd(&mut resizer, img, 1600)?;
    if need_preview {
        let bytes = encode_cache_jpeg(&preview_img)?;
        write_atomic(&preview_path, &bytes)?;
    }
    if need_thumb {
        let thumb_img = resize_rgba_simd(&mut resizer, &preview_img, 400)?;
        let bytes = encode_cache_jpeg(&thumb_img)?;
        write_atomic(&thumb_path, &bytes)?;
    }
    Ok(())
}

// ---------- Inspect / scan ----------

fn orientation_label(ratio: f64) -> &'static str {
    if ratio > 1.08 {
        "landscape"
    } else if ratio < 1.0 / 1.08 {
        "portrait"
    } else {
        "square"
    }
}

fn build_relative_and_subfolder(abs: &Path, base_folder: Option<&Path>, filename: &str) -> (String, String) {
    match base_folder {
        Some(base) => {
            let rel = abs.strip_prefix(base).unwrap_or(abs);
            let rel_str = rel.to_string_lossy().to_string();
            let sub = rel
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            (rel_str, sub)
        }
        None => (filename.to_string(), String::new()),
    }
}

fn fallback_date_for(filename: &str, meta: &std::fs::Metadata) -> (String, &'static str) {
    if let Some(d) = parse_filename_date(filename) {
        (d, "filename")
    } else {
        let secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        (iso_from_unix(secs), "file")
    }
}

/// Cold HEIC path: open `HeifContext` once to extract Exif, XMP, ICC, and pixels.
#[cfg(feature = "libheif")]
fn inspect_heic_cold(path: &Path) -> Result<(RgbaImage, bool, ExifInfo, u32), String> {
    let lib = libheif_rs::LibHeif::new();
    let ctx = libheif_rs::HeifContext::read_from_file(path.to_string_lossy().as_ref())
        .map_err(|e| format!("libheif open: {e}"))?;
    let handle = ctx
        .primary_image_handle()
        .map_err(|e| format!("libheif handle: {e}"))?;
    let (exif_info, xmp_rating) = read_heif_metadata_from_handle(&handle, path);
    let (img, has_icc) = decode_handle_to_srgb(&lib, &handle)?;
    Ok((img, has_icc, exif_info, xmp_rating))
}

/// Header-only EXIF + XMP rating. Never decodes pixels: HEIC reads
/// container metadata blocks, other formats parse the EXIF container
/// and scan the first 256 KiB for xmp:Rating.
fn read_header_metadata(abs: &Path) -> (ExifInfo, u32) {
    if is_heic(abs) {
        #[cfg(feature = "libheif")]
        {
            if let Ok(ctx) = libheif_rs::HeifContext::read_from_file(abs.to_string_lossy().as_ref()) {
                if let Ok(handle) = ctx.primary_image_handle() {
                    let (info, rating) = read_heif_metadata_from_handle(&handle, abs);
                    let rating = if rating > 0 { rating } else { scan_xmp_rating(abs) };
                    return (info, rating);
                }
            }
        }
        (read_exif_container(abs), scan_xmp_rating(abs))
    } else {
        (read_exif_container(abs), scan_xmp_rating(abs))
    }
}

/// How an inspect obtained its data, for scan accounting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InspectKind {
    /// Warm meta cache, zero file reads.
    Cached,
    /// Header metadata only, no pixel decode.
    Metadata,
    /// Full pixel decode (thumb/preview regenerated as needed).
    FullDecode,
}

fn inspect_photo(path: &Path, base_folder: Option<&Path>, cache: &Path) -> Result<PhotoItem, String> {
    inspect_photo_mode(path, base_folder, cache, false).map(|(item, _)| item)
}

/// `metadata_only` (Rescan Library): cached files refresh EXIF/stars/
/// dates from headers only — no pixel decode, hash/thumb/smart detections
/// untouched. This covers unchanged size+mtime, plus a pure mtime change
/// where the bytes still match the cached fingerprint. A genuinely
/// changed file (different bytes, dims, or missing cache) falls through
/// to the full inspect for that photo only.
fn inspect_photo_mode(
    path: &Path,
    base_folder: Option<&Path>,
    cache: &Path,
    metadata_only: bool,
) -> Result<(PhotoItem, InspectKind), String> {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let meta = std::fs::metadata(&abs).map_err(|e| e.to_string())?;
    let file_size = meta.len();
    let mtime = file_mtime_pair(&meta);
    let id = photo_id(&abs);
    let filename = abs
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let (relative_path, subfolder) = build_relative_and_subfolder(&abs, base_folder, &filename);

    let thumb = cache.join(format!("{id}-thumb.jpg"));
    let preview = cache.join(format!("{id}-preview.jpg"));
    let cache_ok = cache_fresh(&thumb, &abs) && cache_fresh(&preview, &abs);

    if metadata_only && cache_image_present(&thumb) && cache_image_present(&preview) {
        let fresh = if cache_ok {
            read_meta_cache(cache, &id, file_size, mtime)
        } else {
            None
        };
        let (maybe_meta, stale_mtime) = if fresh.is_some() {
            (fresh, false)
        } else {
            let same_bytes = read_meta_cache_latest(cache, &id)
                .filter(|m| m.file_size == file_size
                    && file_fast_fingerprint(&abs, file_size) == m.hash);
            (same_bytes, true)
        };
        if let Some(m) = maybe_meta {
            // Header dims must still agree; a same-size/mtime swap with
            // different dimensions is a changed photo, inspect fully.
            let dims_ok = header_info(&abs).map(|(w, h, _)| w == m.width && h == m.height).unwrap_or(true);
            if dims_ok {
                let (exif_info, rating) = read_header_metadata(&abs);
                let (capture_date, date_source) = match exif_info.capture_date {
                    Some(d) => (d, "exif".to_string()),
                    None => {
                        let (d, src) = fallback_date_for(&filename, &meta);
                        (d, src.to_string())
                    }
                };
                if stale_mtime || rating != m.rating || capture_date != m.capture_date {
                    write_meta_cache(cache, &id, &CachedMeta {
                        v: META_CACHE_VERSION,
                        file_size,
                        mtime_secs: mtime.0,
                        mtime_nanos: mtime.1,
                        width: m.width,
                        height: m.height,
                        capture_date: capture_date.clone(),
                        date_source: date_source.clone(),
                        rating,
                        has_embedded_profile: m.has_embedded_profile,
                        color_space: m.color_space.clone(),
                        hash: m.hash.clone(),
                    });
                    if stale_mtime {
                        let when = meta.modified().ok();
                        touch_cache_file(&thumb, when);
                        touch_cache_file(&preview, when);
                    }
                }
                let ratio = m.width as f64 / m.height as f64;
                return Ok((PhotoItem {
                    id,
                    filename,
                    relative_path,
                    absolute_path: abs.to_string_lossy().to_string(),
                    subfolder,
                    width: m.width,
                    height: m.height,
                    aspect_ratio: ratio,
                    orientation_type: orientation_label(ratio).into(),
                    capture_date,
                    date_source,
                    rating,
                    format: ext_of(&abs),
                    color_space: m.color_space,
                    has_embedded_profile: m.has_embedded_profile,
                    file_size,
                    hash: m.hash,
                    missing: false,
                }, InspectKind::Metadata));
            }
        }
    }

    // Fast warm path: sidecar meta + both fresh non-empty cache images -> zero file reads.
    if cache_ok {
        if let Some(m) = read_meta_cache(cache, &id, file_size, mtime) {
            let ratio = m.width as f64 / m.height as f64;
            return Ok((PhotoItem {
                id,
                filename,
                relative_path,
                absolute_path: abs.to_string_lossy().to_string(),
                subfolder,
                width: m.width,
                height: m.height,
                aspect_ratio: ratio,
                orientation_type: orientation_label(ratio).into(),
                capture_date: m.capture_date,
                date_source: m.date_source,
                rating: m.rating,
                format: ext_of(&abs),
                color_space: m.color_space,
                has_embedded_profile: m.has_embedded_profile,
                file_size,
                hash: m.hash,
                missing: false,
            }, InspectKind::Cached));
        }
    }

    let (width, height, has_icc, exif_info, rating, decoded) = if cache_ok {
        if let Some((w, h, icc)) = header_info(&abs) {
            let (ex, rt) = read_header_metadata(&abs);
            (w, h, icc, ex, rt, false)
        } else {
            let (img, has_icc) = decode_to_srgb_info(&abs)?;
            let (w, h) = img.dimensions();
            if let Err(e) = write_cache_images(&id, &abs, &img, cache) {
                let line = format!("cache write failed for {}: {e}", abs.display());
                eprintln!("warn: {line}");
                crate::logger::log("warn", "media", &line, None);
            }
            (w, h, has_icc, read_exif(&abs), scan_xmp_rating(&abs), true)
        }
    } else if is_heic(&abs) {
        #[cfg(feature = "libheif")]
        match inspect_heic_cold(&abs) {
            Ok((img, has_icc, ex, rt)) => {
                let (w, h) = img.dimensions();
                if let Err(e) = write_cache_images(&id, &abs, &img, cache) {
                    let line = format!("cache write failed for {}: {e}", abs.display());
                    eprintln!("warn: {line}");
                    crate::logger::log("warn", "media", &line, None);
                }
                let final_rating = if rt > 0 { rt } else { scan_xmp_rating(&abs) };
                (w, h, has_icc, ex, final_rating, true)
            }
            Err(e) => {
                eprintln!("libheif-rs failed ({e}), falling back to heif-convert");
                let (img, conv_icc) = decode_heic_convert(&abs)?;
                let (w, h) = img.dimensions();
                if let Err(we) = write_cache_images(&id, &abs, &img, cache) {
                    let line = format!("cache write failed for {}: {we}", abs.display());
                    eprintln!("warn: {line}");
                    crate::logger::log("warn", "media", &line, None);
                }
                (w, h, conv_icc, read_exif_container(&abs), scan_xmp_rating(&abs), true)
            }
        }
        #[cfg(not(feature = "libheif"))]
        {
            let (img, conv_icc) = decode_heic_convert(&abs)?;
            let (w, h) = img.dimensions();
            if let Err(we) = write_cache_images(&id, &abs, &img, cache) {
                let line = format!("cache write failed for {}: {we}", abs.display());
                eprintln!("warn: {line}");
                crate::logger::log("warn", "media", &line, None);
            }
            (w, h, conv_icc, read_exif_container(&abs), scan_xmp_rating(&abs), true)
        }
    } else {
        let (img, has_icc) = decode_to_srgb_info(&abs)?;
        let (w, h) = img.dimensions();
        if let Err(e) = write_cache_images(&id, &abs, &img, cache) {
            let line = format!("cache write failed for {}: {e}", abs.display());
            eprintln!("warn: {line}");
            crate::logger::log("warn", "media", &line, None);
        }
        (w, h, has_icc, read_exif_container(&abs), scan_xmp_rating(&abs), true)
    };

    let (capture_date, date_source) = match exif_info.capture_date {
        Some(d) => (d, "exif"),
        None => fallback_date_for(&filename, &meta),
    };
    let color_space = if has_icc { "icc-converted-srgb" } else { "srgb" }.to_string();
    let hash = file_fast_fingerprint(&abs, file_size);
    let ratio = if height > 0 { width as f64 / height as f64 } else { 1.0 };

    write_meta_cache(
        cache,
        &id,
        &CachedMeta {
            v: META_CACHE_VERSION,
            file_size,
            mtime_secs: mtime.0,
            mtime_nanos: mtime.1,
            width,
            height,
            capture_date: capture_date.clone(),
            date_source: date_source.into(),
            rating,
            has_embedded_profile: has_icc,
            color_space: color_space.clone(),
            hash: hash.clone(),
        },
    );

    Ok((PhotoItem {
        id,
        filename,
        relative_path,
        absolute_path: abs.to_string_lossy().to_string(),
        subfolder,
        width,
        height,
        aspect_ratio: ratio,
        orientation_type: orientation_label(ratio).into(),
        capture_date,
        date_source: date_source.into(),
        rating,
        format: ext_of(&abs),
        color_space,
        has_embedded_profile: has_icc,
        file_size,
        hash,
        missing: false,
    }, if decoded { InspectKind::FullDecode } else { InspectKind::Metadata }))
}

fn dir_key(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
    }
    #[cfg(not(unix))]
    {
        std::fs::canonicalize(path).ok().map(|p| {
            let h = fnv1a_update(0xcbf2_9ce4_8422_2325, p.to_string_lossy().as_bytes());
            (h, 0)
        })
    }
}

fn collect_files(
    dir: &Path,
    recursive: bool,
    acc: &mut Vec<PathBuf>,
    errors: &mut Vec<ScanError>,
    visited: &mut HashSet<(u64, u64)>,
) {
    if let Some(key) = dir_key(dir) {
        if !visited.insert(key) {
            return; // symlink loop guard
        }
    }
    let read = match std::fs::read_dir(dir) {
        Ok(r) => r,
        Err(e) => {
            errors.push(ScanError {
                file: dir.to_string_lossy().to_string(),
                error: format!("cannot read directory: {e}"),
            });
            return;
        }
    };
    let mut entries: Vec<_> = Vec::new();
    for item in read {
        match item {
            Ok(entry) => entries.push(entry),
            Err(e) => errors.push(ScanError {
                file: dir.to_string_lossy().to_string(),
                error: e.to_string(),
            }),
        }
    }
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if recursive {
                collect_files(&path, true, acc, errors, visited);
            }
        } else if SUPPORTED_EXTS.contains(&ext_of(&path).as_str()) {
            acc.push(path);
        } else if UNSUPPORTED_IMAGE_EXTS.contains(&ext_of(&path).as_str()) {
            errors.push(ScanError {
                file: name.clone(),
                error: unsupported_format_reason(&ext_of(&path)),
            });
        }
    }
}

/// Return freed heap pages to the OS. Full-res HEIC/JPEG decodes in the
/// scan pool allocate tens of MB per worker; glibc arenas otherwise keep
/// that RSS for the process lifetime (observed ~1.5 GB with 499 photos).
pub fn trim_memory() {
    #[cfg(target_os = "linux")]
    unsafe { libc::malloc_trim(0); }
}

fn worker_pool_size() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 4)
}

pub(crate) fn scan_folder_with_callbacks(
    folder: &str,
    recursive: bool,
    cache: &Path,
    metadata_only: bool,
    cancel: Option<&AtomicBool>,
    on_progress: Option<&(dyn Fn(usize, usize, usize, &str, &'static str, bool) + Sync)>,
    on_batch: Option<&(dyn Fn(Vec<PhotoItem>) + Sync)>,
) -> Result<ScanResponse, String> {
    let resolved = std::fs::canonicalize(folder).map_err(|e| format!("{folder}: {e}"))?;
    if !resolved.is_dir() {
        return Err(format!("Not a directory: {}", resolved.display()));
    }
    std::fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    let mut dir_errors = Vec::new();
    let mut visited = HashSet::new();
    if let Some(cb) = on_progress {
        cb(0, 0, 0, "", "discovering", false);
    }
    collect_files(&resolved, recursive, &mut files, &mut dir_errors, &mut visited);

    let total = files.len();
    let workers = worker_pool_size().min(total.max(1));
    let cursor = AtomicUsize::new(0);
    let processed = AtomicUsize::new(0);
    let full_decodes = AtomicUsize::new(0);
    let metadata_refreshes = AtomicUsize::new(0);
    let last_progress = Mutex::new(Instant::now());
    let batch_buf: Mutex<(Vec<PhotoItem>, Instant)> = Mutex::new((Vec::new(), Instant::now()));
    let all_photos: Mutex<Vec<(usize, PhotoItem)>> = Mutex::new(Vec::with_capacity(total));
    let all_errors: Mutex<Vec<ScanError>> = Mutex::new(dir_errors);

    if let Some(cb) = on_progress {
        cb(total, 0, total, "", "scanning", false);
    }

    let resolved_ref = &resolved;
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    break;
                }
                let idx = cursor.fetch_add(1, Ordering::Relaxed);
                if idx >= total {
                    break;
                }
                let f = &files[idx];
                let fname = f.file_name().unwrap_or_default().to_string_lossy().to_string();
                match inspect_photo_mode(f, Some(resolved_ref), cache, metadata_only) {
                    Ok((item, kind)) => {
                        match kind {
                            InspectKind::FullDecode => { full_decodes.fetch_add(1, Ordering::Relaxed); }
                            InspectKind::Metadata => { metadata_refreshes.fetch_add(1, Ordering::Relaxed); }
                            InspectKind::Cached => {}
                        }
                        if let Ok(mut list) = all_photos.lock() {
                            list.push((idx, item.clone()));
                        }
                        if let Some(batch_cb) = on_batch {
                            let emit_items = {
                                let Ok(mut guard) = batch_buf.lock() else { continue };
                                guard.0.push(item);
                                if guard.0.len() >= 8 || guard.1.elapsed().as_millis() >= 150 {
                                    guard.1 = Instant::now();
                                    Some(std::mem::take(&mut guard.0))
                                } else {
                                    None
                                }
                            };
                            if let Some(items) = emit_items {
                                batch_cb(items);
                            }
                        }
                    }
                    Err(error) => {
                        if let Ok(mut errs) = all_errors.lock() {
                            errs.push(ScanError { file: fname.clone(), error });
                        }
                    }
                }
                let done = processed.fetch_add(1, Ordering::Relaxed) + 1;
                if let Some(cb) = on_progress {
                    let should_emit = done == total
                        || last_progress
                            .lock()
                            .map(|mut t| {
                                if t.elapsed().as_millis() >= 100 {
                                    *t = Instant::now();
                                    true
                                } else {
                                    false
                                }
                            })
                            .unwrap_or(false);
                    if should_emit {
                        let is_cancelled = cancel.is_some_and(|c| c.load(Ordering::Relaxed));
                        cb(total, done, total, &fname, "scanning", is_cancelled);
                    }
                }
            });
        }
    });

    if let Some(batch_cb) = on_batch {
        if let Ok(mut guard) = batch_buf.lock() {
            if !guard.0.is_empty() {
                batch_cb(std::mem::take(&mut guard.0));
            }
        }
    }

    let was_cancelled = cancel.is_some_and(|c| c.load(Ordering::Relaxed));
    let mut photos_with_idx = all_photos.into_inner().unwrap_or_default();
    photos_with_idx.sort_by_key(|(i, _)| *i);
    let photos: Vec<PhotoItem> = photos_with_idx.into_iter().map(|(_, p)| p).collect();
    let errors = all_errors.into_inner().unwrap_or_default();
    if let Some(cb) = on_progress {
        cb(total, processed.load(Ordering::Relaxed), total, "", "done", was_cancelled);
    }

    trim_memory();
    Ok(ScanResponse {
        folder: resolved.to_string_lossy().to_string(),
        recursive,
        skipped: errors.len(),
        photos,
        errors,
        cache_dir: cache.to_string_lossy().to_string(),
        cancelled: was_cancelled,
        full_decodes: full_decodes.load(Ordering::Relaxed),
        metadata_refreshes: metadata_refreshes.load(Ordering::Relaxed),
    })
}

pub(crate) fn scan_folder_impl(folder: &str, recursive: bool, cache: &Path) -> Result<ScanResponse, String> {
    scan_folder_with_callbacks(folder, recursive, cache, false, None, None, None)
}

/// Rescan Library: EXIF/stars/dates from headers only for unchanged
/// files; a changed file gets a full inspect, that photo only.
/// (Production path is the scan_folder command with metadata_only.)
#[cfg(test)]
pub(crate) fn scan_folder_metadata_impl(folder: &str, recursive: bool, cache: &Path) -> Result<ScanResponse, String> {
    scan_folder_with_callbacks(folder, recursive, cache, true, None, None, None)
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

// ---------- Tauri commands (all heavy work runs off main thread) ----------

#[tauri::command]
pub fn cancel_scan(state: tauri::State<'_, ScanCancelState>, scan_id: String) {
    state.cancel(&scan_id);
}

#[tauri::command]
pub async fn scan_folder(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScanCancelState>,
    folder: String,
    recursive: bool,
    scan_id: Option<String>,
    metadata_only: Option<bool>,
) -> Result<ScanResponse, String> {
    let metadata_only = metadata_only.unwrap_or(false);
    let cache = cache_dir(&app);
    let sid = scan_id.clone().unwrap_or_default();
    let flag = if !sid.is_empty() {
        Some(state.register(&sid))
    } else {
        None
    };
    let app_emit = app.clone();
    let cache_str = cache.to_string_lossy().to_string();
    let sid_bg = sid.clone();

    let res = tauri::async_runtime::spawn_blocking(move || {
        let on_progress = |discovered: usize,
                           processed: usize,
                           total: usize,
                           current_file: &str,
                           phase: &'static str,
                           cancelled: bool| {
            if sid_bg.is_empty() {
                return;
            }
            let _ = app_emit.emit(
                "scan:progress",
                ScanProgressPayload {
                    scan_id: sid_bg.clone(),
                    phase,
                    discovered,
                    processed,
                    total,
                    current_file: current_file.to_string(),
                    cancelled,
                },
            );
        };
        let on_batch = |photos: Vec<PhotoItem>| {
            if sid_bg.is_empty() {
                return;
            }
            let _ = app_emit.emit(
                "scan:batch",
                ScanBatchPayload {
                    scan_id: sid_bg.clone(),
                    photos,
                    cache_dir: cache_str.clone(),
                },
            );
        };
        scan_folder_with_callbacks(
            &folder,
            recursive,
            &cache,
            metadata_only,
            flag.as_deref(),
            (!sid_bg.is_empty()).then_some(&on_progress as _),
            (!sid_bg.is_empty()).then_some(&on_batch as _),
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    if !sid.is_empty() {
        state.remove(&sid);
    }
    res
}

#[tauri::command]
pub async fn load_sample_photos(app: tauri::AppHandle) -> Result<ScanResponse, String> {
    let resource = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("sample-photos"))
        .filter(|p| p.is_dir());
    let dir = resource
        .or_else(find_sample_photos)
        .ok_or("sample-photos directory not found")?;
    let cache = cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        scan_folder_impl(&dir.to_string_lossy(), true, &cache)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn inspect_file(app: tauri::AppHandle, path: String) -> Result<PhotoItem, String> {
    let cache = cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        let base = p.parent().map(|d| d.to_path_buf());
        inspect_photo(&p, base.as_deref(), &cache)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn save_upload_to_dir(dir: &Path, cache: &Path, name: &str, bytes: &[u8]) -> Result<PhotoItem, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let safe: String = Path::new(name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "upload.jpg".into());
    let ext = ext_of(Path::new(&safe));
    if !SUPPORTED_EXTS.contains(&ext.as_str()) {
        return Err(if ext.is_empty() {
            "unsupported format (no file extension; supported: JPG, PNG, WebP, TIFF, HEIC, AVIF)"
                .into()
        } else {
            unsupported_format_reason(&ext)
        });
    }
    let hash8 = &fnv1a_hex(bytes)[..8];
    let dest = dir.join(format!("{hash8}-{safe}"));
    if !dest.exists() {
        write_atomic(&dest, bytes)?;
    }
    let result = inspect_photo(&dest, Some(dir), cache);
    if result.is_err() {
        let _ = std::fs::remove_file(&dest);
    }
    result
}

#[tauri::command]
pub async fn save_upload(app: tauri::AppHandle, name: String, bytes: Vec<u8>) -> Result<PhotoItem, String> {
    let dir = data_dir(&app).join("imports");
    let cache = cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || save_upload_to_dir(&dir, &cache, &name, &bytes))
        .await
        .map_err(|e| e.to_string())?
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
        orientation_type: orientation_label(ratio).into(),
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

fn find_by_filename(filename: &str, folders: &[PathBuf]) -> Option<PathBuf> {
    let mut visited = HashSet::new();
    let mut errs = Vec::new();
    for folder in folders {
        let mut files = Vec::new();
        collect_files(folder, true, &mut files, &mut errs, &mut visited);
        if let Some(found) = files
            .into_iter()
            .find(|f| f.file_name().map(|n| n.to_string_lossy() == filename).unwrap_or(false))
        {
            return Some(found);
        }
    }
    None
}

fn disambiguate_candidate<'a>(
    matches: &'a [PathBuf],
    rel_hint: Option<&str>,
    size_hint: Option<u64>,
) -> Option<&'a PathBuf> {
    if matches.len() == 1 {
        return Some(&matches[0]);
    }
    if matches.is_empty() {
        return None;
    }
    if let Some(rel) = rel_hint.filter(|r| !r.is_empty()) {
        let rel_norm = rel.replace('\\', "/");
        let by_rel: Vec<&PathBuf> = matches
            .iter()
            .filter(|p| p.to_string_lossy().replace('\\', "/").ends_with(&rel_norm))
            .collect();
        if by_rel.len() == 1 {
            return Some(by_rel[0]);
        }
    }
    if let Some(sz) = size_hint.filter(|s| *s > 0) {
        let by_sz: Vec<&PathBuf> = matches
            .iter()
            .filter(|p| std::fs::metadata(p).map(|m| m.len() == sz).unwrap_or(false))
            .collect();
        if by_sz.len() == 1 {
            return Some(by_sz[0]);
        }
    }
    None // ambiguous: never silently relink the wrong photo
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

/// Fast path for stored project refs: if the file is unchanged (same size)
/// and both cache images are fresh and non-empty, rebuild with stat only.
fn item_from_ref(refv: &serde_json::Value, found: &Path, cache: &Path) -> Option<PhotoItem> {
    let id = value_str(refv, "id").filter(|v| !v.is_empty())?;
    let width = refv.get("width").and_then(|v| v.as_u64()).filter(|v| *v > 0)? as u32;
    let height = refv.get("height").and_then(|v| v.as_u64()).filter(|v| *v > 0)? as u32;
    let hash = value_str(refv, "hash").filter(|v| !v.is_empty())?;
    let stored_size = refv.get("fileSize").and_then(|v| v.as_u64())?;
    let meta = std::fs::metadata(found).ok()?;
    if meta.len() != stored_size {
        return None;
    }
    let thumb = cache.join(format!("{id}-thumb.jpg"));
    let preview = cache.join(format!("{id}-preview.jpg"));
    if !cache_fresh(&thumb, found) || !cache_fresh(&preview, found) {
        return None;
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
        orientation_type: orientation_label(ratio).into(),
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
    folder_index: &HashMap<String, Vec<PathBuf>>,
    sample_dir: Option<&Path>,
    cache: &Path,
) -> Option<PhotoItem> {
    let filename = value_str(refv, "filename").unwrap_or_default();
    let rel_opt = value_str(refv, "relativePath");
    let abs_opt = value_str(refv, "absolutePath");
    let size_opt = refv.get("fileSize").and_then(|v| v.as_u64());
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let (Some(dir), Some(rel)) = (project_dir, &rel_opt) {
        if !rel.is_empty() {
            candidates.push(Path::new(dir).join(rel));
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
        .or_else(|| {
            folder_index
                .get(&filename)
                .and_then(|v| disambiguate_candidate(v, rel_opt.as_deref(), size_opt))
                .cloned()
        })
        .or_else(|| resolve_sample_fallback(abs_opt.as_deref(), &filename, sample_dir))?;
    if let Some(item) = item_from_ref(refv, &found, cache) {
        return Some(item);
    }
    let base = found.parent().map(|d| d.to_path_buf());
    let mut item = inspect_photo(&found, base.as_deref(), cache).ok()?;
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
    if let Some(r) = rel_opt.filter(|v| !v.is_empty()) {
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
    let mut folder_index: HashMap<String, Vec<PathBuf>> = HashMap::new();
    let mut visited = HashSet::new();
    let mut errs = Vec::new();
    for folder in folders {
        let mut files = Vec::new();
        collect_files(folder, true, &mut files, &mut errs, &mut visited);
        for f in files {
            if let Some(name) = f.file_name().map(|n| n.to_string_lossy().to_string()) {
                folder_index.entry(name).or_default().push(f);
            }
        }
    }
    let threads = worker_pool_size();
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
        .filter_map(|v| v.as_str().map(|s| s.to_string()).or_else(|| value_str(v, "path")))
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
pub async fn relink_folder(
    app: tauri::AppHandle,
    missing: Vec<serde_json::Value>,
    search_folder: String,
) -> Result<RelinkResult, String> {
    let cache = cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let folder = PathBuf::from(&search_folder);
        let mut files = Vec::new();
        let mut errs = Vec::new();
        let mut visited = HashSet::new();
        collect_files(&folder, true, &mut files, &mut errs, &mut visited);
        let mut by_name: HashMap<String, Vec<PathBuf>> = HashMap::new();
        for f in files {
            if let Some(name) = f.file_name() {
                by_name
                    .entry(name.to_string_lossy().to_string())
                    .or_default()
                    .push(f);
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
            let rel_hint = value_str(m, "relativePath");
            let size_hint = m.get("fileSize").and_then(|v| v.as_u64());
            if let Some(path) = by_name
                .get(&filename)
                .and_then(|v| disambiguate_candidate(v, rel_hint.as_deref(), size_hint))
            {
                let base = path.parent().map(|d| d.to_path_buf());
                if let Ok(mut item) = inspect_photo(path, base.as_deref(), &cache) {
                    item.id = id.clone();
                    relinked.push(RelinkedEntry { id, item });
                }
            }
        }
        Ok(RelinkResult { relinked })
    })
    .await
    .map_err(|e| e.to_string())?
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSizeResult {
    pub bytes: u64,
}

#[tauri::command]
pub async fn cache_size(app: tauri::AppHandle) -> Result<CacheSizeResult, String> {
    let dir = cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || Ok(CacheSizeResult { bytes: dir_size(&dir) }))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clear_cache(app: tauri::AppHandle) -> Result<ClearCacheResult, String> {
    let dir = cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let cleared = dir_size(&dir);
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
        }
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(ClearCacheResult { cleared_bytes: cleared })
    })
    .await
    .map_err(|e| e.to_string())?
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

    fn build_minimal_tiff_with_date(date: &[u8; 20]) -> Vec<u8> {
        // Big-endian TIFF header + IFD0 (ExifIFD=0x8769) + ExifIFD (DateTimeOriginal=0x9003).
        let mut t = Vec::new();
        t.extend_from_slice(b"MM\x00\x2a"); // 0..4
        t.extend_from_slice(&8u32.to_be_bytes()); // IFD0 offset = 8
        // IFD0 at 8: 2 entries (Orientation=1, ExifIFD) + next=0 -> 2 + 24 + 4 = 30 bytes (end=38)
        t.extend_from_slice(&2u16.to_be_bytes());
        // Entry 1: Orientation (0x0112), SHORT(3), count=1, val=6
        t.extend_from_slice(&0x0112u16.to_be_bytes());
        t.extend_from_slice(&3u16.to_be_bytes());
        t.extend_from_slice(&1u32.to_be_bytes());
        t.extend_from_slice(&6u16.to_be_bytes());
        t.extend_from_slice(&0u16.to_be_bytes());
        // Entry 2: ExifIFD (0x8769), LONG(4), count=1, val=38
        t.extend_from_slice(&0x8769u16.to_be_bytes());
        t.extend_from_slice(&4u16.to_be_bytes());
        t.extend_from_slice(&1u32.to_be_bytes());
        t.extend_from_slice(&38u32.to_be_bytes());
        t.extend_from_slice(&0u32.to_be_bytes()); // next IFD
        // ExifIFD at 38: 1 entry (DateTimeOriginal=0x9003) + next=0 -> 2 + 12 + 4 = 18 bytes (end=56)
        t.extend_from_slice(&1u16.to_be_bytes());
        t.extend_from_slice(&0x9003u16.to_be_bytes());
        t.extend_from_slice(&2u16.to_be_bytes()); // ASCII
        t.extend_from_slice(&20u32.to_be_bytes());
        t.extend_from_slice(&56u32.to_be_bytes());
        t.extend_from_slice(&0u32.to_be_bytes());
        t.extend_from_slice(date);
        t
    }

    #[test]
    fn parse_filename_date_handles_non_ascii_without_panic() {
        assert_eq!(parse_filename_date("ééééé.jpg"), None);
        assert_eq!(parse_filename_date("фото.jpg"), None);
        assert_eq!(parse_filename_date("日本.jpg"), None);
        assert_eq!(
            parse_filename_date("café_20260614_193349.jpg").as_deref(),
            Some("2026-06-14T19:33:49.000Z")
        );
    }

    #[test]
    fn scan_xmp_rating_handles_unicode_expansion_without_panic() {
        // 'İ' expands in lowercase; naive String::to_lowercase byte offsets panic.
        let mut payload = "İ".repeat(9);
        payload.push_str("xmp:Rating=\"4\" 📷");
        assert_eq!(scan_xmp_rating_bytes(payload.as_bytes()), 4);
        assert_eq!(scan_xmp_rating_bytes(b"<xmp:rating>5</xmp:rating>"), 5);
        assert_eq!(scan_xmp_rating_bytes(b"no rating here"), 0);
    }

    #[test]
    fn parse_heif_exif_item_supports_large_xiaomi_offset_10_and_standard_offset_6() {
        let tiff = build_minimal_tiff_with_date(b"2026:06:14 19:33:49\0");

        // Xiaomi-style: offset=10, FF E1 + 2-byte len + "Exif\0\0" + TIFF + padding > 128 KiB
        let mut xiaomi = Vec::with_capacity(140_000);
        xiaomi.extend_from_slice(&10u32.to_be_bytes());
        xiaomi.extend_from_slice(&[0xff, 0xe1, 0x00, 0x40]);
        xiaomi.extend_from_slice(b"Exif\0\0");
        xiaomi.extend_from_slice(&tiff);
        xiaomi.resize(140_000, 0);
        let parsed = parse_heif_exif_item(&xiaomi).expect("xiaomi >128KB Exif must parse");
        assert_eq!(parsed.orientation, 6);
        assert!(parsed.capture_date.as_deref().unwrap().starts_with("2026-06-14"));

        // Standard HEIC: offset=6, "Exif\0\0" + TIFF
        let mut std_buf = Vec::new();
        std_buf.extend_from_slice(&6u32.to_be_bytes());
        std_buf.extend_from_slice(b"Exif\0\0");
        std_buf.extend_from_slice(&tiff);
        let parsed_std = parse_heif_exif_item(&std_buf).expect("standard offset-6 Exif must parse");
        assert_eq!(parsed_std.orientation, 6);
        assert!(parsed_std.capture_date.as_deref().unwrap().starts_with("2026-06-14"));
    }

    #[test]
    fn cache_fresh_rejects_zero_byte_corrupt_file() {
        let dir = temp_dir("zero-cache");
        let src = dir.join("src.jpg");
        let cache_file = dir.join("empty-thumb.jpg");
        std::fs::write(&src, b"source").unwrap();
        std::fs::write(&cache_file, b"").unwrap();
        assert!(!cache_fresh(&cache_file, &src));
        std::fs::write(&cache_file, b"ok").unwrap();
        assert!(cache_fresh(&cache_file, &src));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_upload_does_not_overwrite_duplicate_filenames() {
        let dir = temp_dir("upload-dedup");
        let imports = dir.join("imports");
        let cache = dir.join("cache");
        let img1 = image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 255]));
        let img2 = image::RgbaImage::from_pixel(4, 4, image::Rgba([0, 0, 255, 255]));
        let (mut b1, mut b2) = (Vec::new(), Vec::new());
        img1.write_to(&mut std::io::Cursor::new(&mut b1), image::ImageFormat::Png).unwrap();
        img2.write_to(&mut std::io::Cursor::new(&mut b2), image::ImageFormat::Png).unwrap();
        let p1 = save_upload_to_dir(&imports, &cache, "IMG_0001.png", &b1).unwrap();
        let p2 = save_upload_to_dir(&imports, &cache, "IMG_0001.png", &b2).unwrap();
        assert_ne!(p1.absolute_path, p2.absolute_path);
        assert_ne!(p1.id, p2.id);
        let _ = std::fs::remove_dir_all(&dir);
    }


    #[test]
    fn avif_decodes_and_unsupported_formats_are_reported() {
        // 16x16 red AVIF (libaom still picture), embedded so the test is
        // self-contained. Decode goes through libheif/heif-convert (AV1).
        const TINY_AVIF: &[u8] = &[
            0, 0, 0, 32, 102, 116, 121, 112, 97, 118, 105, 102, 0, 0, 0, 0, 97, 118, 105, 102, 109, 105, 102, 49,
            109, 105, 97, 102, 77, 65, 49, 66, 0, 0, 0, 249, 109, 101, 116, 97, 0, 0, 0, 0, 0, 0, 0, 47, 104,
            100, 108, 114, 0, 0, 0, 0, 0, 0, 0, 0, 112, 105, 99, 116, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 80,
            105, 99, 116, 117, 114, 101, 72, 97, 110, 100, 108, 101, 114, 0, 0, 0, 0, 14, 112, 105, 116, 109, 0,
            0, 0, 0, 0, 1, 0, 0, 0, 30, 105, 108, 111, 99, 0, 0, 0, 0, 68, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 1,
            33, 0, 0, 0, 25, 0, 0, 0, 40, 105, 105, 110, 102, 0, 0, 0, 0, 0, 1, 0, 0, 0, 26, 105, 110, 102, 101,
            2, 0, 0, 0, 0, 1, 0, 0, 97, 118, 48, 49, 67, 111, 108, 111, 114, 0, 0, 0, 0, 106, 105, 112, 114, 112,
            0, 0, 0, 75, 105, 112, 99, 111, 0, 0, 0, 20, 105, 115, 112, 101, 0, 0, 0, 0, 0, 0, 0, 16, 0, 0, 0,
            16, 0, 0, 0, 16, 112, 105, 120, 105, 0, 0, 0, 0, 3, 8, 8, 8, 0, 0, 0, 12, 97, 118, 49, 67, 129, 0,
            12, 0, 0, 0, 0, 19, 99, 111, 108, 114, 110, 99, 108, 120, 0, 2, 0, 2, 0, 2, 0, 0, 0, 0, 23, 105, 112,
            109, 97, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 4, 1, 2, 131, 4, 0, 0, 0, 33, 109, 100, 97, 116, 10, 6, 24,
            12, 255, 218, 0, 128, 50, 15, 28, 128, 0, 0, 88, 0, 0, 0, 169, 143, 56, 120, 27, 20, 120,
        ];
        let bytes = TINY_AVIF;
        let dir = temp_dir("avif");
        std::fs::create_dir_all(&dir).unwrap();
        let avif = dir.join("tiny.avif");
        std::fs::write(&avif, bytes).unwrap();
        assert!(is_heic(&avif));
        match decode_to_srgb(&avif) {
            Ok(img) => assert_eq!((img.width(), img.height()), (16, 16)),
            Err(e) => {
                // Only acceptable when no AV1-capable libheif/heif-convert
                // exists on this machine at all.
                assert!(
                    e.contains("heif-convert") || e.contains("libheif"),
                    "AVIF decode failed unexpectedly: {e}"
                );
                eprintln!("skipping AVIF decode assert, no decoder: {e}");
            }
        }
        // Folder scan: unsupported image formats reported with reason,
        // non-image sidecars ignored.
        std::fs::write(dir.join("raw.cr2"), b"fake").unwrap();
        std::fs::write(dir.join("anim.gif"), b"fake").unwrap();
        std::fs::write(dir.join("notes.txt"), b"hi").unwrap();
        std::fs::write(dir.join("tiny.xmp"), b"<x/>").unwrap();
        let cache = dir.join("cache");
        let res = scan_folder_impl(dir.to_str().unwrap(), false, &cache).unwrap();
        let reported: Vec<&str> = res.errors.iter().map(|e| e.file.as_str()).collect();
        assert!(reported.contains(&"raw.cr2"), "errors: {:?}", res.errors);
        assert!(reported.contains(&"anim.gif"), "errors: {:?}", res.errors);
        assert!(!reported.contains(&"notes.txt"));
        assert!(res
            .errors
            .iter()
            .all(|e| e.error.contains("unsupported format")));
        // Explicit upload of an unsupported format errors with the reason.
        let err = save_upload_to_dir(&dir.join("imports"), &cache, "raw.cr2", b"fake")
            .unwrap_err();
        assert!(err.contains("unsupported format .cr2"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn collect_files_prevents_symlink_loops() {
        let dir = temp_dir("symlink-loop");
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("a.jpg"), b"fake").unwrap();
        std::os::unix::fs::symlink(&dir, sub.join("loop")).unwrap();
        let mut files = Vec::new();
        let mut errs = Vec::new();
        let mut visited = HashSet::new();
        collect_files(&dir, true, &mut files, &mut errs, &mut visited);
        assert_eq!(files.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn item_from_ref_fast_path_checks_size_and_cache() {
        let dir = temp_dir("ref-fast");
        let photo = dir.join("a.jpg");
        std::fs::write(&photo, b"12345").unwrap();
        let cache = dir.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let refv = serde_json::json!({
            "id": "p1", "filename": "a.jpg", "width": 100, "height": 50,
            "fileSize": 5, "hash": "h1", "captureDate": "2026-01-01T00:00:00.000Z"
        });
        assert!(item_from_ref(&refv, &photo, &cache).is_none());
        std::fs::write(cache.join("p1-thumb.jpg"), b"t").unwrap();
        std::fs::write(cache.join("p1-preview.jpg"), b"p").unwrap();
        let item = item_from_ref(&refv, &photo, &cache).unwrap();
        assert_eq!(item.id, "p1");
        assert_eq!(item.width, 100);
        std::fs::write(&photo, b"123456").unwrap();
        assert!(item_from_ref(&refv, &photo, &cache).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }


    fn jpeg_with_rating(color: [u8; 3], rating: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(64, 48, image::Rgb(color));
        let mut jpeg = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut jpeg), image::ImageFormat::Jpeg).unwrap();
        // Insert an XMP APP1 segment right after SOI (FF D8).
        let xmp = format!(
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF><rdf:Description xmp:Rating=\"{rating}\"/></rdf:RDF></x:xmpmeta>"
        );
        let mut payload = b"http://ns.adobe.com/xap/1.0/\0".to_vec();
        payload.extend_from_slice(xmp.as_bytes());
        let seg_len = (payload.len() + 2) as u16;
        let mut out = jpeg[..2].to_vec();
        out.extend_from_slice(&[0xff, 0xe1]);
        out.extend_from_slice(&seg_len.to_be_bytes());
        out.extend_from_slice(&payload);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    #[cfg(unix)]
    fn restore_mtime(path: &Path, mtime: (i64, u32)) {
        let cpath = std::ffi::CString::new(path.to_string_lossy().as_bytes()).unwrap();
        let ts = libc::timespec { tv_sec: mtime.0 as libc::time_t, tv_nsec: mtime.1 as libc::c_long };
        let times = [ts, ts];
        let rc = unsafe { libc::utimensat(libc::AT_FDCWD, cpath.as_ptr(), times.as_ptr(), 0) };
        assert_eq!(rc, 0, "utimensat failed");
    }

    /// Rescan scope: cached library rescans with zero full decodes and
    /// zero smart inferences (hashes unchanged -> smart cache hits),
    /// stars still refresh from headers, and one changed file costs
    /// exactly one decode / one hash change.
    #[cfg(unix)]
    #[test]
    fn metadata_rescan_zero_decode_zero_ml_changed_file_only() {
        let dir = temp_dir("rescan-scope");
        let photos = dir.join("photos");
        let cache = dir.join("cache");
        std::fs::create_dir_all(&photos).unwrap();
        for (name, color, rating) in [
            ("a.jpg", [255, 0, 0], 2),
            ("b.jpg", [0, 255, 0], 3),
            ("c.jpg", [0, 0, 255], 4),
        ] {
            std::fs::write(photos.join(name), jpeg_with_rating(color, rating)).unwrap();
        }
        let first = scan_folder_impl(photos.to_str().unwrap(), true, &cache).unwrap();
        assert_eq!(first.photos.len(), 3);
        assert_eq!(first.full_decodes, 3, "cold scan decodes each photo once");
        let by_name = |resp: &ScanResponse, name: &str| {
            resp.photos.iter().find(|p| p.filename == name).unwrap().clone()
        };
        assert_eq!(by_name(&first, "b.jpg").rating, 3);
        let hashes_before: std::collections::HashMap<String, String> =
            first.photos.iter().map(|p| (p.filename.clone(), p.hash.clone())).collect();
        let thumbs_before: std::collections::HashMap<String, Vec<u8>> = first
            .photos
            .iter()
            .map(|p| (p.filename.clone(), std::fs::read(cache.join(format!("{}-thumb.jpg", p.id))).unwrap()))
            .collect();

        // Seed smart detection cache for every hash, as a prior adhoc
        // indexing pass would have. A rescan must hit all of these.
        let smart_dir = cache.join("smart");
        std::fs::create_dir_all(&smart_dir).unwrap();
        for p in &first.photos {
            std::fs::write(
                smart_dir.join(format!("{}-v2.json", p.hash)),
                "{\"faces\":[],\"objects\":[],\"pipelineVersion\":2}",
            )
            .unwrap();
        }

        // External rating edit preserving size + mtime (ExifTool-style):
        // b.jpg 3 -> 5 stars. Rescan must see it from the header.
        let b_path = photos.join("b.jpg");
        let b_mtime = file_mtime_pair(&std::fs::metadata(&b_path).unwrap());
        std::fs::write(&b_path, jpeg_with_rating([0, 255, 0], 5)).unwrap();
        restore_mtime(&b_path, b_mtime);

        let rescan = scan_folder_metadata_impl(photos.to_str().unwrap(), true, &cache).unwrap();
        assert_eq!(rescan.full_decodes, 0, "metadata rescan must not decode");
        assert_eq!(rescan.metadata_refreshes, 3);
        assert_eq!(by_name(&rescan, "b.jpg").rating, 5, "stars refresh from header");
        for p in &rescan.photos {
            assert_eq!(hashes_before[&p.filename], p.hash, "hash unchanged for {}", p.filename);
            assert_eq!(
                thumbs_before[&p.filename],
                std::fs::read(cache.join(format!("{}-thumb.jpg", p.id))).unwrap(),
                "thumb untouched for {}",
                p.filename
            );
        }
        // Zero smart inferences: every photo is a cache hit, so
        // index_photos returns available without spawning a worker.
        let refs: Vec<crate::smart::PhotoRef> = rescan
            .photos
            .iter()
            .map(|p| crate::smart::PhotoRef {
                id: p.id.clone(),
                path: p.absolute_path.clone(),
                hash: p.hash.clone(),
            })
            .collect();
        let smart = crate::smart::index_photos(refs, cache.to_str().unwrap());
        assert!(smart.available, "all smart cache hits, no worker needed");
        assert_eq!(smart.results.len(), 3);

        // One genuinely changed file: exactly one decode, one hash
        // change, the other two stay metadata-only.
        std::fs::write(photos.join("c.jpg"), jpeg_with_rating([255, 255, 0], 4)).unwrap();
        let rescan2 = scan_folder_metadata_impl(photos.to_str().unwrap(), true, &cache).unwrap();
        assert_eq!(rescan2.full_decodes, 1, "only the changed file decodes");
        assert_eq!(rescan2.metadata_refreshes, 2);
        assert_ne!(hashes_before["c.jpg"], by_name(&rescan2, "c.jpg").hash);
        assert_eq!(hashes_before["a.jpg"], by_name(&rescan2, "a.jpg").hash);
        assert_eq!(hashes_before["b.jpg"], by_name(&rescan2, "b.jpg").hash);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pure mtime change (touch, copy, restored timestamp) with identical
    /// bytes must not decode: Rescan refreshes the cached timestamp and
    /// advances cache image mtimes so later opens stay zero-decode.
    #[cfg(unix)]
    #[test]
    fn metadata_rescan_touch_only_no_decode_and_keeps_cache_fresh() {
        let dir = temp_dir("rescan-touch");
        let photos = dir.join("photos");
        let cache = dir.join("cache");
        std::fs::create_dir_all(&photos).unwrap();
        let path = photos.join("a.jpg");
        std::fs::write(&path, jpeg_with_rating([255, 0, 0], 3)).unwrap();
        let first = scan_folder_impl(photos.to_str().unwrap(), true, &cache).unwrap();
        assert_eq!(first.full_decodes, 1);
        let p = first.photos[0].clone();
        let thumb = cache.join(format!("{}-thumb.jpg", p.id));
        let thumb_bytes = std::fs::read(&thumb).unwrap();
        let (s, ns) = file_mtime_pair(&std::fs::metadata(&path).unwrap());
        restore_mtime(&path, (s + 5, ns));

        let rescan = scan_folder_metadata_impl(photos.to_str().unwrap(), true, &cache).unwrap();
        assert_eq!(rescan.full_decodes, 0, "pure mtime change must not decode");
        assert_eq!(rescan.metadata_refreshes, 1);
        assert_eq!(rescan.photos[0].hash, p.hash);
        assert_eq!(std::fs::read(&thumb).unwrap(), thumb_bytes);
        assert!(cache_fresh(&thumb, &path), "rescan stamps cache mtime past source");
        let normal = scan_folder_impl(photos.to_str().unwrap(), true, &cache).unwrap();
        assert_eq!(normal.full_decodes, 0, "warm scan stays zero-decode");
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
