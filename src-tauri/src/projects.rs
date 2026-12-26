use crate::media::{data_dir, ext_of};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

// ---------- Generic file & autosave commands ----------

#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let dest = PathBuf::from(&path);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&dest, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

fn autosave_path(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("autosave.json")
}

#[tauri::command]
pub fn autosave_write(app: tauri::AppHandle, contents: String) -> Result<(), String> {
    let dest = autosave_path(&app);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&dest, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn autosave_read(app: tauri::AppHandle) -> Option<String> {
    std::fs::read_to_string(autosave_path(&app)).ok()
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
pub async fn projects_list(app: tauri::AppHandle) -> Result<Vec<ProjectListEntry>, String> {
    // Reading/parsing every project record must not block the UI thread.
    tauri::async_runtime::spawn_blocking(move || projects_list_blocking(&app))
        .await
        .map_err(|e| e.to_string())?
}

fn projects_list_blocking(app: &tauri::AppHandle) -> Result<Vec<ProjectListEntry>, String> {
    let dir = projects_dir(app);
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
pub fn project_write(app: tauri::AppHandle, record: serde_json::Value) -> Result<(), String> {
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

#[tauri::command]
pub fn export_project_bundle(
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
pub fn import_project_bundle(app: tauri::AppHandle, path: String) -> Result<BundleImportResult, String> {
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

}
