use crate::media::{data_dir, ext_of, unique_tmp_path, write_atomic};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_ZIP_ENTRIES: usize = 5_000;
const MAX_ZIP_UNCOMPRESSED_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB

// ---------- Generic file & autosave commands ----------

/// Restrict generic text IPC to `.json` files inside `base_dir` (app data dir).
fn validate_app_json_path(base_dir: &Path, path: &str) -> Result<PathBuf, String> {
    let dest = PathBuf::from(path);
    if dest.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(format!("Parent directory traversal is not allowed: {path}"));
    }
    let is_json = dest
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("json"))
        .unwrap_or(false);
    if !is_json {
        return Err(format!("Only .json project files are allowed: {path}"));
    }
    let _ = std::fs::create_dir_all(base_dir);
    let canon_base = std::fs::canonicalize(base_dir)
        .map_err(|e| format!("Cannot resolve app data directory: {e}"))?;
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("JSON path must be inside app data directory: {path}"))?;
    let canon_parent = std::fs::canonicalize(parent)
        .map_err(|_| format!("JSON path directory is missing or outside app data directory: {path}"))?;
    if !canon_parent.starts_with(&canon_base) {
        return Err(format!("JSON path is outside app data directory: {path}"));
    }
    let fname = dest
        .file_name()
        .ok_or_else(|| format!("Invalid JSON file path: {path}"))?;
    Ok(canon_parent.join(fname))
}

