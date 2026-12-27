#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod export;
mod media;
mod projects;
mod smart;

use export::{render_plan, RenderPlan};
use media::{fallback_cache_dir, scan_folder_impl};
use std::path::{Path, PathBuf};

fn print_help() {
    println!(
        "Folio {} - local-first print collage studio

Usage:
  folio                                     Launch desktop GUI
  folio --version | -V                      Print version and exit
  folio --help | -h                         Print this help and exit
  folio --scan <folder> [--recursive]       Scan a folder and print JSON summary
        [--cache-dir <dir>]
  folio --export <plan.json> <out.png>      Render a single export plan
  folio agent <verb> [args...]              Run agent CLI (see `folio agent guide`)
  folio mcp [--inline-images]               Run MCP stdio server
  folio --smart-solve                       Solve smart-crop request from stdin
  folio --index-worker                      Internal smart-crop indexing subprocess",
        env!("CARGO_PKG_VERSION")
    );
}

fn parse_scan_args(args: &[String]) -> Result<(String, bool, PathBuf), String> {
    let mut folder: Option<String> = None;
    let mut recursive = false;
    let mut cache: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--recursive" | "-r" => {
                recursive = true;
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
    Ok((folder, recursive, cache.unwrap_or_else(fallback_cache_dir)))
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
                let (folder, recursive, cache) = match parse_scan_args(&args[2..]) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("{e}");
                        eprintln!("Usage: folio --scan <folder> [--recursive] [--cache-dir <dir>]");
                        std::process::exit(2);
                    }
                };
                match scan_folder_impl(&folder, recursive, &cache) {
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

    tauri::Builder::default()
        .manage(agent::AgentState::new())
        .manage(media::ScanCancelState::new())
        .setup(|app| {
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
            projects::projects_list,
            projects::project_stat,
            projects::project_read,
            projects::project_write,
            projects::project_delete,
            projects::export_project_bundle,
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
