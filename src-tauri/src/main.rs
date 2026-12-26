#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod export;
mod media;
mod projects;
mod smart;

use export::{render_plan, RenderPlan};
use media::{fallback_cache_dir, scan_folder_impl};
use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Headless modes:
    //   folio --export <plan.json> <out.png>   (testing)
    //   folio --scan <folder> [--recursive]    (testing)
    //   folio --index-worker                   (smart-crop indexing
    //     subprocess: JSON lines on stdin/stdout, see smart::run_index_worker)
    if args.len() == 2 && args[1] == "--smart-solve" {
        std::process::exit(smart::run_smart_solve_cli());
    }
    if args.len() == 2 && args[1] == "--index-worker" {
        std::process::exit(smart::run_index_worker());
    }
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
            media::scan_folder,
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
            projects::project_write,
            projects::project_delete,
            projects::export_project_bundle,
            projects::import_project_bundle,
            smart::smart_status,
            smart::smart_index,
            smart::smart_solve
        ])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
}
