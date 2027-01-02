use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB per file, keep folio.log + folio.log.1

struct LogState {
    path: PathBuf,
    file: Option<File>,
    size: u64,
}

static LOGGER: OnceLock<Mutex<LogState>> = OnceLock::new();

fn format_timestamp_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;
    // Howard Hinnant's civil_from_days algorithm (UTC calendar date)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn open_log_file(path: &PathBuf) -> (Option<File>, u64) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok();
    (file, size)
}

fn rotate_if_needed(state: &mut LogState, extra_bytes: u64) {
    if state.size + extra_bytes <= MAX_LOG_BYTES {
        return;
    }
    state.file.take();
    let backup = state.path.with_extension("log.1");
    let _ = fs::remove_file(&backup);
    let _ = fs::rename(&state.path, &backup);
    let (file, size) = open_log_file(&state.path);
    state.file = file;
    state.size = size;
}

pub fn init(app_data_dir: PathBuf) {
    let path = app_data_dir.join("logs").join("folio.log");
    let _ = LOGGER.get_or_init(|| {
        let (file, size) = open_log_file(&path);
        Mutex::new(LogState { path: path.clone(), file, size })
    });

    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
        log(
            "error",
            "rust.panic",
            &info.to_string(),
            Some(json!({ "location": location })),
        );
        prev_hook(info);
    }));

    log(
        "info",
        "app",
        "folio started",
        Some(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "logPath": path.to_string_lossy(),
        })),
    );
}

pub fn log(level: &str, area: &str, message: &str, data: Option<Value>) {
    let Some(lock) = LOGGER.get() else {
        return;
    };
    let mut entry = json!({
        "ts": format_timestamp_utc(),
        "level": level,
        "area": area,
        "msg": message,
    });
    if let Some(d) = data {
        entry["data"] = d;
    }
    let Ok(mut line) = serde_json::to_string(&entry) else {
        return;
    };
    line.push('\n');
    let bytes = line.as_bytes();
    let Ok(mut state) = lock.lock() else {
        return;
    };
    rotate_if_needed(&mut state, bytes.len() as u64);
    if let Some(file) = state.file.as_mut() {
        if file.write_all(bytes).is_ok() {
            let _ = file.flush();
            state.size += bytes.len() as u64;
        }
    }
}

#[tauri::command]
pub fn log_event(level: String, area: String, message: String, data: Option<Value>) {
    log(&level, &area, &message, data);
}
