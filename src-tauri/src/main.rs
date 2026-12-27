#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod export;
mod media;
mod projects;
mod smart;

use export::{render_plan, RenderPlan};
use media::{fallback_cache_dir, fallback_data_dir, scan_folder_with_callbacks};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use tauri::Manager;

fn print_help() {
    println!(
        "Folio {} - local-first print collage studio

Usage:
  folio                                     Launch desktop GUI
  folio --version | -V                      Print version and exit
  folio --help | -h                         Print this help and exit
  folio --scan <folder> [--recursive]       Scan a folder and print JSON summary
        [--cache-dir <dir>] [--progress]
  folio --export <plan.json> <out.png>      Render a single export plan
  folio agent <verb> [args...]              Run agent CLI (see `folio agent guide`)
  folio mcp [--inline-images]               Run MCP stdio server
  folio --smart-solve                       Solve smart-crop request from stdin
  folio --index-worker                      Internal smart-crop indexing subprocess",
        env!("CARGO_PKG_VERSION")
    );
}

fn parse_scan_args(args: &[String]) -> Result<(String, bool, PathBuf, bool), String> {
    let mut folder: Option<String> = None;
    let mut recursive = false;
    let mut cache: Option<PathBuf> = None;
    let mut progress = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--recursive" | "-r" => {
                recursive = true;
            }
            "--progress" | "-v" | "--verbose" => {
                progress = true;
            }
            "--cache-dir" => {
                i += 1;
                let dir = args
                    .get(i)
                    .ok_or_else(|| "--cache-dir requires a directory argument".to_string())?;
                cache = Some(PathBuf::from(dir));
            }
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown --scan flag: {flag}"));
            }
            val => {
                if folder.is_none() {
                    folder = Some(val.to_string());
                } else {
                    return Err(format!("Unexpected extra argument for --scan: {val}"));
                }
            }
        }
        i += 1;
    }
    let folder = folder.ok_or_else(|| "--scan requires a <folder> argument".to_string())?;
    Ok((folder, recursive, cache.unwrap_or_else(fallback_cache_dir), progress))
}

#[cfg(unix)]
fn acquire_single_instance_lock(lock_path: &Path) -> Result<Option<std::fs::File>, String> {
    use std::os::unix::io::AsRawFd;
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(lock_path)
        .map_err(|e| e.to_string())?;
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EWOULDBLOCK)
            || err.raw_os_error() == Some(libc::EAGAIN)
        {
            return Ok(None);
        }
        return Err(err.to_string());
    }
    file.set_len(0).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    writeln!(file, "{}", std::process::id()).map_err(|e| e.to_string())?;
    let _ = file.flush();
    Ok(Some(file))
}

#[cfg(unix)]
fn read_lock_pid(lock_path: &Path) -> Option<u32> {
    let mut file = std::fs::File::open(lock_path).ok()?;
    let mut s = String::new();
    file.read_to_string(&mut s).ok()?;
    s.trim().parse::<u32>().ok()
}

#[cfg(not(unix))]
fn acquire_single_instance_lock(_lock_path: &Path) -> Result<Option<std::fs::File>, String> {
    Ok(None)
}

#[cfg(not(unix))]
fn read_lock_pid(_lock_path: &Path) -> Option<u32> {
    None
}