#[tauri::command]
pub async fn write_text_file(
    app: tauri::AppHandle,
    path: String,
    contents: String,
) -> Result<(), String> {
    let base = data_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let dest = validate_app_json_path(&base, &path)?;
        write_atomic(&dest, contents.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn export_project_file_sync(path: &str, contents: &str) -> Result<(), String> {
    let dest = PathBuf::from(path);
    if dest.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(format!("Project file path must not contain '..': {path}"));
    }
    if dest
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .as_deref()
        != Some("json")
    {
        return Err(format!("Project file path must end in .json: {path}"));
    }
    let parsed: serde_json::Value = serde_json::from_str(contents)
        .map_err(|e| format!("Invalid project JSON: {e}"))?;
    let is_folio = parsed
        .as_object()
        .map(|obj| obj.contains_key("state") || obj.contains_key("document") || obj.contains_key("pages"))
        .unwrap_or(false);
    if !is_folio {
        return Err("Export payload is not a valid Folio project JSON object".into());
    }
    write_atomic(&dest, contents.as_bytes())
}

/// User-picked project-file export (.folio.json, paths only). The path
/// comes from the native save dialog; require a safe .json path and a
/// valid Folio JSON payload, and write atomically. Unlike write_text_file
/// this is not confined to app data because exporting to Downloads etc.
/// is the point.
#[tauri::command]
pub async fn export_project_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || export_project_file_sync(&path, &contents))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_text_file(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let base = data_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let src = validate_app_json_path(&base, &path)?;
        std::fs::read_to_string(&src).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn autosave_path(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("autosave.json")
}

#[tauri::command]
pub async fn autosave_write(app: tauri::AppHandle, contents: String) -> Result<(), String> {
    let dest = autosave_path(&app);
    tauri::async_runtime::spawn_blocking(move || write_atomic(&dest, contents.as_bytes()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn autosave_read(app: tauri::AppHandle) -> Option<String> {
    let src = autosave_path(&app);
    tauri::async_runtime::spawn_blocking(move || std::fs::read_to_string(src).ok())
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub fn autosave_clear(app: tauri::AppHandle) -> Result<(), String> {
    match std::fs::remove_file(autosave_path(&app)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

// ---------- Project storage + bundle export/import ----------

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_photo_count: Option<usize>,
}

/// For the Project Picker list only: drop *unused* library photos from `state.photos`
/// while preserving every page, frame, and used photo so card/hover previews stay
/// 100% identical. Returns the true original library photo count.
fn trim_unused_photos_for_picker(record: &mut serde_json::Value) -> Option<usize> {
    let state = record.get_mut("state")?.as_object_mut()?;
    let mut used = HashSet::new();
    if let Some(pages) = state.get("pages").and_then(|v| v.as_array()) {
        for pg in pages {
            if let Some(frames) = pg
                .get("document")
                .and_then(|d| d.get("frames"))
                .and_then(|f| f.as_array())
            {
                for fr in frames {
                    if let Some(pid) = fr
                        .get("image")
                        .and_then(|i| i.get("photoId"))
                        .and_then(|p| p.as_str())
                    {
                        used.insert(pid.to_string());
                    }
                }
            }
        }
    }
    let photos = state.get_mut("photos")?.as_array_mut()?;
    let total = photos.len();
    if total > used.len() {
        photos.retain(|ph| {
            ph.get("id")
                .and_then(|v| v.as_str())
                .map(|id| used.contains(id))
                .unwrap_or(false)
        });
    }
    Some(total)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CorruptProjectFile {
    pub filename: String,
    pub path: String,
    pub error: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsListResult {
    pub entries: Vec<ProjectListEntry>,
    pub warnings: Vec<CorruptProjectFile>,
}

#[tauri::command]
pub async fn projects_list(app: tauri::AppHandle) -> Result<ProjectsListResult, String> {
    let dir = projects_dir(&app);
    tauri::async_runtime::spawn_blocking(move || projects_list_in(&dir))
        .await
        .map_err(|e| e.to_string())
}

fn projects_list_in(dir: &Path) -> ProjectsListResult {
    let mut entries = Vec::new();
    let mut warnings = Vec::new();
    let Ok(read) = std::fs::read_dir(dir) else {
        return ProjectsListResult { entries, warnings };
    };
    for entry in read.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let filename = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let path_str = path.to_string_lossy().to_string();
        let bytes = match entry.metadata() {
            Ok(m) => m.len(),
            Err(e) => {
                let msg = e.to_string();
                let line = format!("cannot stat project file {}: {msg}", path.display());
                eprintln!("warn: {line}");
                crate::logger::log("warn", "projects", &line, None);
                warnings.push(CorruptProjectFile { filename, path: path_str, error: msg });
                continue;
            }
        };
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) => {
                let msg = e.to_string();
                let line = format!("unreadable project file {} (preserved on disk): {msg}", path.display());
                eprintln!("warn: {line}");
                crate::logger::log("warn", "projects", &line, None);
                warnings.push(CorruptProjectFile { filename, path: path_str, error: msg });
                continue;
            }
        };
        let mut record = match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(v) => v,
            Err(e) => {
                let msg = e.to_string();
                let line = format!("corrupt project JSON {} (preserved on disk): {msg}", path.display());
                eprintln!("warn: {line}");
                crate::logger::log("warn", "projects", &line, None);
                warnings.push(CorruptProjectFile { filename, path: path_str, error: msg });
                continue;
            }
        };
        let total_photo_count = trim_unused_photos_for_picker(&mut record);
        entries.push(ProjectListEntry { record, bytes, total_photo_count });
    }
    warnings.sort_by(|a, b| a.filename.cmp(&b.filename));
    ProjectsListResult { entries, warnings }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileStat {
    pub mtime_secs: i64,
    pub mtime_nanos: u32,
    pub bytes: u64,
}

fn project_stat_in(dir: &std::path::Path, id: &str) -> Result<Option<ProjectFileStat>, String> {
    let dest = dir.join(format!("{}.json", sanitize_project_id(id)?));
    let meta = match std::fs::metadata(&dest) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let dur = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    let (mtime_secs, mtime_nanos) = dur
        .map(|d| (d.as_secs() as i64, d.subsec_nanos()))
        .unwrap_or((0, 0));
    Ok(Some(ProjectFileStat {
        mtime_secs,
        mtime_nanos,
        bytes: meta.len(),
    }))
}

fn project_read_in(dir: &std::path::Path, id: &str) -> Result<Option<ProjectListEntry>, String> {
    let dest = dir.join(format!("{}.json", sanitize_project_id(id)?));
    let meta = match std::fs::metadata(&dest) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let text = match std::fs::read_to_string(&dest) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let record = serde_json::from_str::<serde_json::Value>(&text)
        .map_err(|e| format!("corrupt project JSON {}: {e}", dest.display()))?;
    let total_photo_count = record
        .get("state")
        .and_then(|s| s.get("photos"))
        .and_then(|p| p.as_array())
        .map(|a| a.len());
    Ok(Some(ProjectListEntry {
        record,
        bytes: meta.len(),
        total_photo_count,
    }))
}

#[tauri::command]
pub async fn project_stat(
    app: tauri::AppHandle,
    id: String,
) -> Result<Option<ProjectFileStat>, String> {
    let dir = projects_dir(&app);
    tauri::async_runtime::spawn_blocking(move || project_stat_in(&dir, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_read(
    app: tauri::AppHandle,
    id: String,
) -> Result<Option<ProjectListEntry>, String> {
    let dir = projects_dir(&app);
    tauri::async_runtime::spawn_blocking(move || project_read_in(&dir, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_write(
    app: tauri::AppHandle,
    record: serde_json::Value,
) -> Result<Option<ProjectFileStat>, String> {
    let dir = projects_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let id = record
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or("Project record has no string id")?;
        let safe_id = sanitize_project_id(id)?;
        let dest = dir.join(format!("{safe_id}.json"));
        // Compact JSON for internal app-data autosaves (smaller & faster than pretty).
        let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
        write_atomic(&dest, &bytes)?;
        project_stat_in(&dir, &safe_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn project_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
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

fn export_project_bundle_sync(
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
    let tmp = unique_tmp_path(&dest);
    let result = (|| -> Result<(usize, usize), String> {
        let file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
        let deflated = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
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
            let Ok(mut src) = std::fs::File::open(&f.source_path) else {
                skipped += 1;
                continue;
            };
            zip.start_file(&f.entry_name, stored).map_err(|e| e.to_string())?;
            std::io::copy(&mut src, &mut zip).map_err(|e| e.to_string())?;
            included += 1;
        }
        let mut inner = zip.finish().map_err(|e| e.to_string())?;
        inner.flush().map_err(|e| e.to_string())?;
        inner.get_ref().sync_all().map_err(|e| e.to_string())?;
        Ok((included, skipped))
    })();
    match result {
        Ok((included_count, skipped_count)) => {
            std::fs::rename(&tmp, &dest).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                e.to_string()
            })?;
            Ok(BundleExportResult { saved_path: out_path, included_count, skipped_count })
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn export_project_bundle(
    out_path: String,
    project_json: String,
    files: Vec<BundleFile>,
) -> Result<BundleExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_project_bundle_sync(out_path, project_json, files)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportResult {
    pub project_json: String,
    pub base_dir: Option<String>,
}

fn import_zip_bundle_with_limits(
    imports: &Path,
    path: &Path,
    max_entries: usize,
    max_total_bytes: u64,
) -> Result<BundleImportResult, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Not a valid zip bundle: {e}"))?;

    if archive.len() > max_entries {
        return Err(format!(
            "Bundle has too many entries ({}, max {max_entries})",
            archive.len()
        ));
    }
    let mut declared_total: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(|e| e.to_string())?;
        declared_total = declared_total
            .checked_add(entry.size())
            .ok_or("Bundle declared uncompressed size overflow")?;
        if declared_total > max_total_bytes {
            return Err(format!(
                "Bundle exceeds maximum uncompressed size ({declared_total} bytes > {max_total_bytes})"
            ));
        }
    }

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

    // Everything after creating `base` runs inside this closure so ANY error
    // (including a late read_to_string failure) removes the temp directory.
    let run = (|| -> Result<BundleImportResult, String> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        let mut extracted_total: u64 = 0;
        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|e| e.to_string())?;
            let Some(enclosed) = entry.enclosed_name() else { continue };
            if entry.is_dir() {
                continue;
            }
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
            let remaining = max_total_bytes.saturating_sub(extracted_total);
            let mut limited = entry.take(remaining.saturating_add(1));
            let mut out = std::fs::File::create(&dest).map_err(|e| e.to_string())?;
            let written = std::io::copy(&mut limited, &mut out).map_err(|e| e.to_string())?;
            extracted_total = extracted_total
                .checked_add(written)
                .ok_or("Bundle extracted size overflow")?;
            if extracted_total > max_total_bytes {
                return Err(format!(
                    "Bundle exceeds maximum uncompressed size ({extracted_total} bytes > {max_total_bytes})"
                ));
            }
            if enclosed.file_name().and_then(|n| n.to_str()) == Some("project.json") {
                candidates.push(enclosed);
            }
        }
        candidates.sort_by_key(|p| p.components().count());
        let project_rel = candidates
            .into_iter()
            .next()
            .ok_or_else(|| "Bundle contains no project.json".to_string())?;
        let project_path = base.join(&project_rel);
        let project_json = std::fs::read_to_string(&project_path).map_err(|e| e.to_string())?;
        let base_dir = project_path
            .parent()
            .map(|p| p.to_string_lossy().to_string());
        Ok(BundleImportResult { project_json, base_dir })
    })();

    if run.is_err() {
        let _ = std::fs::remove_dir_all(&base);
    }
    run
}

fn import_zip_bundle(imports: &Path, path: &Path) -> Result<BundleImportResult, String> {
    import_zip_bundle_with_limits(imports, path, MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_BYTES)
}

#[tauri::command]
pub async fn import_project_bundle(
    app: tauri::AppHandle,
    path: String,
) -> Result<BundleImportResult, String> {
    let imports = data_dir(&app).join("imports");
    tauri::async_runtime::spawn_blocking(move || {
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
            import_zip_bundle(&imports, &p)
        } else {
            let project_json = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
            let base_dir = p
                .parent()
                .filter(|d| !d.as_os_str().is_empty())
                .map(|d| d.to_string_lossy().to_string());
            Ok(BundleImportResult { project_json, base_dir })
        }
    })
    .await
    .map_err(|e| e.to_string())?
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
    fn validate_json_path_rejects_non_json() {
        let base = temp_dir("json-ext");
        std::fs::create_dir_all(&base).unwrap();
        let lower = base.join("foo.folio.json");
        let upper = base.join("foo.JSON");
        assert!(validate_app_json_path(&base, lower.to_str().unwrap()).is_ok());
        assert!(validate_app_json_path(&base, upper.to_str().unwrap()).is_ok());
        assert!(validate_app_json_path(&base, "/etc/passwd").is_err());
        assert!(validate_app_json_path(&base, "/home/user/.bashrc").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn export_project_file_validates_path_and_shape() {
        let dir = temp_dir("export-file");
        let good = dir.join("out.folio.json");
        let valid_payload = r#"{"id":"p1","title":"Demo","state":{"pages":[]}}"#;
        assert!(export_project_file_sync(good.to_str().unwrap(), valid_payload).is_ok());
        assert_eq!(std::fs::read_to_string(&good).unwrap(), valid_payload);

        let legacy_payload = r#"{"document":{"frames":[]}}"#;
        assert!(export_project_file_sync(good.to_str().unwrap(), legacy_payload).is_ok());

        let traversal = format!("{}/../evil.json", dir.to_string_lossy());
        assert!(export_project_file_sync(&traversal, valid_payload).is_err());
        let bad_ext = dir.join("out.txt");
        assert!(export_project_file_sync(bad_ext.to_str().unwrap(), valid_payload).is_err());
        assert!(export_project_file_sync(good.to_str().unwrap(), r#"{"hello":"world"}"#).is_err());
        assert!(export_project_file_sync(good.to_str().unwrap(), "not json").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundle_export_import_roundtrip_skips_missing() {
        let dir = temp_dir("roundtrip");
        let source = dir.join("photo one.jpg");
        std::fs::write(&source, b"fake-jpeg-bytes").unwrap();
        let out = dir.join("My Project.folio.zip");
        let project_json = r#"{"id":"p1","title":"My Project"}"#.to_string();
        let res = export_project_bundle_sync(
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
    fn bundle_import_enforces_limits_and_cleans_up_on_late_error() {
        let dir = temp_dir("limits");
        let bundle = dir.join("big.folio.zip");
        {
            let file = std::fs::File::create(&bundle).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            zip.start_file("project.json", options).unwrap();
            zip.write_all(&[0xff, 0xfe, 0xfd]).unwrap(); // invalid UTF-8 triggers late read_to_string error
            zip.start_file("a.jpg", options).unwrap();
            zip.write_all(b"0123456789").unwrap();
            zip.finish().unwrap();
        }
        let imports = dir.join("imports");
        assert!(import_zip_bundle_with_limits(&imports, &bundle, 1, 1024).is_err());
        assert!(import_zip_bundle_with_limits(&imports, &bundle, 10, 5).is_err());
        // Invalid UTF-8 in project.json must fail AND leave imports/ empty (no leaked dir).
        assert!(import_zip_bundle_with_limits(&imports, &bundle, 10, 1024).is_err());
        let remaining: Vec<_> = std::fs::read_dir(&imports)
            .map(|r| r.flatten().collect())
            .unwrap_or_default();
        assert!(remaining.is_empty(), "expected cleanup of extraction dir, found {remaining:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn project_stat_and_read_handle_present_and_missing() {
        let dir = temp_dir("stat-read");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(project_stat_in(&dir, "missing-id").unwrap().is_none());
        assert!(project_read_in(&dir, "missing-id").unwrap().is_none());
        let path = dir.join("proj-1.json");
        let payload = r#"{"id":"proj-1","title":"Test","state":{"pages":[]}}"#;
        std::fs::write(&path, payload).unwrap();
        let st = project_stat_in(&dir, "proj-1").unwrap().expect("expected stat");
        assert_eq!(st.bytes, payload.len() as u64);
        assert!(st.mtime_secs > 0);
        let entry = project_read_in(&dir, "proj-1").unwrap().expect("expected entry");
        assert_eq!(entry.bytes, payload.len() as u64);
        assert_eq!(entry.record["id"], "proj-1");
        assert_eq!(entry.record["title"], "Test");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_app_json_path_restricts_to_base_dir() {
        let base = temp_dir("json-scope");
        let sub = base.join("projects");
        std::fs::create_dir_all(&sub).unwrap();
        let ok = sub.join("ok.json");
        assert!(validate_app_json_path(&base, ok.to_str().unwrap()).is_ok());
        assert!(validate_app_json_path(&base, "/etc/hosts.json").is_err());
        assert!(validate_app_json_path(&base, "/tmp/outside.json").is_err());
        let traversal = format!("{}/../escape.json", base.display());
        assert!(validate_app_json_path(&base, &traversal).is_err());
        let non_json = sub.join("ok.txt");
        assert!(validate_app_json_path(&base, non_json.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn projects_list_reports_corrupt_json_without_dropping_valid() {
        let dir = temp_dir("corrupt-list");
        std::fs::create_dir_all(&dir).unwrap();
        let valid = dir.join("good.json");
        let corrupt = dir.join("bad.json");
        std::fs::write(&valid, r#"{"id":"good","title":"Good","state":{"pages":[]}}"#).unwrap();
        std::fs::write(&corrupt, "{not valid json").unwrap();
        let res = projects_list_in(&dir);
        assert_eq!(res.entries.len(), 1);
        assert_eq!(res.entries[0].record["id"], "good");
        assert_eq!(res.warnings.len(), 1);
        assert_eq!(res.warnings[0].filename, "bad.json");
        assert!(res.warnings[0].path.ends_with("bad.json"));
        assert!(!res.warnings[0].error.is_empty());
        assert!(corrupt.exists(), "corrupt file must be preserved on disk");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn serde_json_preserves_exact_f64_roundtrip() {
        let input = r#"{"zoom":1.0000000115355903}"#;
        let parsed: serde_json::Value = serde_json::from_str(input).unwrap();
        let pretty = serde_json::to_string_pretty(&parsed).unwrap();
        let reparsed: serde_json::Value = serde_json::from_str(&pretty).unwrap();
        assert_eq!(parsed["zoom"].as_f64(), Some(1.0000000115355903));
        assert_eq!(reparsed["zoom"].as_f64(), Some(1.0000000115355903));
        assert!(pretty.contains("1.0000000115355903"), "got: {pretty}");
    }
}