fn main() {
    // Cap glibc arenas: scan/smart worker threads otherwise each retain
    // their decode peak as RSS for the process lifetime.
    #[cfg(target_os = "linux")]
    unsafe { libc::mallopt(libc::M_ARENA_MAX, 2); }
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 2 {
        match args[1].as_str() {
            "--version" | "-V" => {
                println!("folio {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--help" | "-h" => {
                print_help();
                return;
            }
            "agent" => {
                std::process::exit(agent::run_agent_cli(&args[2..]));
            }
            "mcp" => {
                let inline = args.iter().any(|a| a == "--inline-images");
                std::process::exit(agent::run_mcp_with(inline));
            }
            "--smart-solve" => {
                if args.len() != 2 {
                    eprintln!("--smart-solve takes no extra arguments (reads JSON from stdin)");
                    std::process::exit(2);
                }
                std::process::exit(smart::run_smart_solve_cli());
            }
            "--index-worker" => {
                if args.len() != 2 {
                    eprintln!("--index-worker takes no extra arguments (reads JSON lines from stdin)");
                    std::process::exit(2);
                }
                std::process::exit(smart::run_index_worker());
            }
            "--export" => {
                if args.len() != 4 {
                    eprintln!("Usage: folio --export <plan.json> <out.png>");
                    std::process::exit(2);
                }
                let plan_json = std::fs::read_to_string(&args[2]).unwrap_or_else(|e| {
                    eprintln!("read plan {}: {e}", args[2]);
                    std::process::exit(1);
                });
                let plan: RenderPlan = serde_json::from_str(&plan_json).unwrap_or_else(|e| {
                    eprintln!("parse plan {}: {e}", args[2]);
                    std::process::exit(1);
                });
                render_plan(&plan, Path::new(&args[3])).unwrap_or_else(|e| {
                    eprintln!("render plan: {e}");
                    std::process::exit(1);
                });
                println!("wrote {}", args[3]);
                return;
            }
            "--scan" => {
                let (folder, recursive, cache, progress) = match parse_scan_args(&args[2..]) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("{e}");
                        eprintln!("Usage: folio --scan <folder> [--recursive] [--cache-dir <dir>] [--progress]");
                        std::process::exit(2);
                    }
                };
                let on_progress = |discovered: usize,
                                   processed: usize,
                                   total: usize,
                                   current_file: &str,
                                   phase: &'static str,
                                   cancelled: bool| {
                    match phase {
                        "discovering" => eprintln!("[scan] discovering... {discovered} found"),
                        "done" => eprintln!(
                            "[scan] done: {processed}/{total}{}",
                            if cancelled { " (cancelled)" } else { "" }
                        ),
                        _ => eprintln!("[scan] {processed}/{total} {current_file}"),
                    }
                };
                match scan_folder_with_callbacks(
                    &folder,
                    recursive,
                    &cache,
                    false,
                    None,
                    progress.then_some(&on_progress as _),
                    None,
                ) {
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
                                    "colorSpace": p.color_space,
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
            other if other.starts_with('-') => {
                eprintln!("Unknown flag: {other}\nRun `folio --help` for usage.");
                std::process::exit(2);
            }
            _ => {}
        }
    }

    let lock_path = fallback_data_dir().join("gui.lock");
    #[cfg(unix)]
    let _single_instance_lock = match acquire_single_instance_lock(&lock_path) {
        Ok(Some(file)) => file,
        Ok(None) => {
            let pid = read_lock_pid(&lock_path);
            let _ = agent::focus_running_instance(pid);
            eprintln!("Folio is already running.");
            return;
        }
        Err(e) => {
            eprintln!("warn: single-instance lock unavailable ({e}); continuing");
            std::fs::OpenOptions::new().read(true).open("/dev/null").expect("open /dev/null")
        }
    };

    tauri::Builder::default()
        .manage(agent::AgentState::new())
        .manage(media::ScanCancelState::new())
        .setup(|app| {
            if let Ok(override_dir) = std::env::var("FOLIO_CACHE_DIR") {
                if !override_dir.trim().is_empty() {
                    let _ = app
                        .asset_protocol_scope()
                        .allow_directory(PathBuf::from(override_dir.trim()), true);
                }
            }
            agent::start_ipc_server(app.handle().clone());
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            media::scan_folder,
            media::cancel_scan,
            media::load_sample_photos,
            media::inspect_file,
            media::save_upload,
            export::export_plan,
            export::export_batch,
            export::export_render_plan,
            projects::write_text_file,
            projects::read_text_file,
            projects::autosave_write,
            projects::autosave_read,
            projects::autosave_clear,
            media::resolve_photos,
            media::relink_folder,
            media::get_cache_dir,
            media::clear_cache,
            media::cache_size,
            projects::projects_list,
            projects::project_stat,
            projects::project_read,
            projects::project_write,
            projects::project_delete,
            projects::export_project_bundle,
            projects::export_project_file,
            projects::import_project_bundle,
            smart::smart_status,
            smart::smart_index,
            smart::smart_solve,
            agent::agent_sync,
            agent::agent_ack
        ])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn single_instance_lock_blocks_second_and_releases_on_drop() {
        let dir = std::env::temp_dir().join(format!("folio-lock-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let lock = dir.join("gui.lock");
        let first = acquire_single_instance_lock(&lock).unwrap();
        assert!(first.is_some(), "expected first acquire to succeed");
        let second = acquire_single_instance_lock(&lock).unwrap();
        assert!(second.is_none(), "expected second concurrent acquire to fail");
        assert_eq!(read_lock_pid(&lock), Some(std::process::id()));
        drop(first);
        let third = acquire_single_instance_lock(&lock).unwrap();
        assert!(third.is_some(), "expected acquire to succeed after release");
        drop(third);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
